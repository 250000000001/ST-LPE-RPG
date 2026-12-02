import { emptyRpgState, normalizeRpgState } from './state.js';

const owner = 'st-lpe-rpg';
export const RPG_PACKAGE_MANIFEST = {
    id: owner, version: '1.0.0', digest: 'sha256:' + '0'.repeat(64), engine: '^2.0.0-beta.1',
    provides: ['sim.rpg'], requires: {}, conflicts: [], capabilities: ['state.write', 'persist.character'],
    scopes: ['swipe', 'chat', 'character'],
    schemas: [{
        version: 1,
        paths: {
            '/rpg': { scope: 'swipe', type: 'object' },
            '/rpg/hp': { scope: 'swipe', type: 'integer', min: 0, default: 100 },
            '/rpg/maxHp': { scope: 'swipe', type: 'integer', min: 1, default: 100 },
            '/rpg/hpRatio': { scope: 'swipe', type: 'number' },
            '/rpg/receipts': { scope: 'swipe', type: 'array', default: [] },
            '/rpg/receipts/*': { scope: 'swipe', type: 'json' },
            '/rpg/state': { scope: 'swipe', type: 'json', default: emptyRpgState() },
            '/rpg/quests': { scope: 'chat', type: 'record', default: {} },
            '/rpg/profile': { scope: 'character', type: 'object', default: {} },
        },
        formulas: [{ path: '/rpg/hpRatio', op: 'ratio', deps: ['/rpg/hp', '/rpg/maxHp'], precision: 3 }],
    }],
    overlays: [], uiMounts: [],
};

const set = (path, value) => ({ scope: 'swipe', op: 'set', path: '/rpg/' + path, value });

function stateCommands(state) {
    const { cur, max } = state.resources.hp;
    return [set('hp', cur), set('maxHp', max), set('state', state)];
}

export function adaptRpgObservation(observation) {
    if (!observation || typeof observation !== 'object' || Array.isArray(observation)) {
        throw new TypeError('Expected an RPG observation');
    }
    if (observation.state !== undefined) {
        if (!observation.state || typeof observation.state !== 'object' || Array.isArray(observation.state)) {
            throw new TypeError('Expected an RPG state object');
        }
        const state = normalizeRpgState(observation.state);
        if (observation.hp !== undefined) state.resources.hp.cur = observation.hp;
        if (observation.maxHp !== undefined) state.resources.hp.max = observation.maxHp;
        return stateCommands(normalizeRpgState(state));
    }
    return ['hp', 'maxHp'].filter(field => Object.hasOwn(observation, field))
        .map(field => set(field, observation[field]));
}

export function createRpgV2Bridge({ v2Api, store, resolveIdentity, autoGrant = false, onSync } = {}) {
    if (v2Api?.version !== 2) return null;
    v2Api.registerPackage(RPG_PACKAGE_MANIFEST);
    if (autoGrant) v2Api.grant(owner, 'state.write');
    const generation = v2Api.generation;
    if (generation?.registerAdapter && !generation.listAdapters?.().includes('rpg')) {
        generation.registerAdapter('rpg', adaptRpgObservation, { owner });
    }

    const unsubscribers = [];
    let activeIdentity;
    let pending = false;
    let disposed = false;

    function syncFromV2(identity = activeIdentity ?? resolveIdentity?.()) {
        if (disposed || !identity) return null;
        let projection;
        try { projection = v2Api.read(identity, 'resolved', '/rpg'); }
        catch (error) {
            if (['UNKNOWN_BRANCH', 'TOMBSTONED'].includes(error.code)) return null;
            throw error;
        }
        if (!projection) return null;
        const state = normalizeRpgState({ ...projection.state, resources: {
            ...projection.state?.resources, hp: { cur: projection.hp, max: projection.maxHp },
        } });
        return { ...projection, state };
    }

    function commitRpgState(identity, nextState, { key, ruleId = owner + '.check', rolls = [], sequence } = {}) {
        if (disposed) return { ok: false, code: 'DISPOSED' };
        const expectedRevision = v2Api.revision(identity);
        const state = normalizeRpgState(nextState ?? store?.getState?.() ?? emptyRpgState());
        if (!Array.isArray(rolls) || rolls.length > 64) throw new RangeError('Invalid RPG roll list');
        const commands = stateCommands(state);
        let receipts = [];
        if (rolls.length) {
            const branchRevision = v2Api.simulationRevision(identity);
            const dice = v2Api.createDice({ chatId: identity.chatId, branchRevision, ruleId,
                sequence: sequence ?? branchRevision, swipeId: identity.swipeId });
            for (const { sides, stream, reroll = false } of rolls) {
                const first = dice.roll(sides, stream);
                if (reroll) dice.reroll(first);
            }
            receipts = dice.receipts();
            const previous = v2Api.read(identity, 'swipe', '/rpg/receipts');
            commands.push(set('receipts', [...previous, ...receipts].slice(-128)));
        }
        const result = v2Api.propose({ identity, owner, key, expectedRevision, scope: 'swipe', commands });
        return result.ok ? { ...result, rolls: receipts } : result;
    }

    function patchScope(identity, scope, field, patch, key) {
        if (disposed) return { ok: false, code: 'DISPOSED' };
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('Expected a record patch');
        if (scope === 'character' && !identity.characterId) return { ok: false, code: 'PERSISTENCE_DENIED' };
        const expectedRevision = v2Api.revision(identity);
        const expectedScopeRevision = v2Api.scopeRevision(identity, scope);
        const path = '/rpg/' + field;
        const value = { ...v2Api.read(identity, scope, path), ...patch };
        return v2Api.propose({ identity, owner, key, scope, expectedRevision, expectedScopeRevision,
            commands: { op: 'set', path, value } });
    }

    function scheduleSync(event) {
        const kind = event.type;
        if (['CHAT_LOADED', 'MESSAGE_SWIPED', 'MESSAGE_RECEIVED'].includes(kind)) activeIdentity = event.identity;
        if (kind === 'MESSAGE_DELETED' && activeIdentity && event.identity &&
            ['chatId', 'messageId', 'swipeId'].every(field => activeIdentity[field] === event.identity[field])) {
            activeIdentity = undefined;
        }
        if (pending || disposed) return;
        pending = true;
        queueMicrotask(() => {
            pending = false;
            if (disposed) return;
            try {
                const identity = activeIdentity ?? resolveIdentity?.();
                const projection = syncFromV2(identity);
                onSync?.(projection, identity);
            } catch (error) { console.warn('[LPE-RPG] v2 synchronization failed:', error.message); }
        });
    }

    for (const type of ['CHAT_LOADED', 'MESSAGE_SWIPED', 'MESSAGE_RECEIVED', 'MESSAGE_DELETED', 'TRANSACTION_COMMITTED']) {
        unsubscribers.push(v2Api.on(type, scheduleSync));
    }

    return Object.freeze({
        syncFromV2, commitRpgState,
        commitQuestPatch: (identity, patch, { key } = {}) => patchScope(identity, 'chat', 'quests', patch, key),
        commitProfilePatch: (identity, patch, { key } = {}) => patchScope(identity, 'character', 'profile', patch, key),
        dispose() {
            disposed = true;
            for (const off of unsubscribers.splice(0)) off();
        },
    });
}
