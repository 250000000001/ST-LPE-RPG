import test from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_STAT_POINTS_PER_LEVEL,
    MAX_LEVEL,
    STAGES,
    addXp,
    advanceStage,
    canAdvanceStage,
    createProgression,
    highestStageForLevel,
    normalizeProgression,
    setLevel,
    spendStatPoints,
    tierForLevel,
    xpForLevel,
} from '../src/progression.js';

test('createProgression starts at level 1 / tier 1 / mortal', () => {
    const p = createProgression();
    assert.equal(p.level, 1);
    assert.equal(p.tier, 1);
    assert.equal(p.stage, 'mortal');
    assert.equal(p.statPoints, 0);
    assert.equal(p.xp, 0);
    assert.equal(p.xpToNext, xpForLevel(1));
});

test('xpForLevel grows with level and is 0 at max level', () => {
    assert.ok(xpForLevel(2) > xpForLevel(1));
    assert.ok(xpForLevel(10) > xpForLevel(5));
    assert.equal(xpForLevel(MAX_LEVEL), 0);
});

test('tier mapping matches the seven-tier ladder', () => {
    assert.equal(tierForLevel(1).tier, 1);
    assert.equal(tierForLevel(4).tier, 1);
    assert.equal(tierForLevel(5).tier, 2);
    assert.equal(tierForLevel(12).tier, 3);
    assert.equal(tierForLevel(13).tier, 4);
    assert.equal(tierForLevel(17).tier, 5);
    assert.equal(tierForLevel(21).tier, 6);
    assert.equal(tierForLevel(25).tier, 7);
});

test('addXp rolls over multiple levels and grants stat points', () => {
    const p = createProgression();
    const gain = xpForLevel(1) + xpForLevel(2);
    const result = addXp(p, gain);

    assert.equal(result.levelsGained, 2);
    assert.equal(result.progression.level, 3);
    assert.equal(result.progression.tier, 1);
    assert.equal(result.progression.xp, 0);
    assert.equal(result.progression.statPoints, 2 * DEFAULT_STAT_POINTS_PER_LEVEL);
    assert.equal(result.progression.milestones.level_2, true);
    assert.equal(result.progression.milestones.level_3, true);
});

test('addXp carries leftover xp and updates tier on tier boundary', () => {
    let p = createProgression();
    // Walk to level 4, then push exactly over into level 5.
    for (let lv = 1; lv < 4; lv++) {
        p = addXp(p, xpForLevel(lv)).progression;
    }
    assert.equal(p.level, 4);
    const result = addXp(p, xpForLevel(4) + 12);
    assert.equal(result.progression.level, 5);
    assert.equal(result.progression.tier, 2);
    assert.equal(result.progression.xp, 12);
});

test('addXp caps at MAX_LEVEL and zeroes XP', () => {
    const result = addXp(createProgression(), 10_000_000);
    assert.equal(result.progression.level, MAX_LEVEL);
    assert.equal(result.progression.tier, 7);
    assert.equal(result.progression.xp, 0);
    assert.equal(result.progression.xpToNext, 0);
    assert.equal(result.maxed, true);
    assert.equal(result.progression.statPoints, (MAX_LEVEL - 1) * DEFAULT_STAT_POINTS_PER_LEVEL);
});

test('spendStatPoints enforces the available balance', () => {
    const p = createProgression();
    p.statPoints = 3;
    const ok = spendStatPoints(p, 2);
    assert.equal(ok.ok, true);
    assert.equal(ok.progression.statPoints, 1);

    const fail = spendStatPoints(ok.progression, 5);
    assert.equal(fail.ok, false);
    assert.equal(fail.error, 'insufficient-stat-points');
    assert.equal(fail.progression.statPoints, 1);
});

test('setLevel updates tier/xp target without granting stat points', () => {
    const p = createProgression();
    const next = setLevel(p, 17);
    assert.equal(next.level, 17);
    assert.equal(next.tier, 5);
    assert.equal(next.statPoints, 0);
    assert.equal(next.xpToNext, xpForLevel(17));
});

test('ascension stages advance forward only and respect level gates', () => {
    const at13 = setLevel(createProgression(), 13);
    assert.equal(canAdvanceStage(at13, 'authority').ok, false); // needs lv17
    const element = advanceStage(at13, 'element');
    assert.equal(element.ok, true);
    assert.equal(element.progression.stage, 'element');

    const backward = advanceStage(element.progression, 'mortal');
    assert.equal(backward.ok, false);
    assert.equal(backward.error, 'not-forward');

    const at17 = setLevel(element.progression, 17);
    const authority = advanceStage(at17, 'authority');
    assert.equal(authority.ok, true);
    assert.equal(authority.progression.stage, 'authority');
});

test('normalizeProgression clamps invalid stage and xp', () => {
    const p = normalizeProgression({ level: 1, stage: 'divinity', xp: 99999, statPoints: -4 });
    assert.equal(p.stage, 'mortal');
    assert.equal(p.level, 1);
    assert.equal(p.xp <= p.xpToNext, true);
    assert.equal(p.statPoints, 0);
    assert.equal(highestStageForLevel(1).id, 'mortal');
    assert.equal(highestStageForLevel(25).id, 'godrealm');
    assert.ok(STAGES.length === 6);
});
