/**
 * ST-LPE-RPG — typed RPG state, normalization, and chat/swipe-isolated storage.
 *
 * Storage model (written into `chat_metadata.lpe_rpg_state`, which SillyTavern
 * persists per chat):
 *
 *   {
 *     version: 1,
 *     chatKey: "...",                     // guards against stale/foreign metadata
 *     fallback: <state>,                  // state before any assistant message
 *     byUid: { [msgUid]: { [swipe]: <state> } },
 *     active: { uid, swipe, index } | null,
 *   }
 *
 * Each assistant message carries `extra.lpe_rpg_uid`; every swipe gets its own
 * snapshot. A brand-new swipe is seeded from the *latest earlier* message
 * snapshot (or `fallback`), never from a sibling swipe — so state cannot bleed
 * across swipes. On chat change the chatKey guard drops foreign snapshots.
 *
 * Pure module over an injected adapter; runs under Node tests without ST.
 */

import {
    emptyProgression,
    normalizeProgression,
} from './progression.js';
import {
    ATTR_KEYS,
    RESOURCE_KEYS,
    computeEffectiveStats,
    makeId,
    normalizeAttributeKeys,
    normalizeInventory,
    normalizeResourceKeys,
    resourceCurrent,
    resourceMaximum,
} from './items.js';
import {
    addOrUpdateCondition,
    evaluateCondition as evaluateConditionImpl,
    evaluateRules as evaluateRulesImpl,
    normalizeConditions,
    removeCondition as removeConditionImpl,
    tickConditions as tickConditionsImpl,
} from './conditions.js';

export const RPG_META_KEY = 'lpe_rpg_state';
export const RPG_STATE_VERSION = 1;
export const MESSAGE_UID_KEY = 'lpe_rpg_uid';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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

function num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function normalizeAttributes(raw) {
    const source = normalizeAttributeKeys(raw);
    const out = {};
    for (const key of ATTR_KEYS) out[key] = Math.max(0, toInt(source[key], 0));
    return out;
}

function normalizeFlags(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    for (const [key, value] of Object.entries(source)) {
        if (!key || FORBIDDEN_KEYS.has(key)) continue;
        const type = typeof value;
        if (type === 'string' || type === 'number' || type === 'boolean') out[key] = value;
    }
    return out;
}

function normalizeResources(raw) {
    const source = normalizeResourceKeys(raw);
    const out = {};
    for (const key of RESOURCE_KEYS) {
        const entry = source[key];
        const baseMax = toInt(resourceMaximum(entry) ?? entry, 0);
        const max = Math.max(1, baseMax);
        const cur = Math.min(max, Math.max(0, toInt(resourceCurrent(entry), max)));
        out[key] = { cur, max };
    }
    return out;
}

export function emptyRpgState() {
    return {
        version: RPG_STATE_VERSION,
        progression: emptyProgression(),
        attributes: Object.fromEntries(ATTR_KEYS.map((k) => [k, 5])),
        resources: {
            hp: { cur: 100, max: 100 },
            mp: { cur: 50, max: 50 },
            sp: { cur: 50, max: 50 },
        },
        inventory: [],
        conditions: [],
        flags: {},
    };
}

export function normalizeRpgState(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
        version: RPG_STATE_VERSION,
        progression: normalizeProgression(source.progression ?? source),
        attributes: normalizeAttributes(source.attributes),
        resources: normalizeResources(source.resources),
        inventory: normalizeInventory(source.inventory),
        conditions: normalizeConditions(source.conditions),
        flags: normalizeFlags(source.flags),
    };
}

/**
 * Effective stats = base attributes/resources + equipped gear, passive skills,
 * and active condition modifiers.
 */
export function effectiveStats(state) {
    const normalized = normalizeRpgState(state);
    return computeEffectiveStats(
        normalized.attributes,
        normalized.resources,
        normalized.inventory,
        { conditions: normalized.conditions },
    );
}

function isValidRoot(root) {
    return Boolean(
        root
        && typeof root === 'object'
        && root.version === RPG_STATE_VERSION
        && root.byUid && typeof root.byUid === 'object'
        && root.fallback
    );
}

/**
 * @param {object} options
 * @param {object} options.adapter
 * @param {() => object} options.adapter.getMeta     chat_metadata (live object)
 * @param {() => void}   [options.adapter.saveMeta]
 * @param {() => array}  options.adapter.getChat     chat message array
 * @param {() => void}   [options.adapter.saveChat]
 * @param {() => string} [options.adapter.getChatKey] stable chat identity
 * @param {() => string} [options.adapter.getChatId] fallback chat identity
 */
export function createRpgStateStore({ adapter } = {}) {
    if (!adapter || typeof adapter.getMeta !== 'function' || typeof adapter.getChat !== 'function') {
        throw new TypeError('createRpgStateStore requires an adapter with getMeta() and getChat()');
    }

    let metaDirty = false;
    let chatDirty = false;
    let uidSeq = 0;

    const chatKey = () => String(
        (typeof adapter.getChatKey === 'function' ? adapter.getChatKey() : undefined)
        ?? (typeof adapter.getChatId === 'function' ? adapter.getChatId() : undefined)
        ?? 'default',
    );

    function persist() {
        if (metaDirty) {
            metaDirty = false;
            try { adapter.saveMeta?.(); } catch { /* ignore */ }
        }
        if (chatDirty) {
            chatDirty = false;
            try { adapter.saveChat?.(); } catch { /* ignore */ }
        }
    }

    function freshRoot() {
        return {
            version: RPG_STATE_VERSION,
            chatKey: chatKey(),
            fallback: emptyRpgState(),
            byUid: {},
            active: null,
        };
    }

    function root() {
        const meta = adapter.getMeta() || {};
        let current = meta[RPG_META_KEY];
        if (!isValidRoot(current) || current.chatKey !== chatKey()) {
            current = freshRoot();
            meta[RPG_META_KEY] = current;
            metaDirty = true;
        }
        if (!current.fallback) current.fallback = emptyRpgState();
        return current;
    }

    function messages() {
        const chat = adapter.getChat();
        return Array.isArray(chat) ? chat : [];
    }

    function isAssistant(msg) {
        return Boolean(msg) && !msg.is_user && !msg.is_system;
    }

    function swipeOf(msg) {
        return Number.isInteger(msg?.swipe_id) ? msg.swipe_id : 0;
    }

    function ensureUid(msg) {
        if (!msg) return null;
        if (!msg.extra || typeof msg.extra !== 'object' || Array.isArray(msg.extra)) msg.extra = {};
        if (FORBIDDEN_KEYS.has(MESSAGE_UID_KEY)) return null;
        if (typeof msg.extra[MESSAGE_UID_KEY] !== 'string' || !msg.extra[MESSAGE_UID_KEY]) {
            uidSeq += 1;
            msg.extra[MESSAGE_UID_KEY] = makeId('msg');
            chatDirty = true;
        }
        return msg.extra[MESSAGE_UID_KEY];
    }

    function readSnapshot(store, uid, swipe) {
        const perMessage = store.byUid[uid];
        if (!perMessage || typeof perMessage !== 'object') return null;
        const snap = perMessage[swipe] ?? perMessage[String(swipe)];
        return snap || null;
    }

    function writeSnapshot(store, uid, swipe, state) {
        if (!store.byUid[uid]) store.byUid[uid] = {};
        store.byUid[uid][swipe] = normalizeRpgState(state);
        metaDirty = true;
        return store.byUid[uid][swipe];
    }

    /**
     * State immediately before message at `index`: the newest snapshot from an
     * earlier assistant message. Never reads a sibling swipe of `index` itself.
     */
    function baselineEarlier(store, chat, index) {
        for (let i = index - 1; i >= 0; i--) {
            const msg = chat[i];
            if (!isAssistant(msg)) continue;
            const uid = ensureUid(msg);
            if (!uid) continue;
            const snap = readSnapshot(store, uid, swipeOf(msg));
            if (snap) return normalizeRpgState(snap);
        }
        return normalizeRpgState(store.fallback);
    }

    function lastAssistantIndex(chat) {
        for (let i = chat.length - 1; i >= 0; i--) {
            if (isAssistant(chat[i])) return i;
        }
        return -1;
    }

    function ensureSnapshot(store, chat, index) {
        const msg = chat[index];
        if (!isAssistant(msg)) return null;
        const uid = ensureUid(msg);
        const swipe = swipeOf(msg);
        let snap = readSnapshot(store, uid, swipe);
        if (!snap) snap = writeSnapshot(store, uid, swipe, baselineEarlier(store, chat, index));
        return { uid, swipe, snap };
    }

    function reconcile(store) {
        const chat = messages();
        const index = lastAssistantIndex(chat);
        if (index < 0) {
            store.active = null;
            if (!store.fallback) store.fallback = emptyRpgState();
            return store;
        }
        const found = ensureSnapshot(store, chat, index);
        if (found) store.active = { uid: found.uid, swipe: found.swipe, index };
        return store;
    }

    function currentState(store) {
        if (store.active) {
            const snap = readSnapshot(store, store.active.uid, store.active.swipe);
            if (snap) return normalizeRpgState(snap);
        }
        return normalizeRpgState(store.fallback);
    }

    function getState() {
        const store = root();
        reconcile(store);
        const state = currentState(store);
        persist();
        return deepClone(state);
    }

    /** Apply a mutator to the active snapshot (or fallback when no messages). */
    function mutate(mutator) {
        if (typeof mutator !== 'function') throw new TypeError('mutate(fn) requires a function');
        const store = root();
        reconcile(store);
        const before = currentState(store);
        const draft = deepClone(before);
        const result = mutator(draft);
        const next = normalizeRpgState(result === undefined ? draft : result);
        if (store.active) {
            writeSnapshot(store, store.active.uid, store.active.swipe, next);
        } else {
            store.fallback = next;
            metaDirty = true;
        }
        persist();
        return deepClone(next);
    }

    function setState(next) {
        return mutate(() => next);
    }

    function reset() {
        const meta = adapter.getMeta() || {};
        meta[RPG_META_KEY] = freshRoot();
        metaDirty = true;
        persist();
        return getState();
    }

    /** Remove snapshots whose message no longer exists in the chat. */
    function pruneOrphans(store) {
        const valid = new Set();
        for (const msg of messages()) {
            if (!isAssistant(msg)) continue;
            const uid = ensureUid(msg);
            if (uid) valid.add(uid);
        }
        let changed = false;
        for (const uid of Object.keys(store.byUid)) {
            if (!valid.has(uid)) {
                delete store.byUid[uid];
                changed = true;
            }
        }
        if (changed) metaDirty = true;
    }

    function onChatChanged() {
        const store = root();
        store.active = null;
        pruneOrphans(store);
        reconcile(store);
        persist();
    }

    function onMessageSwiped(index) {
        const store = root();
        const chat = messages();
        if (Number.isInteger(index) && index >= 0 && index < chat.length) {
            ensureSnapshot(store, chat, index);
        }
        reconcile(store);
        persist();
    }

    function onSwipeDeleted(index, swipeId) {
        const store = root();
        const chat = messages();
        const msg = chat[index];
        const uid = msg ? ensureUid(msg) : null;
        if (uid && store.byUid[uid]) {
            const perMessage = store.byUid[uid];
            const removed = Number(swipeId);
            const shifted = {};
            for (const key of Object.keys(perMessage)) {
                const n = Number(key);
                if (!Number.isFinite(n)) continue;
                if (n < removed) shifted[n] = perMessage[key];
                else if (n > removed) shifted[n - 1] = perMessage[key];
            }
            store.byUid[uid] = shifted;
            metaDirty = true;
        }
        reconcile(store);
        persist();
    }

    function onMessageDeleted(_index) {
        const store = root();
        pruneOrphans(store);
        reconcile(store);
        persist();
    }

    /* ---- Phase 2: conditions & rule evaluation (store-scoped) ---- */

    function getConditions() {
        return getState().conditions;
    }

    function addCondition(input, opts = {}) {
        let info = null;
        mutate((s) => {
            info = addOrUpdateCondition(s.conditions, input, opts);
            s.conditions = info.conditions;
            return s;
        });
        return {
            action: info?.action || 'added',
            condition: info?.condition || null,
            conditions: getState().conditions,
        };
    }

    function removeCondition(ref) {
        let removed = null;
        mutate((s) => {
            const result = removeConditionImpl(s.conditions, ref);
            removed = result.removed;
            s.conditions = result.conditions;
            return s;
        });
        return { removed, conditions: getState().conditions };
    }

    function tickConditions(amount = 1, opts = {}) {
        let expired = [];
        mutate((s) => {
            const result = tickConditionsImpl(s.conditions, amount, opts);
            expired = result.expired;
            s.conditions = result.conditions;
            return s;
        });
        return { expired, conditions: getState().conditions };
    }

    function setFlags(patch) {
        mutate((s) => {
            if (patch && typeof patch === 'object') s.flags = { ...s.flags, ...patch };
            return s;
        });
        return getState().flags;
    }

    function clearFlag(key) {
        mutate((s) => { delete s.flags[key]; return s; });
        return getState().flags;
    }

    function evaluateCondition(rule) {
        const state = getState();
        return evaluateConditionImpl(rule, { state, conditions: state.conditions, flags: state.flags });
    }

    function evaluateRules(rules) {
        const state = getState();
        return evaluateRulesImpl(rules, { state, conditions: state.conditions, flags: state.flags });
    }

    return {
        getState,
        setState,
        mutate,
        reset,
        onChatChanged,
        onMessageSwiped,
        onSwipeDeleted,
        onMessageDeleted,
        effectiveStats: () => effectiveStats(getState()),
        getChatKey: chatKey,
        getConditions,
        addCondition,
        removeCondition,
        tickConditions,
        setFlags,
        clearFlag,
        evaluateCondition,
        evaluateRules,
        _debug: () => deepClone(root()),
    };
}

/** Convenience re-exports for consumers/tests. */
export { computeEffectiveStats };
