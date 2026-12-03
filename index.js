/**
 * ST-LPE-RPG — standalone SillyTavern sub-extension (Phases 1–2).
 *
 * Scope:
 *  - chat/swipe-isolated RPG state in chat_metadata.lpe_rpg_state
 *  - progression (tier/level/XP/stage/stat points)
 *  - attributes & resources with effective modifiers
 *  - structured inventory / equipment / skills
 *  - conditions (buff/debuff/status/flag) with duration ticking
 *  - deterministic conditional rule evaluation
 *  - compact inspection & mutation panel
 *
 * Boundaries:
 *  - Does NOT modify LPE's world/Atlas, health doll, cast/quest/news trackers,
 *    <lpe_tail>/<lpe_receipt>/LPE Clerk loop, or rail/drawer/HUD layout.
 *  - Uses window.__lpeApi for the rail when present and supports standalone use.
 *  - No prompt mutation; no automatic background ticking (ticks are explicit).
 */

import { createRpgStateStore } from './src/state.js';
import { createRpgUi } from './src/ui.js';
import { createRpgV2Bridge } from './src/v2Adapter.js';

const MODULE_NAME = 'lpe_rpg';
const LOG_PREFIX = '[LPE-RPG]';

function getContextSafe() {
    try {
        return globalThis.SillyTavern?.getContext?.() || null;
    } catch {
        return null;
    }
}

function getLpeUserName() {
    try {
        return globalThis.__lpeApi?.getUserName?.() || '';
    } catch {
        return '';
    }
}

function createAdapter() {
    return {
        getMeta() {
            const ctx = getContextSafe();
            return ctx?.chatMetadata || {};
        },
        saveMeta() {
            const ctx = getContextSafe();
            try { ctx?.saveMetadata?.(); } catch { /* ignore */ }
        },
        getChat() {
            const ctx = getContextSafe();
            return Array.isArray(ctx?.chat) ? ctx.chat : [];
        },
        saveChat() {
            const ctx = getContextSafe();
            try { ctx?.saveChat?.(); } catch { /* ignore */ }
        },
        getChatKey() {
            const ctx = getContextSafe();
            return String(ctx?.chatId ?? ctx?.chatMetadata?.chat_id ?? 'default');
        },
    };
}

function init() {
    if (!getContextSafe()) {
        console.warn(`${LOG_PREFIX} SillyTavern context unavailable; skipping init.`);
        return;
    }

    const store = createRpgStateStore({ adapter: createAdapter() });
    let v2Bridge;
    const v2Api = globalThis.__lpeV2Api;
    if (v2Api?.version === 2) {
        try {
            v2Bridge = createRpgV2Bridge({ v2Api, store, resolveIdentity() {
                const chat = getContextSafe()?.chat;
                if (!Array.isArray(chat) || !chat.length) return undefined;
                const index = chat.findLastIndex(message => message?.is_user === false);
                return v2Api.bindMessage?.(index < 0 ? chat.length - 1 : index);
            } });
        } catch (error) { console.warn(`${LOG_PREFIX} v2 initialization failed:`, error.message); }
    } else {
        console.warn(`${LOG_PREFIX} LPE v2 unavailable; using standalone state.`);
    }
    const ui = createRpgUi({
        store,
        getLpeName: getLpeUserName,
        onOpenChange: () => {
            try {
                globalThis.__lpeApi?.syncRailExtensions?.();
            } catch (error) {
                console.warn(`${LOG_PREFIX} failed to sync rail:`, error);
            }
        },
    });
    let railApi;
    let panelRegistered = false;
    let $settings;

    function registerPanelBridge() {
        const api = globalThis.__lpeApi;
        if (panelRegistered || typeof api?.registerPanel !== 'function') return false;
        panelRegistered = api.registerPanel({
            id: 'rpg',
            close: () => ui.close(),
            getElement: () => ui.getElement?.() ?? null,
        }) !== false;
        return panelRegistered;
    }

    function attachRail() {
        if (!railApi) {
            const api = globalThis.__lpeApi;
            if (typeof api?.registerRailAction !== 'function') return false;
            try {
                const registered = api.registerRailAction({
                    id: 'rpg',
                    title: 'RPG Sheet',
                    icon: 'fa-shield-halved',
                    order: 10,
                    onClick: () => ui.toggle(),
                    isActive: () => ui.isOpen(),
                });
                if (registered === false) return false;
            } catch (error) {
                console.warn(`${LOG_PREFIX} failed to register rail action:`, error);
                return false;
            }
            railApi = api;
        }
        if (!globalThis.document?.getElementById('lpe_rail')) return false;
        ui.setRailAttached?.(true);
        $settings?.remove();
        $settings = undefined;
        return true;
    }

    function mountSettings() {
        const $ = globalThis.jQuery;
        if (!$) return;
        try {
            $settings = $(`
                <div class="lpe-rpg-settings">
                    <div class="inline-drawer">
                        <div class="inline-drawer-toggle inline-drawer-header">
                            <b>LPE RPG</b>
                            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                        </div>
                        <div class="inline-drawer-content">
                            <p class="lpe-rpg-settings-note">Structured progression, stats, inventory, equipment, skills, conditions and conditional rules. State is isolated per chat and per swipe.</p>
                            <button type="button" class="menu_button lpe-rpg-settings-open">Open RPG Panel</button>
                        </div>
                    </div>
                </div>
            `);
            $settings.find('.lpe-rpg-settings-open').on('click', () => ui.open());
            const anchor = $('#extensions_settings');
            (anchor.length ? anchor : $('#extensions_settings2')).append($settings);
        } catch (error) {
            console.warn(`${LOG_PREFIX} failed to mount settings entry:`, error);
        }
    }

    globalThis.addEventListener?.('lpe:rail-ready', attachRail);
    globalThis.addEventListener?.('lpe:control-center-ready', registerPanelBridge);
    if (!attachRail()) mountSettings();
    ui.mount();
    registerPanelBridge();

    const ctx = getContextSafe();
    const eventSource = ctx?.eventSource;
    const eventTypes = ctx?.event_types;
    const listeners = [];

    function on(eventName, handler) {
        if (!eventSource || !eventName || typeof eventSource.on !== 'function') return;
        eventSource.on(eventName, handler);
        listeners.push([eventName, handler]);
    }

    if (eventSource && eventTypes) {
        on(eventTypes.CHAT_CHANGED, () => {
            try { store.onChatChanged(); } catch (error) { console.warn(`${LOG_PREFIX} chat change:`, error); }
            if (ui.isOpen()) ui.render();
        });
        on(eventTypes.MESSAGE_SWIPED, (mesId) => {
            try { store.onMessageSwiped(mesId); } catch (error) { console.warn(`${LOG_PREFIX} swipe:`, error); }
            if (ui.isOpen()) ui.render();
        });
        if (eventTypes.MESSAGE_SWIPE_DELETED) {
            on(eventTypes.MESSAGE_SWIPE_DELETED, (mesId, swipeId) => {
                try { store.onSwipeDeleted(mesId, swipeId); } catch (error) { console.warn(`${LOG_PREFIX} swipe delete:`, error); }
                if (ui.isOpen()) ui.render();
            });
        }
        on(eventTypes.MESSAGE_DELETED, (mesId) => {
            try { store.onMessageDeleted(mesId); } catch (error) { console.warn(`${LOG_PREFIX} message delete:`, error); }
            if (ui.isOpen()) ui.render();
        });
        for (const evt of [eventTypes.MESSAGE_RECEIVED, eventTypes.MESSAGE_EDITED, eventTypes.GENERATION_ENDED]) {
            if (!evt) continue;
            on(evt, () => { if (ui.isOpen()) ui.render(); });
        }
    }

    // Read-only/lightweight public API for other extensions and debugging.
    globalThis.__lpeRpgApi = {
        version: 2,
        ...(v2Bridge ? { v2: v2Bridge } : {}),
        getState: () => store.getState(),
        setState: (next) => store.setState(next),
        getEffectiveStats: () => store.effectiveStats(),
        // Conditions
        getConditions: () => store.getConditions(),
        addCondition: (input, opts) => store.addCondition(input, opts),
        removeCondition: (ref) => store.removeCondition(ref),
        tickConditions: (amount, opts) => store.tickConditions(amount, opts),
        // Flags & rules
        setFlags: (patch) => store.setFlags(patch),
        clearFlag: (key) => store.clearFlag(key),
        evaluateCondition: (rule) => store.evaluateCondition(rule),
        evaluateRules: (rules) => store.evaluateRules(rules),
        reset: () => store.reset(),
        open: () => ui.open(),
        close: () => ui.close(),
        store,
        ui,
    };

    globalThis.__lpeRpgDispose = () => {
        globalThis.removeEventListener?.('lpe:rail-ready', attachRail);
        globalThis.removeEventListener?.('lpe:control-center-ready', registerPanelBridge);
        try { (railApi ?? globalThis.__lpeApi)?.unregisterPanel?.('rpg'); } catch { /* ignore */ }
        try { railApi?.unregisterRailAction?.('rpg'); } catch { /* ignore */ }
        $settings?.remove();
        v2Bridge?.dispose();
        for (const [eventName, handler] of listeners.splice(0)) {
            try { eventSource?.removeListener?.(eventName, handler); } catch { /* ignore */ }
        }
        try { ui.destroy(); } catch { /* ignore */ }
        delete globalThis.__lpeRpgApi;
        delete globalThis.__lpeRpgDispose;
    };

    console.log(`${LOG_PREFIX} Phases 1–2 loaded.`);
}

const $ = globalThis.jQuery;
if (typeof $ === 'function') {
    $(() => {
        try {
            init();
        } catch (error) {
            console.error(`${LOG_PREFIX} init failed:`, error);
        }
    });
} else {
    console.warn(`${LOG_PREFIX} jQuery not available; extension not initialised.`);
}
