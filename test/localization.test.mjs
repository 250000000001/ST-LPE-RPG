import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

import {
    CONDITION_KIND_LABELS,
    DURATION_UNIT_LABELS,
    tickConditions,
} from '../src/conditions.js';
import {
    ATTR_LABELS,
    ATTR_SHORT_LABELS,
    KIND_LABELS,
    RESOURCE_LABELS,
    SLOT_LABELS,
    equipItem,
    normalizeMods,
} from '../src/items.js';
import {
    STAGES,
    TIERS,
    advanceStage,
    canAdvanceStage,
    normalizeStageId,
    stageName,
} from '../src/progression.js';
import { effectiveStats, normalizeRpgState } from '../src/state.js';

const CJK = /[\u4e00-\u9fff]/u;
const repo = new URL('../', import.meta.url);

test('RPG JavaScript and CSS sources contain no literal CJK characters', () => {
    const files = ['index.js', 'style.css', ...readdirSync(new URL('src/', repo), { recursive: true })
        .filter((path) => /\.(?:js|css)$/i.test(path))
        .map((path) => 'src/' + path.replaceAll('\\', '/'))];
    for (const file of files) {
        assert.doesNotMatch(readFileSync(new URL(file, repo), 'utf8'), CJK, file);
    }
});

test('rendered labels, tiers, and stages use the English display names', () => {
    const tables = [
        [ATTR_LABELS, ['Strength', 'Agility', 'Constitution', 'Intelligence', 'Spirit']],
        [ATTR_SHORT_LABELS, ['STR', 'DEX', 'CON', 'INT', 'SPI']],
        [RESOURCE_LABELS, ['HP', 'MP', 'SP']],
        [KIND_LABELS, ['Item', 'Equipment', 'Consumable', 'Skill']],
        [SLOT_LABELS, ['Weapon', 'Off-Hand', 'Armor', 'Head', 'Accessory', 'Trinket']],
        [CONDITION_KIND_LABELS, ['Buff', 'Debuff', 'Status', 'Flag']],
        [DURATION_UNIT_LABELS, ['turns', 'rounds', 'permanent']],
    ];
    for (const [table, labels] of tables) {
        assert.deepEqual(Object.values(table), labels);
        assert.doesNotMatch(Object.values(table).join(' '), CJK);
    }
    const tierNames = TIERS.map(({ name }) => name);
    const stageNames = STAGES.map(({ name }) => name);
    assert.deepEqual(tierNames, ['Common', 'Veteran', 'Elite', 'Epic', 'Legendary', 'Mythic', 'Divine']);
    assert.deepEqual(stageNames, ['Mortal', 'Element', 'Authority', 'Law', 'Divinity', 'Divine Realm']);
    assert.doesNotMatch([...tierNames, ...stageNames].join(' '), CJK);
});

test('a legacy CN save keeps its stage, stats, equipped bonuses, and condition duration', () => {
    const legacy = {
        level: 13,
        stage: '\u8981\u7d20',
        attributes: { '\u529b\u91cf': 12, '\u654f\u6377': 9, '\u4f53\u8d28': 11, '\u667a\u529b': 8, '\u7cbe\u795e': 10 },
        resources: {
            '\u751f\u547d\u503c': { '\u5f53\u524d': 75, '\u4e0a\u9650': 100 },
            '\u9b54\u529b': { current: 20, max: 30 },
            '\u4f53\u529b': 40,
        },
        inventory: [{
            name: 'Iron Blade',
            kind: '\u88c5\u5907',
            slot: '\u6b66\u5668',
            equipped: true,
            mods: { attributes: { '\u529b\u91cf': 3 } },
        }],
        conditions: [{ name: 'Haste', kind: '\u589e\u76ca', unit: '\u56de\u5408', duration: 3 }],
    };
    const state = normalizeRpgState(legacy);
    assert.equal(state.progression.stage, 'element');
    assert.deepEqual(state.attributes, { str: 12, dex: 9, con: 11, int: 8, spi: 10 });
    assert.deepEqual(state.resources, { hp: { cur: 75, max: 100 }, mp: { cur: 20, max: 30 }, sp: { cur: 40, max: 40 } });
    const [blade] = state.inventory;
    assert.equal(blade.kind, 'equipment');
    assert.equal(blade.slot, 'weapon');
    assert.equal(blade.equipped, true);
    assert.equal(blade.mods.attributes.str, 3);
    const [haste] = state.conditions;
    assert.equal(haste.kind, 'buff');
    assert.equal(haste.unit, 'turns');
    assert.equal(haste.remaining, 3);
    assert.equal(effectiveStats(legacy).attributes.str, 15);
    assert.equal(effectiveStats(state).attributes.str, 15);
});

test('the supplied misdecoded save fixture also retains its canonical values', () => {
    const state = normalizeRpgState({
        level: 13,
        stage: 'è¦\u0081ç´\u00a0',
        attributes: { 'åŠ›é‡\u008f': 12, 'æ•\u008fæ\u008d·': 9, 'ä½“è´¨': 11, 'æ™ºåŠ›': 8, 'ç²¾ç¥ž': 10 },
        inventory: [{
            name: 'Iron Blade', kind: 'è£…å¤‡', slot: 'æ\u00ad¦å™¨', equipped: true,
            mods: { attributes: { 'åŠ›é‡\u008f': 3 } },
        }],
        conditions: [{ name: 'Haste', kind: 'å¢žç›Š', unit: 'å›žå\u0090ˆ', duration: 3 }],
    });
    assert.equal(state.progression.stage, 'element');
    assert.deepEqual(state.attributes, { str: 12, dex: 9, con: 11, int: 8, spi: 10 });
    assert.equal(state.inventory[0].slot, 'weapon');
    assert.equal(state.conditions[0].kind, 'buff');
    assert.equal(state.conditions[0].unit, 'turns');
    assert.equal(state.conditions[0].remaining, 3);
    assert.equal(effectiveStats(state).attributes.str, 15);
});

test('stage advancement and names accept CN and case-insensitive English aliases', () => {
    const legacyNames = [
        '\u51e1\u4eba', '\u8981\u7d20', '\u6743\u80fd', '\u6cd5\u5219', '\u795e\u4f4d', '\u795e\u56fd',
    ];
    for (const [i, stage] of STAGES.entries()) {
        const legacy = legacyNames[i];
        assert.equal(normalizeStageId(legacy), stage.id);
        assert.equal(normalizeStageId(stage.name.toUpperCase()), stage.id);
        assert.equal(stageName(legacy), stage.name);
    }

    const progression = { level: 25, stage: '\u795e\u4f4d' };
    assert.deepEqual(canAdvanceStage(progression, 'DIVINE REALM'), { ok: true });
    const advanced = advanceStage(progression, '\u795e\u56fd');
    assert.equal(advanced.progression.stage, 'godrealm');
    assert.equal(advanced.progression.milestones.stage_godrealm, true);
    assert.deepEqual(canAdvanceStage(progression, 'unknown'), { ok: false, error: 'unknown-stage' });
});

test('mixed keys preserve canonical values and legacy resource bonuses affect maxima', () => {
    const { attributes, resources } = normalizeMods({
        attributes: { str: 0, Strength: 99, DEXTERITY: -2, Constitution: 1, INTELLIGENCE: 4, Spirit: 5 },
        resources: { '\u751f\u547d': { current: 1, max: 5 }, '\u6cd5\u529b': { '\u4e0a\u9650': -2 }, '\u7cbe\u529b': 3 },
    });
    assert.deepEqual(attributes, { str: 0, dex: -2, con: 1, int: 4, spi: 5 });
    assert.deepEqual(resources, { hp: 5, mp: -2, sp: 3 });
    assert.equal(normalizeRpgState({ attributes: { aGiLiTy: 9 } }).attributes.dex, 9);
});

test('legacy slot aliases share an equipment slot and legacy tick filters select the right unit', () => {
    const inventory = [
        { id: 'old', kind: '\u88c5\u5907', slot: '\u526f\u624b', equipped: true },
        { id: 'new', kind: 'equipment', slot: 'offhand' },
    ];
    const equipped = equipItem(inventory, 'new', '\u526f\u624b');
    assert.deepEqual(equipped.inventory.map(({ slot, equipped }) => [slot, equipped]), [
        ['offhand', false], ['offhand', true],
    ]);

    const { conditions } = tickConditions([
        { kind: '\u589e\u76ca', unit: '\u56de\u5408', duration: 2 },
        { kind: '\u51cf\u76ca', unit: '\u8f6e', duration: 2 },
        { kind: '\u6807\u8bb0', unit: '\u6c38\u4e45', duration: 2 },
    ], 1, { unit: '\u8f6e' });
    assert.deepEqual(conditions.map(({ kind, unit, remaining }) => [kind, unit, remaining]), [
        ['buff', 'turns', 2], ['debuff', 'rounds', 1], ['flag', 'permanent', null],
    ]);
});
