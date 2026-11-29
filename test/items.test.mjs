import test from 'node:test';
import assert from 'node:assert/strict';

import {
    addItem,
    aggregateMods,
    computeEffectiveStats,
    createItemRecord,
    damageItem,
    equipItem,
    getEquipped,
    getSkills,
    normalizeInventory,
    removeItem,
    splitStack,
    unequipItem,
    useItem,
} from '../src/items.js';

test('createItemRecord normalizes defaults and mods', () => {
    const rec = createItemRecord({
        name: 'Iron Sword',
        kind: 'equipment',
        mods: { attributes: { str: 2 }, resources: { hp: 10 } },
        tags: ['metal'],
    });
    assert.equal(rec.kind, 'equipment');
    assert.equal(rec.equipped, false);
    assert.equal(rec.slot, 'accessory');
    assert.equal(rec.qty, 1);
    assert.equal(rec.mods.attributes.str, 2);
    assert.equal(rec.mods.resources.hp, 10);
    assert.deepEqual(rec.tags, ['metal']);
});

test('invalid kind falls back to item; skill qty is forced to 1', () => {
    assert.equal(createItemRecord({ kind: 'nonsense' }).kind, 'item');
    assert.equal(createItemRecord({ kind: 'skill', qty: 9 }).qty, 1);
});

test('addItem stacks compatible records and respects unique', () => {
    let inv = [];
    inv = addItem(inv, { name: 'Potion', kind: 'consumable', qty: 2 }).inventory;
    const stacked = addItem(inv, { name: 'Potion', kind: 'consumable', qty: 3 });
    assert.equal(stacked.stacked, true);
    assert.equal(stacked.inventory.length, 1);
    assert.equal(stacked.inventory[0].qty, 5);

    const unique = addItem(stacked.inventory, { name: 'Potion', kind: 'consumable', qty: 1, unique: true });
    assert.equal(unique.stacked, false);
    assert.equal(unique.inventory.length, 2);
});

test('splitStack splits a quantity off into a new id', () => {
    let inv = addItem([], { name: 'Arrow', kind: 'item', qty: 10 }).inventory;
    const result = splitStack(inv, inv[0].id, 4);
    assert.equal(result.ok, true);
    assert.equal(result.inventory.length, 2);
    const quantities = result.inventory.map((r) => r.qty).sort((a, b) => a - b);
    assert.deepEqual(quantities, [4, 6]);

    const bad = splitStack(result.inventory, result.inventory[0].id, 999);
    assert.equal(bad.ok, false);
});

test('equip/unequip enforces one item per slot', () => {
    let inv = addItem([], { name: 'Sword', kind: 'equipment', slot: 'weapon' }).inventory;
    inv = addItem(inv, { name: 'Axe', kind: 'equipment', slot: 'weapon' }).inventory;
    const sword = inv.find((r) => r.name === 'Sword');
    const axe = inv.find((r) => r.name === 'Axe');

    inv = equipItem(inv, sword.id).inventory;
    assert.equal(getEquipped(inv).length, 1);

    const swapped = equipItem(inv, axe.id);
    assert.equal(swapped.ok, true);
    const equipped = getEquipped(swapped.inventory);
    assert.equal(equipped.length, 1);
    assert.equal(equipped[0].name, 'Axe');
    assert.equal(swapped.inventory.find((r) => r.name === 'Sword').equipped, false);

    const off = unequipItem(swapped.inventory, axe.id);
    assert.equal(getEquipped(off.inventory).length, 0);
});

test('equip rejects non-equipment records', () => {
    const inv = addItem([], { name: 'Rock', kind: 'item' }).inventory;
    const result = equipItem(inv, inv[0].id);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'not-equipment');
});

test('useItem consumes stackables and removes them at zero', () => {
    let inv = addItem([], { name: 'Herb', kind: 'consumable', qty: 2 }).inventory;
    const used = useItem(inv, inv[0].id);
    assert.equal(used.effect, 'consumed');
    assert.equal(used.inventory[0].qty, 1);

    const usedLast = useItem(used.inventory, used.inventory[0].id);
    assert.equal(usedLast.inventory.length, 0);
});

test('useItem spends charges on charged equipment', () => {
    const inv = addItem([], {
        name: 'Wand', kind: 'equipment', slot: 'weapon', charges: 2, maxCharges: 2,
    }).inventory;
    const first = useItem(inv, inv[0].id);
    assert.equal(first.effect, 'charge');
    assert.equal(first.record.charges, 1);

    const second = useItem(first.inventory, inv[0].id);
    assert.equal(second.record.charges, 0);
    const third = useItem(second.inventory, inv[0].id);
    assert.equal(third.ok, false);
    assert.equal(third.error, 'no-charges');
});

test('durability wear breaks and unequips equipment at 0', () => {
    let inv = addItem([], {
        name: 'Shield', kind: 'equipment', slot: 'offhand', durability: 1, maxDurability: 1,
    }).inventory;
    inv = equipItem(inv, inv[0].id).inventory;
    const worn = damageItem(inv, inv[0].id, 1);
    assert.equal(worn.ok, true);
    assert.equal(worn.record.durability, 0);
    assert.equal(worn.record.equipped, false);
    assert.equal(getEquipped(worn.inventory).length, 0);

    const noDur = damageItem(addItem([], { name: 'Stone', kind: 'item' }).inventory, 'missing');
    assert.equal(noDur.ok, false);
});

test('skills cannot be used or split', () => {
    const inv = addItem([], { name: 'Fireball', kind: 'skill' }).inventory;
    const use = useItem(inv, inv[0].id);
    assert.equal(use.ok, false);
    assert.equal(use.error, 'skill-not-usable');
    const split = splitStack(inv, inv[0].id, 1);
    assert.equal(split.ok, false);
    assert.equal(split.error, 'cannot-split-skill');
    assert.equal(getSkills(inv).length, 1);
});

test('aggregateMods / computeEffectiveStats apply equipped gear and passive skills', () => {
    let inv = [];
    inv = addItem(inv, {
        name: 'Greatsword', kind: 'equipment', slot: 'weapon',
        mods: { attributes: { str: 3, dex: -1 }, resources: { hp: 20 } },
    }).inventory;
    inv = addItem(inv, {
        name: 'Heavy Boots', kind: 'equipment', slot: 'armor',
        mods: { attributes: { dex: 5 }, resources: { sp: 10 } },
    }).inventory;
    inv = addItem(inv, {
        name: 'Passive: Toughness', kind: 'skill',
        mods: { attributes: { con: 2 }, resources: { hp: 15 } },
    }).inventory;

    // Only the sword is equipped; boots mods must not apply yet.
    inv = equipItem(inv, inv.find((r) => r.name === 'Greatsword').id).inventory;
    let mods = aggregateMods(inv);
    assert.equal(mods.attributes.str, 3);
    assert.equal(mods.attributes.dex, -1);
    assert.equal(mods.attributes.con, 2);
    assert.equal(mods.resources.hp, 35);

    const eff = computeEffectiveStats(
        { str: 10, dex: 10, con: 10, int: 10, spi: 10 },
        { hp: { cur: 100, max: 100 }, mp: { cur: 50, max: 50 }, sp: { cur: 50, max: 50 } },
        inv,
    );
    assert.equal(eff.attributes.str, 13);
    assert.equal(eff.attributes.dex, 9);
    assert.equal(eff.attributes.con, 12);
    assert.equal(eff.resources.hp.max, 135);
    assert.equal(eff.resources.hp.cur, 100);
    assert.equal(eff.resources.sp.max, 50);

    // Equipping boots (same slot as nothing) adds their mods.
    inv = equipItem(inv, inv.find((r) => r.name === 'Heavy Boots').id).inventory;
    mods = aggregateMods(inv);
    assert.equal(mods.attributes.dex, 4);
    assert.equal(mods.resources.sp, 10);

    const noSkills = aggregateMods(inv, { includeSkills: false });
    assert.equal(noSkills.attributes.con, 0);
});

test('computeEffectiveStats clamps current resources to the effective max', () => {
    const inv = addItem([], {
        name: 'Cursed Ring', kind: 'equipment', slot: 'trinket',
        mods: { resources: { hp: -30 } },
    }).inventory;
    const equipped = equipItem(inv, inv[0].id).inventory;
    const eff = computeEffectiveStats(
        {},
        { hp: { cur: 100, max: 100 }, mp: { cur: 50, max: 50 }, sp: { cur: 50, max: 50 } },
        equipped,
    );
    assert.equal(eff.resources.hp.max, 70);
    assert.equal(eff.resources.hp.cur, 70);
});

test('normalizeInventory deduplicates ids', () => {
    const list = normalizeInventory([
        { id: 'same', name: 'A', kind: 'item' },
        { id: 'same', name: 'B', kind: 'item' },
    ]);
    assert.equal(list.length, 2);
    assert.notEqual(list[0].id, list[1].id);
});
