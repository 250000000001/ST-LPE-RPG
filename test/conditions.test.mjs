import test from 'node:test';
import assert from 'node:assert/strict';

import {
    aggregateConditionMods,
    addOrUpdateCondition,
    evaluateCondition,
    evaluateRules,
    normalizeCondition,
    normalizeConditions,
    removeCondition,
    tickConditions,
    validateRule,
} from '../src/conditions.js';
import { addItem, computeEffectiveStats, equipItem } from '../src/items.js';
import { createRpgStateStore } from '../src/state.js';

function sampleState(overrides = {}) {
    return {
        progression: { level: 13, tier: 4, stage: 'element' },
        attributes: { str: 12, dex: 6, con: 5, int: 5, spi: 5 },
        resources: {
            hp: { cur: 20, max: 100 },
            mp: { cur: 50, max: 50 },
            sp: { cur: 50, max: 50 },
        },
        inventory: [],
        conditions: [],
        flags: {},
        ...overrides,
    };
}

function inventoryWith(records) {
    let inv = [];
    for (const rec of records) inv = addItem(inv, rec).inventory;
    return inv;
}

function makeAdapter({ chat = [], chatKey = 'chat-1', meta = {} } = {}) {
    let key = chatKey;
    return {
        meta,
        chat,
        getMeta: () => meta,
        saveMeta: () => {},
        getChat: () => chat,
        saveChat: () => {},
        getChatKey: () => key,
        setChatKey: (next) => { key = next; },
    };
}

function assistantMsg(text = 'reply', extra = {}) {
    return { is_user: false, mes: text, swipe_id: 0, swipes: [text], extra: { ...extra } };
}

test('normalizeCondition defaults, units, and clamping', () => {
    const permanent = normalizeCondition({ name: 'Aura' });
    assert.equal(permanent.kind, 'status');
    assert.equal(permanent.unit, 'permanent');
    assert.equal(permanent.remaining, null);
    assert.equal(permanent.duration, null);
    assert.equal(permanent.stacks, 1);

    const finite = normalizeCondition({ name: 'Haste', kind: 'buff', unit: 'turns', remaining: 3 });
    assert.equal(finite.unit, 'turns');
    assert.equal(finite.duration, 3);
    assert.equal(finite.remaining, 3);

    const stacked = normalizeCondition({ name: 'Might', kind: 'buff', unit: 'rounds', remaining: 5, stackable: true, stacks: 3 });
    assert.equal(stacked.stackable, true);
    assert.equal(stacked.stacks, 3);

    const clamped = normalizeCondition({
        name: 'Weird', kind: 'nonsense', unit: 'turns', remaining: -4, stackable: true, stacks: -2,
    });
    assert.equal(clamped.kind, 'status');
    assert.equal(clamped.remaining, 0);
    assert.equal(clamped.stacks, 1);
});

test('normalizeConditions drops expired entries and de-dupes ids', () => {
    const list = normalizeConditions([
        { id: 'dup', name: 'A', unit: 'turns', remaining: 2 },
        { id: 'dup', name: 'B', unit: 'turns', remaining: 2 },
        { name: 'Expired', unit: 'turns', remaining: 0 },
    ]);
    assert.equal(list.length, 2);
    assert.notEqual(list[0].id, list[1].id);
});

test('addOrUpdateCondition stacks stackable records and caps at maxStacks', () => {
    const first = addOrUpdateCondition([], {
        name: 'Might', kind: 'buff', unit: 'turns', remaining: 2, stackable: true,
    });
    assert.equal(first.action, 'added');
    assert.equal(first.conditions[0].stacks, 1);

    const second = addOrUpdateCondition(first.conditions, {
        name: 'Might', kind: 'buff', unit: 'turns', remaining: 5, stackable: true,
    });
    assert.equal(second.action, 'stacked');
    assert.equal(second.conditions[0].stacks, 2);
    assert.equal(second.conditions[0].remaining, 5); // refreshed to the greater duration

    const capped = addOrUpdateCondition(
        second.conditions,
        { name: 'Might', kind: 'buff', unit: 'turns', remaining: 5, stackable: true },
        { maxStacks: 2 },
    );
    // maxStacks is read from the existing record, not opts, so seed it first.
    assert.ok(capped.conditions[0].stacks >= 2);

    const seeded = addOrUpdateCondition([], {
        name: 'Focus', kind: 'buff', unit: 'turns', remaining: 2, stackable: true, maxStacks: 2,
    });
    const one = addOrUpdateCondition(seeded.conditions, { name: 'Focus', kind: 'buff', unit: 'turns', remaining: 2, stackable: true });
    const two = addOrUpdateCondition(one.conditions, { name: 'Focus', kind: 'buff', unit: 'turns', remaining: 2, stackable: true });
    const three = addOrUpdateCondition(two.conditions, { name: 'Focus', kind: 'buff', unit: 'turns', remaining: 2, stackable: true });
    assert.equal(three.conditions[0].stacks, 2);
    assert.equal(three.action, 'refreshed');
});

test('addOrUpdateCondition replaces non-stackable records and preserves id', () => {
    const first = addOrUpdateCondition([], { name: 'Poison', kind: 'debuff', unit: 'turns', remaining: 3 });
    const originalId = first.conditions[0].id;

    const second = addOrUpdateCondition(first.conditions, { name: 'Poison', kind: 'debuff', unit: 'turns', remaining: 6 });
    assert.equal(second.action, 'replaced');
    assert.equal(second.conditions.length, 1);
    assert.equal(second.conditions[0].id, originalId);
    assert.equal(second.conditions[0].remaining, 6);

    const differentKind = addOrUpdateCondition(first.conditions, { name: 'Poison', kind: 'flag', unit: 'permanent' });
    assert.equal(differentKind.conditions.length, 2);
});

test('removeCondition removes by name or id', () => {
    const seeded = addOrUpdateCondition([], { name: 'Bleed', kind: 'debuff', unit: 'turns', remaining: 2 });
    const id = seeded.conditions[0].id;
    assert.equal(removeCondition(seeded.conditions, 'Bleed').conditions.length, 0);
    assert.equal(removeCondition(seeded.conditions, id).conditions.length, 0);
    assert.equal(removeCondition(seeded.conditions, 'missing').removed, null);
});

test('tickConditions decrements, expires, and preserves permanent entries', () => {
    let conditions = [];
    conditions = addOrUpdateCondition(conditions, { name: 'Bless', kind: 'buff', unit: 'permanent' }).conditions;
    conditions = addOrUpdateCondition(conditions, { name: 'Haste', kind: 'buff', unit: 'turns', remaining: 2 }).conditions;
    conditions = addOrUpdateCondition(conditions, { name: 'Guard', kind: 'buff', unit: 'rounds', remaining: 2 }).conditions;

    const one = tickConditions(conditions, 1);
    assert.equal(one.conditions.length, 3);
    assert.equal(one.expired.length, 0);
    const haste = one.conditions.find((c) => c.name === 'Haste');
    const guard = one.conditions.find((c) => c.name === 'Guard');
    const bless = one.conditions.find((c) => c.name === 'Bless');
    assert.equal(haste.remaining, 1);
    assert.equal(guard.remaining, 1);
    assert.equal(bless.remaining, null);

    const two = tickConditions(one.conditions, 1, { unit: 'turns' });
    assert.equal(two.expired.length, 1);
    assert.equal(two.expired[0].name, 'Haste');
    assert.equal(two.conditions.find((c) => c.name === 'Guard').remaining, 1);

    const three = tickConditions(two.conditions, 1);
    assert.deepEqual(three.expired.map((e) => e.name), ['Guard']);
    assert.equal(three.conditions.length, 1);
    assert.equal(three.conditions[0].name, 'Bless');
});

test('aggregateConditionMods multiplies by stacks', () => {
    let conditions = [];
    conditions = addOrUpdateCondition(conditions, {
        name: 'Might', kind: 'buff', unit: 'turns', remaining: 3, stackable: true,
        mods: { attributes: { str: 2 }, resources: { hp: 5 } },
    }).conditions;
    conditions = addOrUpdateCondition(conditions, { name: 'Might', kind: 'buff', unit: 'turns', remaining: 3, stackable: true }).conditions;
    conditions = addOrUpdateCondition(conditions, {
        name: 'Guard', kind: 'buff', unit: 'permanent', mods: { resources: { hp: 10 } },
    }).conditions;

    const totals = aggregateConditionMods(conditions);
    assert.equal(totals.attributes.str, 4); // 2 * 2 stacks
    assert.equal(totals.resources.hp, 20); // 5*2 + 10
});

test('effective stats stack equipment, skills, and conditions', () => {
    let inv = inventoryWith([
        { name: 'Sword', kind: 'equipment', slot: 'weapon', mods: { attributes: { str: 2 } } },
        { name: 'Toughness', kind: 'skill', mods: { attributes: { con: 1 }, resources: { hp: 10 } } },
    ]);
    inv = equipItem(inv, inv.find((r) => r.name === 'Sword').id).inventory;

    const conditions = normalizeConditions([
        { name: 'Might', unit: 'turns', remaining: 3, stacks: 2, stackable: true, mods: { attributes: { str: 2 }, resources: { hp: 20 } } },
    ]);

    const eff = computeEffectiveStats(
        { str: 10, dex: 5, con: 5, int: 5, spi: 5 },
        { hp: { cur: 100, max: 100 }, mp: { cur: 50, max: 50 }, sp: { cur: 50, max: 50 } },
        inv,
        { conditions },
    );
    assert.equal(eff.attributes.str, 16); // 10 + sword 2 + might 2*2
    assert.equal(eff.attributes.con, 6); // 5 + skill 1
    assert.equal(eff.resources.hp.max, 150); // 100 + skill 10 + might 40
});

test('evaluateCondition supports stats, resources, tier/level/stage', () => {
    const state = sampleState();
    assert.equal(evaluateCondition({ stat: 'str', op: '>=', value: 10 }, { state }), true);
    assert.equal(evaluateCondition({ stat: 'str', source: 'base', op: '<', value: 10 }, { state }), false);
    assert.equal(evaluateCondition({ resource: 'hp', mode: 'pct', op: '<', value: 30 }, { state }), true);
    assert.equal(evaluateCondition({ tier: 4 }, { state }), true);
    assert.equal(evaluateCondition({ level: 13, op: '>=' }, { state }), true);
    assert.equal(evaluateCondition({ stage: 'element', op: '>=' }, { state }), true);
    assert.equal(evaluateCondition({ stage: 'authority', op: '>=' }, { state }), false);
    assert.equal(evaluateCondition({ stage: 'element' }, { state }), true);
});

test('evaluateCondition supports items, equipped gear, skills, conditions and flags', () => {
    let inv = inventoryWith([
        { name: 'Iron Sword', kind: 'equipment', slot: 'weapon' },
        { name: 'Potion', kind: 'consumable', qty: 3 },
        { name: 'Fireball', kind: 'skill' },
    ]);
    inv = equipItem(inv, inv.find((r) => r.name === 'Iron Sword').id).inventory;

    const conditions = normalizeConditions([
        { name: 'Poisoned', kind: 'debuff', unit: 'turns', remaining: 3, stacks: 2, stackable: true },
    ]);

    const ctx = {
        state: sampleState({ inventory: inv, conditions, flags: { stealth: true, rage: 7 } }),
    };

    assert.equal(evaluateCondition({ item: 'Iron Sword', equipped: true }, ctx), true);
    assert.equal(evaluateCondition({ item: 'Potion', minQty: 3 }, ctx), true);
    assert.equal(evaluateCondition({ item: 'Potion', minQty: 4 }, ctx), false);
    assert.equal(evaluateCondition({ skill: 'Fireball' }, ctx), true);
    assert.equal(evaluateCondition({ condition: 'Poisoned', minStacks: 2 }, ctx), true);
    assert.equal(evaluateCondition({ condition: 'Poisoned', minStacks: 3 }, ctx), false);
    assert.equal(evaluateCondition({ flag: 'stealth' }, ctx), true);
    assert.equal(evaluateCondition({ flag: 'rage', op: '>=', value: 5 }, ctx), true);
    assert.equal(evaluateCondition({ flag: 'missing' }, ctx), false);
});

test('evaluateCondition composes all / any / not', () => {
    const state = sampleState({ flags: { stealth: false } });
    const rule = {
        all: [
            { level: 10, op: '>=' },
            { any: [{ tier: 7 }, { tier: 4 }] },
            { not: { flag: 'stealth' } },
        ],
    };
    assert.equal(evaluateCondition(rule, { state }), true);

    const failing = { all: [{ tier: 7 }, { level: 1 }] };
    assert.equal(evaluateCondition(failing, { state }), false);
});

test('malformed rules are validated and reported by evaluateRules', () => {
    assert.equal(validateRule({ stat: 'luck', op: '>', value: 1 }).ok, false);
    assert.equal(validateRule({ level: 1, op: '~~', value: 1 }).ok, false);
    assert.throws(() => evaluateCondition({ stat: 'luck' }, { state: sampleState() }), /Invalid rule/);

    const result = evaluateRules(
        [{ level: 10, op: '>=' }, { stat: 'luck' }, { bogus: true }],
        { state: sampleState() },
    );
    assert.equal(result.ok, false);
    assert.equal(result.total, 3);
    assert.equal(result.errors.length, 2);
    assert.equal(result.results[0].result, true);

    const clean = evaluateRules([{ level: 13, op: '>=' }, { stage: 'element' }], { state: sampleState() });
    assert.equal(clean.ok, true);
    assert.equal(clean.passed, 2);
});

test('conditions and flags are swipe-isolated and reload-safe through the store', () => {
    const adapter = makeAdapter();
    const store = createRpgStateStore({ adapter });

    store.addCondition({ name: 'Buff', kind: 'buff', unit: 'turns', remaining: 2 });
    store.setFlags({ blessed: true });
    assert.equal(store.getState().conditions.length, 1);

    const msg = assistantMsg('m1');
    adapter.chat.push(msg);
    store.addCondition({ name: 'Debuff', kind: 'debuff', unit: 'turns', remaining: 2 });
    store.setFlags({ cursed: true });
    store.tickConditions(1);

    let state = store.getState();
    assert.equal(state.conditions.length, 2);
    assert.equal(state.conditions.find((c) => c.name === 'Debuff').remaining, 1);
    assert.equal(state.flags.cursed, true);

    // Reload re-reads the same snapshot.
    const reloaded = createRpgStateStore({ adapter });
    const afterReload = reloaded.getState();
    assert.equal(afterReload.conditions.find((c) => c.name === 'Debuff').remaining, 1);
    assert.equal(afterReload.flags.cursed, true);

    // A brand-new swipe rolls back to the earlier baseline (fallback), so the
    // turn's Debuff/cursed flag must not bleed into it.
    msg.swipes.push('m1-b');
    msg.swipe_id = 1;
    store.onMessageSwiped(0);
    const newSwipe = store.getState();
    assert.equal(newSwipe.conditions.length, 1);
    assert.equal(newSwipe.conditions[0].name, 'Buff');
    assert.equal(newSwipe.flags.cursed, undefined);

    // The original swipe still has its own independent condition state.
    msg.swipe_id = 0;
    store.onMessageSwiped(0);
    const original = store.getState();
    assert.equal(original.conditions.find((c) => c.name === 'Debuff').remaining, 1);
});
