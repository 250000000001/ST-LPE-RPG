import test from 'node:test';
import assert from 'node:assert/strict';
import { createHost } from '../../ST-LapisPhilosophorumEngine/src/v2/index.js';
import { emptyRpgState } from '../src/state.js';
import { createRpgV2Bridge, RPG_PACKAGE_MANIFEST } from '../src/v2Adapter.js';

const id = { chatId: 'campaign', messageId: 'turn', swipeId: 'left', characterId: 'hero' };
const sibling = { ...id, swipeId: 'right' };
const owner = RPG_PACKAGE_MANIFEST.id;

function setup(options = {}) {
    const events = [];
    const host = createHost({ persist: event => events.push(event) });
    const bridge = createRpgV2Bridge({ v2Api: host.api, autoGrant: true, resolveIdentity: () => id, ...options });
    host.api.open(id);
    host.api.open(sibling, id);
    return { ...host, bridge, events };
}

test('RPG registers the exact package and atomically journals normalized state and seeded dice', () => {
    const { api, bridge, events } = setup();
    assert.deepEqual(api.lockfile().packages.map(pkg => pkg.id), [owner]);
    const state = emptyRpgState();
    state.resources.hp = { cur: 64, max: 80 };
    const ruleId = 'rpg.attack';
    const expected = api.createDice({ chatId: id.chatId, branchRevision: 0, ruleId, sequence: 2, swipeId: id.swipeId });
    expected.reroll(expected.roll(20, 'attack'));
    const result = bridge.commitRpgState(id, state, { key: 'fight', ruleId, sequence: 2,
        rolls: [{ sides: 20, stream: 'attack', reroll: true }] });
    assert.equal(result.ok, true);
    assert.deepEqual(result.rolls, expected.receipts());
    assert.deepEqual(api.read(id, 'swipe', '/rpg/receipts'), expected.receipts());
    assert.equal(api.read(id, 'swipe', '/rpg/hpRatio'), 0.8);
    assert.equal(events.filter(event => event.type === 'commit').length, 1);
    assert.equal(bridge.syncFromV2(id).state.resources.hp.cur, 64);
    assert.equal(bridge.syncFromV2(sibling).state.resources.hp.cur, 100);
    assert.equal(api.rollback(id, { expectedRevision: 1, toRevision: 0, key: 'undo' }).ok, true);
    assert.equal(bridge.syncFromV2(id).state.resources.hp.cur, 100);
    assert.deepEqual(api.read(id, 'swipe', '/rpg/receipts'), []);
    bridge.dispose();
});

test('quest and character patches carry bucket stamps and enforce persistence consent', () => {
    const { api, bridge } = setup();
    const stamps = [];
    const wrapped = createRpgV2Bridge({ v2Api: { ...api, propose: proposal => {
        stamps.push([proposal.scope, proposal.expectedScopeRevision]);
        return api.propose(proposal);
    } } });
    assert.equal(wrapped.commitQuestPatch(id, { travel: 'started' }, { key: 'quest' }).ok, true);
    assert.equal(wrapped.commitQuestPatch(sibling, { travel: 'done' }, { key: 'complete' }).ok, true);
    assert.deepEqual(stamps.slice(0, 2), [['chat', 0], ['chat', 1]]);
    assert.equal(api.read(id, 'resolved', '/rpg/quests/travel'), 'done');
    assert.equal(wrapped.commitProfilePatch(id, { title: 'Scout' }, { key: 'profile' }).code, 'PERSISTENCE_DENIED');
    api.grant(owner, 'persist.character');
    assert.equal(wrapped.commitProfilePatch(id, { title: 'Scout' }, { key: 'profile' }).ok, true);
    const other = api.open({ ...id, chatId: 'other-campaign' });
    assert.equal(api.read(other, 'character', '/rpg/profile/title'), 'Scout');
    assert.deepEqual(stamps.slice(2), [['character', 0], ['character', 0]]);
    wrapped.dispose();
    bridge.dispose();
});

test('RPG lifecycle defers follow-up proposals and detaches queued observers on dispose', async () => {
    const received = [];
    let followUp;
    const { api, bridge, lifecycle } = setup({ onSync(projection, identity) {
        received.push(identity);
        if (projection?.hp === 50 && !followUp) {
            followUp = bridge.commitQuestPatch(identity, { consequence: true }, { key: 'follow-up' });
        }
    } });
    const next = emptyRpgState();
    next.resources.hp.cur = 50;
    assert.equal(bridge.commitRpgState(id, next, { key: 'damage' }).ok, true);
    assert.equal(received.length, 0);
    await Promise.resolve();
    assert.equal(followUp.ok, true);
    assert.equal(api.read(id, 'chat', '/rpg/quests/consequence'), true);
    lifecycle('MESSAGE_SWIPED', { identity: sibling, revision: api.revision(sibling) });
    await Promise.resolve();
    assert.deepEqual(received.at(-1), sibling);
    lifecycle('CHAT_LOADED', { identity: id, revision: api.revision(id) });
    const count = received.length;
    bridge.dispose();
    await Promise.resolve();
    assert.equal(received.length, count);
});

test('RPG generation observations use the registered package paths and standalone setup is inert', () => {
    const { api, bridge } = setup();
    const { generation } = api;
    assert.equal(generation.listAdapters().filter(name => name === 'rpg').length, 1);
    generation.registerAuthority({ scope: 'swipe', prefix: '/rpg', producerId: 'rpg' });
    const story = generation.beginGeneration({ identity: id, generationId: 'rpg-story' });
    const { textHash } = generation.processOutput({ generationId: story.generationId, text: 'A hard-won victory.' });
    assert.equal(generation.stageProposal({ ...story, textHash, producerId: 'rpg', idempotencyKey: 'rpg-rule',
        observation: { state: emptyRpgState(), hp: 18, maxHp: 24, outOfScope: 'ignored' } }).ok, true);
    assert.equal(generation.acceptGeneration(story.generationId, { textHash }).ok, true);
    assert.equal(bridge.syncFromV2(id).state.resources.hp.cur, 18);
    assert.equal(api.read(id, 'swipe', '/rpg/hpRatio'), 0.75);
    assert.equal(createRpgV2Bridge({ v2Api: null, store: { getState: () => assert.fail('standalone store accessed') } }), null);
    bridge.dispose();
});
