/**
 * ST-LPE-RPG — structured records for items, equipment, and skills.
 *
 * Phase 1 keeps everything as real records (never plain text lists):
 *   { id, name, kind, qty, equipped, slot, durability, maxDurability,
 *     charges, maxCharges, mods, tags, description, unique }
 *
 * All helpers are pure: they accept an inventory array and return a new array
 * plus a result object, so they are trivially unit-testable under Node.
 */

import { createLegacyAliasMap } from './localization.js';

export const ATTR_KEYS = Object.freeze(['str', 'dex', 'con', 'int', 'spi']);
export const RESOURCE_KEYS = Object.freeze(['hp', 'mp', 'sp']);
export const ITEM_KINDS = Object.freeze(['item', 'equipment', 'consumable', 'skill']);
export const EQUIP_SLOTS = Object.freeze(['weapon', 'offhand', 'armor', 'head', 'accessory', 'trinket']);

export const ATTR_LABELS = Object.freeze({ str: 'Strength', dex: 'Agility', con: 'Constitution', int: 'Intelligence', spi: 'Spirit' });
export const ATTR_SHORT_LABELS = Object.freeze({ str: 'STR', dex: 'DEX', con: 'CON', int: 'INT', spi: 'SPI' });
export const RESOURCE_LABELS = Object.freeze({ hp: 'HP', mp: 'MP', sp: 'SP' });
export const KIND_LABELS = Object.freeze({ item: 'Item', equipment: 'Equipment', consumable: 'Consumable', skill: 'Skill' });
export const SLOT_LABELS = Object.freeze({ weapon: 'Weapon', offhand: 'Off-Hand', armor: 'Armor', head: 'Head', accessory: 'Accessory', trinket: 'Trinket' });

const ATTRIBUTE_ALIASES = createLegacyAliasMap([
    ...Object.entries(ATTR_LABELS).map(([key, label]) => [label.toLowerCase(), key]),
    ['dexterity', 'dex'],
    ['\u529b\u91cf', 'str'],
    ['\u654f\u6377', 'dex'],
    ['\u4f53\u8d28', 'con'],
    ['\u667a\u529b', 'int'],
    ['\u7cbe\u795e', 'spi'],
]);
const RESOURCE_ALIASES = createLegacyAliasMap([
    ['\u751f\u547d', 'hp'],
    ['\u751f\u547d\u503c', 'hp'],
    ['\u9b54\u529b', 'mp'],
    ['\u6cd5\u529b', 'mp'],
    ['\u4f53\u529b', 'sp'],
    ['\u7cbe\u529b', 'sp'],
]);
const KIND_ALIASES = createLegacyAliasMap([
    ['\u7269\u54c1', 'item'],
    ['\u88c5\u5907', 'equipment'],
    ['\u6d88\u8017\u54c1', 'consumable'],
    ['\u6280\u80fd', 'skill'],
]);
const SLOT_ALIASES = createLegacyAliasMap([
    ['off-hand', 'offhand'],
    ['\u6b66\u5668', 'weapon'],
    ['\u526f\u624b', 'offhand'],
    ['\u62a4\u7532', 'armor'],
    ['\u5934\u90e8', 'head'],
    ['\u9970\u54c1', 'accessory'],
    ['\u5947\u7269', 'trinket'],
]);

let idSeq = 0;

export function makeId(prefix = 'rpg') {
    idSeq += 1;
    const stamp = Date.now().toString(36);
    return `${prefix}_${stamp}_${idSeq.toString(36)}`;
}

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

function toNonNegInt(value, fallback = 0) {
    return Math.max(0, toInt(value, fallback));
}

function toText(value, fallback = '') {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return fallback;
    return String(value);
}

function normalizeKey(raw, keys, aliases) {
    if (typeof raw !== 'string') return undefined;
    const key = raw.trim().toLowerCase();
    return keys.includes(key) ? key : aliases.get(key);
}

function normalizeKeys(raw, keys, aliases) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [name, value] of Object.entries(raw)) {
        const key = normalizeKey(name, keys, aliases);
        // An exact canonical key takes precedence when mixed with aliases.
        if (key && (name === key || !Object.hasOwn(out, key))) out[key] = value;
    }
    return out;
}

export function normalizeAttributeKeys(raw) {
    return normalizeKeys(raw, ATTR_KEYS, ATTRIBUTE_ALIASES);
}

export function normalizeResourceKeys(raw) {
    return normalizeKeys(raw, RESOURCE_KEYS, RESOURCE_ALIASES);
}

const RESOURCE_FIELD_ALIASES = createLegacyAliasMap([
    ['\u5f53\u524d', 'cur'],
    ['current', 'cur'],
    ['\u4e0a\u9650', 'max'],
    ['maximum', 'max'],
]);

function normalizeResourceEntry(entry) {
    if (!entry || typeof entry !== 'object') return entry;
    return normalizeKeys(entry, ['cur', 'max'], RESOURCE_FIELD_ALIASES);
}

export function resourceCurrent(entry) {
    const normalized = normalizeResourceEntry(entry);
    if (normalized?.cur !== undefined) return normalized.cur;
    if (entry?.current !== undefined) return entry.current;
    return entry?.['\u5f53\u524d'];
}

export function resourceMaximum(entry) {
    const normalized = normalizeResourceEntry(entry);
    if (normalized?.max !== undefined) return normalized.max;
    return entry?.['\u4e0a\u9650'];
}

function normalizeSlot(raw) {
    const slot = toText(raw).trim();
    return normalizeKey(slot, EQUIP_SLOTS, SLOT_ALIASES) ?? slot;
}

export function normalizeMods(mods) {
    const source = mods && typeof mods === 'object' ? mods : {};
    const srcAttr = normalizeAttributeKeys(source.attributes);
    const srcRes = normalizeResourceKeys(source.resources);
    const attributes = {};
    for (const key of ATTR_KEYS) attributes[key] = toInt(srcAttr[key] ?? 0, 0);
    const resources = {};
    for (const key of RESOURCE_KEYS) {
        const entry = srcRes[key];
        resources[key] = toInt(resourceMaximum(entry) ?? resourceCurrent(entry) ?? entry, 0);
    }
    return { attributes, resources };
}

/**
 * Normalize a single item/equipment/skill record.
 */
export function createItemRecord(raw = {}) {
    const kind = normalizeKey(raw.kind, ITEM_KINDS, KIND_ALIASES) ?? 'item';
    const isSkill = kind === 'skill';
    const isEquipment = kind === 'equipment';

    const qty = isSkill ? 1 : Math.max(1, toInt(raw.qty ?? 1, 1));

    const hasDurability = raw.durability != null || raw.maxDurability != null;
    const maxDurability = hasDurability
        ? toNonNegInt(raw.maxDurability ?? raw.durability, 0)
        : null;
    const durability = maxDurability === null
        ? null
        : Math.min(toNonNegInt(raw.durability ?? maxDurability, maxDurability), maxDurability);

    const hasCharges = raw.charges != null || raw.maxCharges != null;
    const maxCharges = hasCharges ? toNonNegInt(raw.maxCharges ?? raw.charges, 0) : null;
    const charges = maxCharges === null
        ? null
        : Math.min(toNonNegInt(raw.charges ?? maxCharges, maxCharges), maxCharges);

    return {
        id: toText(raw.id, '').trim() || makeId('item'),
        name: toText(raw.name, 'Unnamed').trim() || 'Unnamed',
        kind,
        qty,
        equipped: isEquipment ? Boolean(raw.equipped) : false,
        slot: isEquipment ? (normalizeSlot(raw.slot) || 'accessory') : null,
        durability,
        maxDurability,
        charges,
        maxCharges,
        mods: normalizeMods(raw.mods),
        tags: Array.isArray(raw.tags) ? raw.tags.map((t) => toText(t)).filter(Boolean) : [],
        description: toText(raw.description, ''),
        unique: Boolean(raw.unique),
    };
}

export function normalizeInventory(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of list) {
        const record = createItemRecord(entry);
        if (seen.has(record.id)) record.id = makeId('item');
        seen.add(record.id);
        out.push(record);
    }
    return out;
}

function indexById(list, id) {
    return list.findIndex((record) => record.id === id);
}

function stackKey(record) {
    return `${record.kind}\u0000${record.name}\u0000${record.slot || ''}`;
}

/**
 * Add (or stack) a record. Returns a new inventory.
 */
export function addItem(inventory, input) {
    const list = normalizeInventory(inventory);
    const record = createItemRecord(input);

    if (record.kind !== 'skill' && !record.unique) {
        const idx = list.findIndex((r) => !r.unique && !r.equipped && stackKey(r) === stackKey(record));
        if (idx >= 0) {
            const merged = deepClone(list[idx]);
            merged.qty += record.qty;
            if (merged.maxCharges !== null && record.maxCharges !== null) {
                merged.maxCharges = Math.max(merged.maxCharges, record.maxCharges);
                merged.charges = Math.min(merged.maxCharges, (merged.charges ?? 0) + (record.charges ?? 0));
            }
            if (merged.maxDurability !== null && record.maxDurability !== null) {
                merged.maxDurability = Math.max(merged.maxDurability, record.maxDurability);
                merged.durability = Math.min(merged.maxDurability, (merged.durability ?? 0) + (record.durability ?? 0));
            }
            list[idx] = merged;
            return { inventory: list, record: deepClone(merged), stacked: true };
        }
    }

    list.push(record);
    return { inventory: list, record: deepClone(record), stacked: false };
}

/**
 * Split `qty` units off an existing stack into a new record id.
 */
export function splitStack(inventory, id, qty = 1) {
    const list = normalizeInventory(inventory);
    const idx = indexById(list, id);
    if (idx < 0) return { ok: false, error: 'not-found', inventory: list };
    const record = list[idx];
    if (record.kind === 'skill') return { ok: false, error: 'cannot-split-skill', inventory: list };
    const n = Math.max(1, toInt(qty, 1));
    if (record.qty <= 1 || n >= record.qty) return { ok: false, error: 'invalid-split', inventory: list };

    list[idx] = { ...deepClone(record), qty: record.qty - n };
    const split = deepClone(record);
    split.id = makeId('item');
    split.qty = n;
    split.equipped = false;
    list.push(split);
    return { ok: true, inventory: list, record: split };
}

export function removeItem(inventory, id, qty = 1) {
    const list = normalizeInventory(inventory);
    const idx = indexById(list, id);
    if (idx < 0) return { ok: false, error: 'not-found', inventory: list };
    const record = deepClone(list[idx]);
    if (record.kind === 'skill') {
        list.splice(idx, 1);
        return { ok: true, inventory: list, removed: record };
    }
    const n = Math.max(1, toInt(qty, 1));
    record.qty -= n;
    if (record.qty <= 0) {
        list.splice(idx, 1);
    } else {
        list[idx] = record;
    }
    return { ok: true, inventory: list, removed: record };
}

/**
 * Equip an equipment record. A slot may only hold one item; the previous
 * occupant is unequipped automatically.
 */
export function equipItem(inventory, id, slot) {
    const list = normalizeInventory(inventory);
    const idx = indexById(list, id);
    if (idx < 0) return { ok: false, error: 'not-found', inventory: list };
    if (list[idx].kind !== 'equipment') return { ok: false, error: 'not-equipment', inventory: list };

    const targetSlot = normalizeSlot(slot) || list[idx].slot || 'accessory';
    for (let i = 0; i < list.length; i++) {
        if (i === idx) continue;
        const r = list[i];
        if (r.kind === 'equipment' && r.equipped && r.slot === targetSlot) {
            list[i] = { ...deepClone(r), equipped: false };
        }
    }
    list[idx] = { ...deepClone(list[idx]), equipped: true, slot: targetSlot };
    return { ok: true, inventory: list, record: deepClone(list[idx]) };
}

export function unequipItem(inventory, id) {
    const list = normalizeInventory(inventory);
    const idx = indexById(list, id);
    if (idx < 0) return { ok: false, error: 'not-found', inventory: list };
    if (list[idx].kind !== 'equipment') return { ok: false, error: 'not-equipment', inventory: list };
    list[idx] = { ...deepClone(list[idx]), equipped: false };
    return { ok: true, inventory: list, record: deepClone(list[idx]) };
}

/**
 * Use/consume a record:
 *  - charged records spend a charge,
 *  - stackable items/consumables decrement qty (and are removed at 0),
 *  - durable equipment takes one point of wear.
 */
export function useItem(inventory, id, opts = {}) {
    const list = normalizeInventory(inventory);
    const idx = indexById(list, id);
    if (idx < 0) return { ok: false, error: 'not-found', inventory: list };
    const record = list[idx];
    if (record.kind === 'skill') return { ok: false, error: 'skill-not-usable', inventory: list };

    const out = deepClone(record);

    if (out.maxCharges !== null && out.charges !== null) {
        if (out.charges <= 0) return { ok: false, error: 'no-charges', inventory: list };
        out.charges = Math.max(0, out.charges - 1);
        list[idx] = out;
        return { ok: true, inventory: list, record: deepClone(out), effect: 'charge' };
    }

    if (out.kind === 'consumable' || out.kind === 'item') {
        const qty = Math.max(1, toInt(opts.qty ?? 1, 1));
        out.qty -= Math.min(qty, out.qty);
        if (out.qty <= 0) list.splice(idx, 1);
        else list[idx] = out;
        return { ok: true, inventory: list, record: out.qty > 0 ? deepClone(out) : null, effect: 'consumed' };
    }

    if (out.kind === 'equipment' && out.durability !== null) {
        out.durability = Math.max(0, out.durability - 1);
        if (out.durability === 0) out.equipped = false;
        list[idx] = out;
        return { ok: true, inventory: list, record: deepClone(out), effect: 'wear' };
    }

    return { ok: false, error: 'not-usable', inventory: list };
}

/**
 * Apply durability damage explicitly (combat wear, etc.).
 */
export function damageItem(inventory, id, amount = 1) {
    const list = normalizeInventory(inventory);
    const idx = indexById(list, id);
    if (idx < 0) return { ok: false, error: 'not-found', inventory: list };
    const out = deepClone(list[idx]);
    if (out.durability === null) return { ok: false, error: 'no-durability', inventory: list };
    out.durability = Math.max(0, out.durability - Math.max(1, toInt(amount, 1)));
    if (out.durability === 0) out.equipped = false;
    list[idx] = out;
    return { ok: true, inventory: list, record: deepClone(out) };
}

export function getEquipped(inventory) {
    return normalizeInventory(inventory).filter((r) => r.kind === 'equipment' && r.equipped);
}

export function getSkills(inventory) {
    return normalizeInventory(inventory).filter((r) => r.kind === 'skill');
}

/**
 * Sum attribute/resource modifiers from equipped gear, passive skills (by
 * default), and — when `opts.conditions` is supplied — active condition
 * modifiers (scaled by stacks). Condition normalization lives in
 * `src/conditions.js`; here we only read `mods`/`stacks` so items.js stays
 * free of a circular dependency.
 */
export function aggregateMods(inventory, opts = {}) {
    const includeSkills = opts.includeSkills !== false;
    const totals = {
        attributes: Object.fromEntries(ATTR_KEYS.map((k) => [k, 0])),
        resources: Object.fromEntries(RESOURCE_KEYS.map((k) => [k, 0])),
    };
    for (const record of normalizeInventory(inventory)) {
        const active = (record.kind === 'equipment' && record.equipped)
            || (includeSkills && record.kind === 'skill');
        if (!active) continue;
        const mods = normalizeMods(record.mods);
        for (const key of ATTR_KEYS) totals.attributes[key] += mods.attributes[key];
        for (const key of RESOURCE_KEYS) totals.resources[key] += mods.resources[key];
    }

    if (Array.isArray(opts.conditions)) {
        for (const condition of opts.conditions) {
            const stacks = Math.max(1, toInt(condition?.stacks, 1));
            const mods = normalizeMods(condition?.mods);
            for (const key of ATTR_KEYS) totals.attributes[key] += mods.attributes[key] * stacks;
            for (const key of RESOURCE_KEYS) totals.resources[key] += mods.resources[key] * stacks;
        }
    }

    return totals;
}

/**
 * Base attributes/resources + equipped/skill modifiers → effective values.
 * Resource shape: { hp: { cur, max }, mp: { cur, max }, sp: { cur, max } }.
 */
export function computeEffectiveStats(attributes, resources, inventory, opts = {}) {
    const mods = aggregateMods(inventory, opts);

    const effectiveAttributes = {};
    for (const key of ATTR_KEYS) {
        effectiveAttributes[key] = Math.max(0, toInt(attributes?.[key], 0) + mods.attributes[key]);
    }

    const effectiveResources = {};
    for (const key of RESOURCE_KEYS) {
        const source = resources?.[key];
        const baseMax = typeof source === 'object' && source !== null
            ? toNonNegInt(source.max, 0)
            : toNonNegInt(source, 0);
        const max = Math.max(1, baseMax + mods.resources[key]);
        const cur = Math.min(max, Math.max(0, toNonNegInt(source?.cur ?? max, max)));
        effectiveResources[key] = { cur, max };
    }

    return { attributes: effectiveAttributes, resources: effectiveResources, mods };
}
