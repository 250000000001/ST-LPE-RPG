/**
 * ST-LPE-RPG — progression: tier / level / XP / ascension stage.
 *
 * Mirrors the "Life Tier" + "Ascension Ladder" shape used by the reference
 * card, but stays compact and deterministic for Phase 1. No condition/tick
 * engine here; that belongs to Phase 2 (`src/conditions.js`).
 */

import { createLegacyAliasMap } from './localization.js';

export const MAX_LEVEL = 25;
export const DEFAULT_STAT_POINTS_PER_LEVEL = 3;

export const TIERS = Object.freeze([
    { tier: 1, name: 'Common', minLevel: 1, maxLevel: 4 },
    { tier: 2, name: 'Veteran', minLevel: 5, maxLevel: 8 },
    { tier: 3, name: 'Elite', minLevel: 9, maxLevel: 12 },
    { tier: 4, name: 'Epic', minLevel: 13, maxLevel: 16 },
    { tier: 5, name: 'Legendary', minLevel: 17, maxLevel: 20 },
    { tier: 6, name: 'Mythic', minLevel: 21, maxLevel: 24 },
    { tier: 7, name: 'Divine', minLevel: 25, maxLevel: 25 },
]);

export const STAGES = Object.freeze([
    { id: 'mortal', name: 'Mortal', minLevel: 1, order: 0 },
    { id: 'element', name: 'Element', minLevel: 13, order: 1 },
    { id: 'authority', name: 'Authority', minLevel: 17, order: 2 },
    { id: 'law', name: 'Law', minLevel: 21, order: 3 },
    { id: 'divinity', name: 'Divinity', minLevel: 25, order: 4 },
    { id: 'godrealm', name: 'Divine Realm', minLevel: 25, order: 5 },
]);

const STAGE_BY_ID = new Map(STAGES.map((s) => [s.id, s]));
const STAGE_ALIASES = createLegacyAliasMap([
    ...STAGES.map(({ name, id }) => [name.toLowerCase(), id]),
    ['\u51e1\u4eba', 'mortal'],
    ['\u8981\u7d20', 'element'],
    ['\u6743\u80fd', 'authority'],
    ['\u6cd5\u5219', 'law'],
    ['\u795e\u4f4d', 'divinity'],
    ['\u795e\u56fd', 'godrealm'],
]);

export function normalizeStageId(raw) {
    if (typeof raw !== 'string') return undefined;
    const key = raw.trim().toLowerCase();
    return STAGE_BY_ID.has(key) ? key : STAGE_ALIASES.get(key);
}

export function clampLevel(level) {
    const n = Math.trunc(Number(level));
    if (!Number.isFinite(n)) return 1;
    return Math.min(MAX_LEVEL, Math.max(1, n));
}

export function tierForLevel(level) {
    const lv = clampLevel(level);
    return TIERS.find((t) => lv >= t.minLevel && lv <= t.maxLevel) || TIERS[0];
}

export function tierName(level) {
    return tierForLevel(level).name;
}

/** XP required to advance FROM the given level to the next one. */
export function xpForLevel(level) {
    const lv = clampLevel(level);
    if (lv >= MAX_LEVEL) return 0;
    return Math.round(120 * Math.pow(1.25, lv - 1));
}

export function highestStageForLevel(level) {
    const lv = clampLevel(level);
    let best = STAGES[0];
    for (const stage of STAGES) {
        if (stage.minLevel <= lv) best = stage;
    }
    return best;
}

export function createProgression() {
    return {
        level: 1,
        xp: 0,
        xpToNext: xpForLevel(1),
        tier: 1,
        stage: 'mortal',
        statPoints: 0,
        milestones: {},
    };
}

export function emptyProgression() {
    return createProgression();
}

export function normalizeProgression(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const level = clampLevel(source.level ?? 1);
    let stageId = normalizeStageId(source.stage) ?? 'mortal';

    const chosen = STAGE_BY_ID.get(stageId);
    const maxStage = highestStageForLevel(level);
    if (!chosen || chosen.minLevel > level) stageId = maxStage.id;

    const xpToNext = level >= MAX_LEVEL ? 0 : xpForLevel(level);
    let xp = Math.max(0, Math.trunc(Number(source.xp) || 0));
    if (level >= MAX_LEVEL) xp = 0;
    else if (xpToNext > 0) xp = Math.min(xp, xpToNext);

    return {
        level,
        xp,
        xpToNext,
        tier: tierForLevel(level).tier,
        stage: stageId,
        statPoints: Math.max(0, Math.trunc(Number(source.statPoints) || 0)),
        milestones: source.milestones && typeof source.milestones === 'object'
            ? { ...source.milestones }
            : {},
    };
}

/**
 * Add XP, rolling over as many levels as needed up to MAX_LEVEL.
 */
export function addXp(progression, amount, opts = {}) {
    const perLevel = Number.isFinite(Number(opts.statPointsPerLevel))
        ? Math.max(0, Math.trunc(Number(opts.statPointsPerLevel)))
        : DEFAULT_STAT_POINTS_PER_LEVEL;

    const prog = normalizeProgression(progression);
    const gained = Math.max(0, Math.trunc(Number(amount) || 0));

    if (prog.level >= MAX_LEVEL) {
        return { progression: { ...prog, xp: 0, xpToNext: 0 }, levelsGained: 0, statPointsGained: 0, maxed: true };
    }

    prog.xp += gained;
    let levelsGained = 0;
    let guard = 0;

    while (guard++ < MAX_LEVEL && prog.level < MAX_LEVEL && prog.xpToNext > 0 && prog.xp >= prog.xpToNext) {
        prog.xp -= prog.xpToNext;
        prog.level += 1;
        levelsGained += 1;
        prog.statPoints += perLevel;
        prog.tier = tierForLevel(prog.level).tier;
        prog.milestones[`level_${prog.level}`] = true;
        prog.milestones[`tier_${prog.tier}`] = true;
        prog.xpToNext = prog.level >= MAX_LEVEL ? 0 : xpForLevel(prog.level);
    }

    if (prog.level >= MAX_LEVEL) {
        prog.xp = 0;
        prog.xpToNext = 0;
    }

    return {
        progression: normalizeProgression(prog),
        levelsGained,
        statPointsGained: levelsGained * perLevel,
        maxed: prog.level >= MAX_LEVEL,
    };
}

/** Set level directly (UI editor). Does not grant stat points. */
export function setLevel(progression, level) {
    const prog = normalizeProgression(progression);
    const next = clampLevel(level);
    prog.level = next;
    prog.tier = tierForLevel(next).tier;
    prog.xpToNext = next >= MAX_LEVEL ? 0 : xpForLevel(next);
    if (next >= MAX_LEVEL) prog.xp = 0;
    else if (prog.xpToNext > 0) prog.xp = Math.min(prog.xp, prog.xpToNext);

    const stage = STAGE_BY_ID.get(prog.stage);
    if (!stage || stage.minLevel > next) prog.stage = highestStageForLevel(next).id;
    return prog;
}

/** Spend stat points; returns { ok, progression, error? }. */
export function spendStatPoints(progression, n = 1) {
    const prog = normalizeProgression(progression);
    const cost = Math.max(1, Math.trunc(Number(n) || 1));
    if (prog.statPoints < cost) {
        return { ok: false, error: 'insufficient-stat-points', progression: prog };
    }
    prog.statPoints -= cost;
    return { ok: true, progression: prog };
}

export function canAdvanceStage(progression, targetStageId) {
    const prog = normalizeProgression(progression);
    const target = STAGE_BY_ID.get(normalizeStageId(targetStageId));
    if (!target) return { ok: false, error: 'unknown-stage' };
    const current = STAGE_BY_ID.get(prog.stage) || STAGES[0];
    if (target.order <= current.order) return { ok: false, error: 'not-forward' };
    if (prog.level < target.minLevel) return { ok: false, error: 'level-too-low', requiredLevel: target.minLevel };
    return { ok: true };
}

/** Advance the ascension stage forward (never backward). */
export function advanceStage(progression, targetStageId) {
    const stageId = normalizeStageId(targetStageId);
    const check = canAdvanceStage(progression, stageId);
    if (!check.ok) return { ...check, progression: normalizeProgression(progression) };
    const prog = normalizeProgression(progression);
    prog.stage = stageId;
    prog.milestones[`stage_${stageId}`] = true;
    return { ok: true, progression: prog };
}

export function stageName(stageId) {
    return STAGE_BY_ID.get(normalizeStageId(stageId))?.name || stageId;
}
