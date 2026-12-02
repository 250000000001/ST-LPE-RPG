/**
 * ST-LPE-RPG — Phase 2 conditions & deterministic rule evaluation.
 *
 * Two cooperating pieces:
 *
 *  1. Condition records (buffs / debuffs / status / flags) with finite or
 *     permanent durations, optional stacking, and attribute/resource modifiers.
 *     All helpers are pure: they return new arrays plus a small result object.
 *
 *  2. A small predicate DSL for conditional rules. Rules are plain objects and
 *     can read progression (tier / level / stage), base or effective stats and
 *     resources, inventory / equipped items, skills, active conditions, and
 *     custom flags/counters. Rules compose with `all` / `any` / `not`.
 *
 * This module never touches SillyTavern directly; persistence and swipe
 * isolation are handled by `src/state.js`.
 */

import {
    ATTR_KEYS,
    RESOURCE_KEYS,
    computeEffectiveStats,
    makeId,
    normalizeMods,
} from './items.js';
import { createLegacyAliasMap } from './localization.js';
import { normalizeProgression, STAGES } from './progression.js';

export const CONDITION_KINDS = Object.freeze(['buff', 'debuff', 'status', 'flag']);
export const DURATION_UNITS = Object.freeze(['turns', 'rounds', 'permanent']);
export const CONDITION_KIND_LABELS = Object.freeze({ buff: 'Buff', debuff: 'Debuff', status: 'Status', flag: 'Flag' });
export const DURATION_UNIT_LABELS = Object.freeze({ turns: 'turns', rounds: 'rounds', permanent: 'permanent' });
export const RULE_OPS = Object.freeze([
    '==', '!=', '>', '>=', '<', '<=',
    'has', 'not-has', 'in', 'contains', 'exists', 'not-exists',
]);

const CONDITION_KIND_ALIASES = createLegacyAliasMap([
    ['\u589e\u76ca', 'buff'],
    ['\u51cf\u76ca', 'debuff'],
    ['\u72b6\u6001', 'status'],
    ['\u6807\u8bb0', 'flag'],
]);
const DURATION_UNIT_ALIASES = createLegacyAliasMap([
    ['\u56de\u5408', 'turns'],
    ['\u8f6e', 'rounds'],
    ['\u6c38\u4e45', 'permanent'],
]);

const STAGE_ORDER = new Map(STAGES.map((s) => [s.id, s.order]));
const RESOURCE_MODE = new Set(['cur', 'max', 'pct']);

function deepClone(value) {
    if (typeof structuredClone === 'function') {
        try { return structuredClone(value); } catch { /* fall through */ }
    }
    return JSON.parse(JSON.stringify(value));
}

function toInt(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function toFiniteOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function toText(value, fallback = '') {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return fallback;
    return String(value);
}

function uniqueStrings(list) {
    return [...new Set(list.map((v) => toText(v)).filter(Boolean))];
}

function normalizeConditionKind(raw) {
    if (typeof raw !== 'string') return undefined;
    const key = raw.trim().toLowerCase();
    return CONDITION_KINDS.includes(key) ? key : CONDITION_KIND_ALIASES.get(key);
}

function normalizeDurationUnit(raw) {
    if (typeof raw !== 'string') return undefined;
    const key = raw.trim().toLowerCase();
    return DURATION_UNITS.includes(key) ? key : DURATION_UNIT_ALIASES.get(key);
}

/**
 * Normalize a single condition/effect record.
 */
export function normalizeCondition(raw = {}) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const kind = normalizeConditionKind(source.kind) ?? 'status';

    const hasFinite = toFiniteOrNull(source.remaining) !== null || toFiniteOrNull(source.duration) !== null;
    const unit = normalizeDurationUnit(source.unit) ?? (hasFinite ? 'turns' : 'permanent');

    let remaining = null;
    let duration = null;
    if (unit !== 'permanent') {
        duration = Math.max(0, toFiniteOrNull(source.duration) ?? toFiniteOrNull(source.remaining) ?? 1);
        remaining = Math.max(0, toFiniteOrNull(source.remaining) ?? duration);
    }

    const stackable = Boolean(source.stackable);
    const stacks = stackable ? Math.max(1, toInt(source.stacks, 1)) : 1;
    const maxStacks = stackable && toFiniteOrNull(source.maxStacks) !== null
        ? Math.max(1, toInt(source.maxStacks, 1))
        : null;

    return {
        id: toText(source.id, '').trim() || makeId('cond'),
        name: toText(source.name, 'Condition').trim() || 'Condition',
        kind,
        remaining,
        duration,
        unit,
        stacks,
        stackable,
        maxStacks,
        mods: normalizeMods(source.mods),
        tags: Array.isArray(source.tags) ? uniqueStrings(source.tags) : [],
        description: toText(source.description, ''),
    };
}

/**
 * Normalize a condition list; drops expired (remaining <= 0) entries and
 * de-duplicates ids.
 */
export function normalizeConditions(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of list) {
        const record = normalizeCondition(entry);
        if (record.unit !== 'permanent' && record.remaining !== null && record.remaining <= 0) continue;
        if (seen.has(record.id)) record.id = makeId('cond');
        seen.add(record.id);
        out.push(record);
    }
    return out;
}

function findConditionIndex(list, ref) {
    if (ref === null || ref === undefined) return -1;
    const asId = typeof ref === 'string' ? ref : ref.id;
    const asName = typeof ref === 'string' ? ref : ref.name;
    return list.findIndex((c) => c.id === asId || (asName && c.name === asName));
}

/**
 * Add a new condition, stack a compatible one, or refresh/replace an existing
 * one. Returns { conditions, condition, action }.
 */
export function addOrUpdateCondition(conditions, input, opts = {}) {
    const list = normalizeConditions(conditions);
    const record = normalizeCondition(input);

    let idx = list.findIndex((c) => c.id === record.id);
    if (idx < 0) idx = list.findIndex((c) => c.name === record.name && c.kind === record.kind);

    if (idx < 0) {
        list.push(record);
        return { conditions: list, condition: deepClone(record), action: 'added' };
    }

    const current = list[idx];

    if (current.stackable && record.stackable) {
        const cap = current.maxStacks ?? Number.POSITIVE_INFINITY;
        const nextStacks = Math.min(cap, current.stacks + Math.max(1, record.stacks));
        const stacked = nextStacks > current.stacks;
        current.stacks = nextStacks;

        if (current.unit !== 'permanent' && record.unit !== 'permanent') {
            current.remaining = Math.max(current.remaining ?? 0, record.remaining ?? 0);
            current.duration = Math.max(current.duration ?? 0, record.duration ?? 0);
        }

        if (opts.replaceMods) current.mods = record.mods;
        if (record.description) current.description = record.description;
        current.tags = uniqueStrings([...current.tags, ...record.tags]);
        list[idx] = current;
        return {
            conditions: list,
            condition: deepClone(current),
            action: stacked ? 'stacked' : 'refreshed',
        };
    }

    const replacement = { ...record, id: current.id };
    list[idx] = replacement;
    return { conditions: list, condition: deepClone(replacement), action: 'replaced' };
}

/**
 * Remove a condition by id or name. Returns { conditions, removed }.
 */
export function removeCondition(conditions, ref) {
    const list = normalizeConditions(conditions);
    const idx = findConditionIndex(list, ref);
    if (idx < 0) return { conditions: list, removed: null };
    const [removed] = list.splice(idx, 1);
    return { conditions: list, removed: deepClone(removed) };
}

/**
 * Decrement finite durations. Permanent / non-expiring entries are preserved.
 * `opts.unit` ('turns' | 'rounds') limits which entries tick.
 */
export function tickConditions(conditions, amount = 1, opts = {}) {
    const list = normalizeConditions(conditions);
    const step = Math.max(0, toInt(amount, 1));
    const unit = normalizeDurationUnit(opts.unit);
    const unitFilter = unit === 'permanent' ? null : unit;

    const kept = [];
    const expired = [];
    for (const record of list) {
        if (record.unit === 'permanent' || record.remaining === null) {
            kept.push(record);
            continue;
        }
        if (unitFilter && record.unit !== unitFilter) {
            kept.push(record);
            continue;
        }
        const next = record.remaining - step;
        if (next <= 0) {
            expired.push({ id: record.id, name: record.name, stacks: record.stacks });
            continue;
        }
        kept.push({ ...record, remaining: next });
    }

    return { conditions: kept, expired, step };
}

/** Aggregate active condition modifiers, multiplying base mods by stacks. */
export function aggregateConditionMods(conditions) {
    const totals = {
        attributes: Object.fromEntries(ATTR_KEYS.map((k) => [k, 0])),
        resources: Object.fromEntries(RESOURCE_KEYS.map((k) => [k, 0])),
    };
    for (const record of normalizeConditions(conditions)) {
        const stacks = Math.max(1, record.stacks || 1);
        const mods = normalizeMods(record.mods);
        for (const key of ATTR_KEYS) totals.attributes[key] += mods.attributes[key] * stacks;
        for (const key of RESOURCE_KEYS) totals.resources[key] += mods.resources[key] * stacks;
    }
    return totals;
}

/* ------------------------------------------------------------------ *
 * Rule evaluation
 * ------------------------------------------------------------------ */

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function numericCompare(left, right, op) {
    const a = Number(left);
    const b = Number(right);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    switch (op) {
        case '>': return a > b;
        case '>=': return a >= b;
        case '<': return a < b;
        case '<=': return a <= b;
        case '==': return a === b;
        case '!=': return a !== b;
        default: return false;
    }
}

function compareValues(left, op = '==', right) {
    switch (op) {
        case '==': return left === right || (typeof left === 'number' && typeof right === 'number' && left === right);
        case '!=': return !(left === right);
        case '>':
        case '>=':
        case '<':
        case '<=':
            return numericCompare(left, right, op);
        case 'has':
            if (Array.isArray(left)) return left.includes(right);
            return left !== null && left !== undefined;
        case 'not-has':
            if (Array.isArray(left)) return !left.includes(right);
            return left === null || left === undefined;
        case 'in': return Array.isArray(right) ? right.includes(left) : false;
        case 'contains':
            if (typeof left === 'string') return left.includes(String(right));
            if (Array.isArray(left)) return left.includes(right);
            return false;
        case 'exists': return left !== null && left !== undefined;
        case 'not-exists': return left === null || left === undefined;
        default: return false;
    }
}

/** Validate a rule tree; returns { ok, error? }. */
export function validateRule(rule) {
    if (!isPlainObject(rule)) return { ok: false, error: 'rule must be an object' };

    if ('all' in rule) {
        if (!Array.isArray(rule.all)) return { ok: false, error: '"all" must be an array' };
        for (const sub of rule.all) {
            const v = validateRule(sub);
            if (!v.ok) return v;
        }
        return { ok: true };
    }
    if ('any' in rule) {
        if (!Array.isArray(rule.any)) return { ok: false, error: '"any" must be an array' };
        for (const sub of rule.any) {
            const v = validateRule(sub);
            if (!v.ok) return v;
        }
        return { ok: true };
    }
    if ('not' in rule) return validateRule(rule.not);

    const leafKeys = ['stat', 'attribute', 'resource', 'tier', 'level', 'stage', 'item', 'skill', 'condition', 'flag'];
    const present = leafKeys.filter((k) => k in rule);
    if (present.length !== 1) {
        return { ok: false, error: `rule must contain exactly one of: ${leafKeys.join(', ')}` };
    }

    if ('op' in rule && !RULE_OPS.includes(rule.op)) {
        return { ok: false, error: `unknown operator "${rule.op}"` };
    }

    if (('stat' in rule || 'attribute' in rule)) {
        const key = rule.stat ?? rule.attribute;
        if (!ATTR_KEYS.includes(key)) return { ok: false, error: `unknown attribute "${key}"` };
        if (rule.source && !['base', 'effective'].includes(rule.source)) {
            return { ok: false, error: `unknown stat source "${rule.source}"` };
        }
    }
    if ('resource' in rule) {
        if (!RESOURCE_KEYS.includes(rule.resource)) return { ok: false, error: `unknown resource "${rule.resource}"` };
        if (rule.mode && !RESOURCE_MODE.has(rule.mode)) return { ok: false, error: `unknown resource mode "${rule.mode}"` };
    }
    if ('stage' in rule) {
        if (typeof rule.stage !== 'string' || !STAGE_ORDER.has(rule.stage)) {
            return { ok: false, error: `unknown stage "${rule.stage}"` };
        }
        if ('value' in rule && typeof rule.value === 'string' && !STAGE_ORDER.has(rule.value)) {
            return { ok: false, error: `unknown stage value "${rule.value}"` };
        }
    }
    if ('item' in rule && typeof rule.item !== 'string') return { ok: false, error: '"item" must be a string' };
    if ('skill' in rule && typeof rule.skill !== 'string') return { ok: false, error: '"skill" must be a string' };
    if ('condition' in rule && typeof rule.condition !== 'string') return { ok: false, error: '"condition" must be a string' };
    if ('flag' in rule && typeof rule.flag !== 'string') return { ok: false, error: '"flag" must be a string' };

    return { ok: true };
}

function buildContext(context = {}) {
    const state = isPlainObject(context.state) ? context.state : {};
    const conditions = normalizeConditions(context.conditions ?? state.conditions ?? []);
    const inventory = Array.isArray(context.inventory) ? context.inventory : (Array.isArray(state.inventory) ? state.inventory : []);
    const progression = normalizeProgression(context.progression ?? state.progression);
    const flags = {
        ...(isPlainObject(state.flags) ? state.flags : {}),
        ...(isPlainObject(context.flags) ? context.flags : {}),
        ...(isPlainObject(context.counters) ? context.counters : {}),
    };
    const effective = context.effective && typeof context.effective === 'object'
        ? context.effective
        : computeEffectiveStats(state.attributes, state.resources, inventory, { conditions });

    return { state, conditions, inventory, progression, flags, effective };
}

function evalItem(rule, ctx) {
    const ref = rule.item;
    const wantEquipped = typeof rule.equipped === 'boolean' ? rule.equipped : null;
    let matches = ctx.inventory.filter((r) => r.id === ref || r.name === ref);

    if (wantEquipped !== null) {
        matches = matches.filter((r) => r.kind === 'equipment' && r.equipped === wantEquipped);
    }
    if (rule.minQty !== undefined || rule.qty !== undefined) {
        const need = Math.max(1, toInt(rule.minQty ?? rule.qty, 1));
        const totalQty = matches.reduce((sum, r) => sum + Math.max(1, toInt(r.qty, 1)), 0);
        return totalQty >= need;
    }
    if (rule.op === 'not-has' || rule.op === 'not-exists') return matches.length === 0;
    return matches.length > 0;
}

function evalConditionLeaf(rule, ctx) {
    const ref = rule.condition;
    const matches = ctx.conditions.filter((c) => c.id === ref || c.name === ref);
    const totalStacks = matches.reduce((sum, c) => sum + Math.max(1, c.stacks || 1), 0);
    if (rule.minStacks !== undefined) return totalStacks >= Math.max(1, toInt(rule.minStacks, 1));
    return totalStacks > 0;
}

function evalSkill(rule, ctx) {
    const ref = rule.skill;
    const matches = ctx.inventory.filter((r) => r.kind === 'skill' && (r.id === ref || r.name === ref));
    if (rule.minCount !== undefined) return matches.length >= Math.max(1, toInt(rule.minCount, 1));
    return matches.length > 0;
}

function evaluateLeaf(rule, ctx) {
    if ('stat' in rule || 'attribute' in rule) {
        const key = rule.stat ?? rule.attribute;
        const source = rule.source === 'base' ? 'base' : 'effective';
        const left = source === 'base'
            ? ctx.state.attributes?.[key]
            : ctx.effective.attributes?.[key];
        return compareValues(toInt(left, 0), rule.op ?? '==', rule.value);
    }

    if ('resource' in rule) {
        const key = rule.resource;
        const mode = rule.mode ?? 'cur';
        const eff = ctx.effective.resources?.[key] ?? ctx.state.resources?.[key] ?? { cur: 0, max: 1 };
        let left;
        if (mode === 'max') left = toInt(eff.max, 0);
        else if (mode === 'pct') {
            const max = Math.max(1, toInt(eff.max, 1));
            left = (toInt(eff.cur, 0) / max) * 100;
        } else left = toInt(eff.cur, 0);
        return compareValues(left, rule.op ?? '==', rule.value);
    }

    if ('tier' in rule) {
        const right = rule.value !== undefined ? rule.value : rule.tier;
        return compareValues(ctx.progression.tier, rule.op ?? '==', right);
    }
    if ('level' in rule) {
        const right = rule.value !== undefined ? rule.value : rule.level;
        return compareValues(ctx.progression.level, rule.op ?? '==', right);
    }
    if ('stage' in rule) {
        const currentOrder = STAGE_ORDER.get(ctx.progression.stage) ?? 0;
        const rightRaw = rule.value !== undefined ? rule.value : rule.stage;
        const rightOrder = typeof rightRaw === 'string' ? (STAGE_ORDER.get(rightRaw) ?? Number.NaN) : Number(rightRaw);
        if (!Number.isFinite(rightOrder)) return false;
        return compareValues(currentOrder, rule.op ?? '==', rightOrder);
    }

    if ('item' in rule) return evalItem(rule, ctx);
    if ('skill' in rule) return evalSkill(rule, ctx);
    if ('condition' in rule) return evalConditionLeaf(rule, ctx);

    if ('flag' in rule) {
        const left = ctx.flags[rule.flag];
        if (!('op' in rule) && !('value' in rule)) return Boolean(left);
        const op = rule.op ?? '==';
        return compareValues(left, op, rule.value);
    }

    throw new Error('unreachable rule leaf');
}

function evalRule(rule, ctx) {
    if ('all' in rule) return rule.all.every((sub) => evalRule(sub, ctx));
    if ('any' in rule) return rule.any.some((sub) => evalRule(sub, ctx));
    if ('not' in rule) return !evalRule(rule.not, ctx);
    return evaluateLeaf(rule, ctx);
}

/**
 * Evaluate a single rule tree. Throws on malformed rules so callers can decide
 * how strict to be (see `evaluateRules` for a non-throwing batch form).
 */
export function evaluateCondition(rule, context = {}) {
    const validity = validateRule(rule);
    if (!validity.ok) throw new Error(`Invalid rule: ${validity.error}`);
    return evalRule(rule, buildContext(context));
}

/**
 * Evaluate an array (or single) rule with implicit AND. Never throws; malformed
 * rules are reported per-item. `ok` is true only when every rule passed and no
 * rule was malformed.
 */
export function evaluateRules(rules, context = {}) {
    const list = Array.isArray(rules) ? rules : [rules];
    const ctx = buildContext(context);
    const results = [];
    const errors = [];

    for (const rule of list) {
        const validity = validateRule(rule);
        if (!validity.ok) {
            const error = validity.error;
            results.push({ rule, result: false, error });
            errors.push(error);
            continue;
        }
        try {
            results.push({ rule, result: evalRule(rule, ctx) });
        } catch (error) {
            results.push({ rule, result: false, error: String(error?.message || error) });
            errors.push(String(error?.message || error));
        }
    }

    const passed = results.filter((r) => r.result).length;
    return {
        ok: errors.length === 0 && passed === results.length,
        passed,
        total: results.length,
        results,
        errors,
    };
}
