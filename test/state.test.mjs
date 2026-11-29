import test from 'node:test';
import assert from 'node:assert/strict';

import {
    RPG_META_KEY,
    createRpgStateStore,
    effectiveStats,
    emptyRpgState,
    normalizeRpgState,
} from '../src/state.js';
import { addItem, equipItem } from '../src/items.js';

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

test('emptyRpgState has default attributes/resources and no inventory', () => {
    const state = emptyRpgState();
    assert.equal(state.attributes.str, 5);
    assert.equal(state.resources.hp.cur, 100);
    assert.equal(state.resources.hp.max, 100);
    assert.deepEqual(state.inventory, []);
    assert.equal(state.progression.level, 1);
});

test('normalizeRpgState coerces and clamps malformed input', () => {
    const state = normalizeRpgState({
        attributes: { str: -5, dex: '12', bogus: 9 },
        resources: { hp: { cur: 999, max: 50 }, mp: { cur: -3, max: 0 } },
        inventory: [{ name: 'X', kind: 'item', qty: -1 }],
    });
    assert.equal(state.attributes.str, 0);
    assert.equal(state.attributes.dex, 12);
    assert.equal(state.resources.hp.cur, 50);
    assert.equal(state.resources.hp.max, 50);
    assert.equal(state.resources.mp.cur, 0);
    assert.equal(state.resources.mp.max, 1);
    assert.equal(state.inventory.length, 1);
    assert.equal(state.inventory[0].qty, 1);
});

test('fallback state (no assistant message) mutates and persists across reload', () => {
    const adapter = makeAdapter();
    const store = createRpgStateStore({ adapter });

    store.mutate((s) => { s.attributes.str = 8; return s; });
    assert.equal(store.getState().attributes.str, 8);
    assert.ok(adapter.meta[RPG_META_KEY]);

    const reloaded = createRpgStateStore({ adapter });
    assert.equal(reloaded.getState().attributes.str, 8);
});

test('new message inherits prior state and reload reads the same snapshot', () => {
    const adapter = makeAdapter();
    const store = createRpgStateStore({ adapter });
    store.mutate((s) => { s.attributes.str = 8; return s; });

    adapter.chat.push(assistantMsg('first'));
    assert.equal(store.getState().attributes.str, 8); // inherits fallback

    store.mutate((s) => { s.attributes.str = 9; return s; });
    assert.equal(store.getState().attributes.str, 9);

    const reloaded = createRpgStateStore({ adapter });
    assert.equal(reloaded.getState().attributes.str, 9);
});

test('swiping a message rolls back to pre-message baseline and preserves sibling swipes', () => {
    const adapter = makeAdapter();
    const store = createRpgStateStore({ adapter });
    store.mutate((s) => { s.attributes.str = 8; return s; });

    const msg = assistantMsg('a');
    adapter.chat.push(msg);
    assert.equal(store.getState().attributes.str, 8);
    store.mutate((s) => { s.attributes.str = 9; return s; });

    // Generate a brand-new swipe: must NOT inherit the previous swipe's state.
    msg.swipes.push('b');
    msg.swipe_id = 1;
    store.onMessageSwiped(0);
    assert.equal(store.getState().attributes.str, 8);

    // Mutate swipe 1 independently.
    store.mutate((s) => { s.attributes.str = 11; return s; });
    assert.equal(store.getState().attributes.str, 11);

    // Back to swipe 0: its own snapshot is restored.
    msg.swipe_id = 0;
    store.onMessageSwiped(0);
    assert.equal(store.getState().attributes.str, 9);

    msg.swipe_id = 1;
    store.onMessageSwiped(0);
    assert.equal(store.getState().attributes.str, 11);
});

test('multi-message chain uses the latest earlier snapshot as its baseline', () => {
    const adapter = makeAdapter();
    const store = createRpgStateStore({ adapter });
    store.mutate((s) => { s.attributes.str = 5; return s; });

    adapter.chat.push(assistantMsg('m1'));
    assert.equal(store.getState().attributes.str, 5);
    store.mutate((s) => { s.attributes.str = 6; return s; });

    adapter.chat.push(assistantMsg('m2'));
    assert.equal(store.getState().attributes.str, 6); // inherited from m1
    store.mutate((s) => { s.attributes.str = 7; return s; });

    const reloaded = createRpgStateStore({ adapter });
    assert.equal(reloaded.getState().attributes.str, 7);
});

test('separate chats never share state', () => {
    const a = makeAdapter({ chatKey: 'chat-A' });
    const b = makeAdapter({ chatKey: 'chat-B' });
    const sa = createRpgStateStore({ adapter: a });
    const sb = createRpgStateStore({ adapter: b });

    sa.mutate((s) => { s.attributes.str = 20; return s; });
    assert.equal(sa.getState().attributes.str, 20);
    assert.equal(sb.getState().attributes.str, 5); // untouched default
    assert.notEqual(a.meta[RPG_META_KEY], b.meta[RPG_META_KEY]);
});

test('chatKey mismatch resets state instead of bleeding across chats', () => {
    const adapter = makeAdapter({ chatKey: 'chat-1' });
    const store = createRpgStateStore({ adapter });
    adapter.chat.push(assistantMsg('m1'));
    store.mutate((s) => { s.attributes.str = 30; return s; });
    assert.equal(store.getState().attributes.str, 30);

    adapter.setChatKey('chat-2');
    store.onChatChanged();
    assert.equal(store.getState().attributes.str, 5);
});

test('deleting a swipe shifts higher swipe indices and rolls back safely', () => {
    const adapter = makeAdapter();
    const store = createRpgStateStore({ adapter });
    store.mutate((s) => { s.attributes.str = 5; return s; });

    const msg = assistantMsg('a');
    msg.swipes = ['a', 'b', 'c'];
    adapter.chat.push(msg);

    assert.equal(store.getState().attributes.str, 5);
    store.mutate((s) => { s.attributes.str = 6; return s; });

    msg.swipe_id = 1;
    store.onMessageSwiped(0);
    store.mutate((s) => { s.attributes.str = 7; return s; });

    msg.swipe_id = 2;
    store.onMessageSwiped(0);
    store.mutate((s) => { s.attributes.str = 8; return s; });

    // Delete swipe index 1; former swipe 2 becomes index 1.
    msg.swipes.splice(1, 1);
    msg.swipe_id = 1;
    store.onSwipeDeleted(0, 1);
    assert.equal(store.getState().attributes.str, 8);
});

test('deleting the active message prunes its snapshot and falls back to the previous turn', () => {
    const adapter = makeAdapter();
    const store = createRpgStateStore({ adapter });
    store.mutate((s) => { s.attributes.str = 5; return s; });

    adapter.chat.push(assistantMsg('m1'));
    store.mutate((s) => { s.attributes.str = 6; return s; });

    adapter.chat.push(assistantMsg('m2'));
    assert.equal(store.getState().attributes.str, 6);
    store.mutate((s) => { s.attributes.str = 7; return s; });

    adapter.chat.splice(1, 1); // remove m2
    store.onMessageDeleted(1);
    assert.equal(store.getState().attributes.str, 6);
});

test('reset clears the active chat state', () => {
    const adapter = makeAdapter();
    const store = createRpgStateStore({ adapter });
    store.mutate((s) => { s.attributes.str = 42; return s; });
    store.reset();
    assert.equal(store.getState().attributes.str, 5);
});

test('effectiveStats reflects equipped inventory records', () => {
    const adapter = makeAdapter();
    const store = createRpgStateStore({ adapter });
    store.mutate((s) => {
        let inv = addItem(s.inventory, {
            name: 'Ring', kind: 'equipment', slot: 'trinket',
            mods: { attributes: { int: 4 }, resources: { mp: 20 } },
        }).inventory;
        inv = equipItem(inv, inv[0].id).inventory;
        s.inventory = inv;
        return s;
    });

    const eff = store.effectiveStats();
    assert.equal(eff.attributes.int, 9); // base 5 + 4
    assert.equal(eff.resources.mp.max, 70); // base 50 + 20
    assert.equal(effectiveStats(store.getState()).attributes.int, 9);
});
