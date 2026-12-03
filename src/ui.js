/**
 * ST-LPE-RPG — Character Sheet panel (twilight obsidian + antique gold).
 *
 * Renders progression, resources, attributes, conditions, inventory and
 * skills, and writes every change through the isolated state store.
 * Pure DOM; no host globals, no framework.
 *
 * Contract: createRpgUi({ store, getLpeName, onOpenChange }) returns
 * { mount, render, open, close, toggle, destroy, setRailAttached, isOpen }.
 */

import {
    ATTR_KEYS,
    ATTR_LABELS,
    ATTR_SHORT_LABELS,
    EQUIP_SLOTS,
    ITEM_KINDS,
    KIND_LABELS,
    RESOURCE_KEYS,
    RESOURCE_LABELS,
    SLOT_LABELS,
    addItem,
    computeEffectiveStats,
    equipItem,
    removeItem,
    splitStack,
    unequipItem,
    useItem,
} from './items.js';
import {
    CONDITION_KINDS,
    CONDITION_KIND_LABELS,
    DURATION_UNITS,
    DURATION_UNIT_LABELS,
} from './conditions.js';
import {
    MAX_LEVEL,
    STAGES,
    addXp,
    advanceStage,
    setLevel,
    spendStatPoints,
    stageName,
    tierName,
} from './progression.js';

const TABS = Object.freeze([
    { id: 'conditions', label: 'Conditions & Buffs' },
    { id: 'gear', label: 'Equipment & Bag' },
    { id: 'skills', label: 'Skills' },
]);

const RES_DELTAS = Object.freeze([-5, -1, 1, 5]);
const RESET_ARM_MS = 6000;

const CREST_SVG = `
    <svg viewBox="0 0 48 56" aria-hidden="true" focusable="false">
        <defs>
            <linearGradient id="lpeRpgGold" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stop-color="#f6e2a8"/>
                <stop offset="0.45" stop-color="#c9a24f"/>
                <stop offset="1" stop-color="#7a5a22"/>
            </linearGradient>
        </defs>
        <path d="M24 2 L44 9 V26 C44 40 35 49 24 54 C13 49 4 40 4 26 V9 Z"
              fill="rgba(18,16,28,0.92)" stroke="url(#lpeRpgGold)" stroke-width="2.4"/>
        <path d="M24 8 L38 13 V26 C38 36 32 43 24 47 C16 43 10 36 10 26 V13 Z"
              fill="none" stroke="url(#lpeRpgGold)" stroke-width="1" opacity="0.55"/>
        <path d="M24 15 L27.2 23 L35 24 L29 29.4 L30.8 37.5 L24 33.3 L17.2 37.5 L19 29.4 L13 24 L20.8 23 Z"
              fill="url(#lpeRpgGold)"/>
    </svg>`;

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function signed(n) {
    return `${n > 0 ? '+' : ''}${n}`;
}

function pct(cur, max) {
    if (!(max > 0)) return 0;
    return Math.max(0, Math.min(100, Math.round((cur / max) * 100)));
}

function modPills(record) {
    const pills = [];
    for (const key of ATTR_KEYS) {
        const v = record.mods?.attributes?.[key];
        if (v) pills.push({ label: `${ATTR_SHORT_LABELS[key]} ${signed(v)}`, v });
    }
    for (const key of RESOURCE_KEYS) {
        const v = record.mods?.resources?.[key];
        if (v) pills.push({ label: `${RESOURCE_LABELS[key]} ${signed(v)}`, v });
    }
    if (!pills.length) return '';
    return `<span class="lpe-rpg-mods">${pills.map((p) => `<span class="lpe-rpg-mod ${p.v > 0 ? 'lpe-rpg-mod-pos' : 'lpe-rpg-mod-neg'}">${escapeHtml(p.label)}</span>`).join('')}</span>`;
}

function modTargetOptions() {
    return [
        '<option value="">No modifier</option>',
        ...ATTR_KEYS.map((k) => `<option value="attr:${k}">${ATTR_SHORT_LABELS[k]} · ${ATTR_LABELS[k]}</option>`),
        ...RESOURCE_KEYS.map((k) => `<option value="res:${k}">${RESOURCE_LABELS[k]} max</option>`),
    ].join('');
}

function buildMods(target, amount) {
    const value = Math.trunc(Number(amount) || 0);
    if (!target || !value) return undefined;
    const [group, key] = String(target).split(':');
    if (group === 'attr' && ATTR_KEYS.includes(key)) return { attributes: { [key]: value } };
    if (group === 'res' && RESOURCE_KEYS.includes(key)) return { resources: { [key]: value } };
    return undefined;
}

export function createRpgUi({ store, getLpeName, onOpenChange } = {}) {
    if (!store) throw new TypeError('createRpgUi requires a store');

    let fab = null;
    let panel = null;
    let body = null;
    let mounted = false;
    let open = false;
    let railAttached = false;

    // View-only state, preserved across re-renders.
    let activeTab = 'conditions';
    let resetArmed = false;
    let resetTimer = null;
    const drawers = { condition: false, item: false };
    let drafts = {};
    let dragState = null;

    function resetDragPosition() {
        if (!panel) return;
        panel.style.left = '';
        panel.style.top = '';
        panel.style.right = '';
        panel.style.bottom = '';
        panel.classList.remove('is-dragging', 'is-dragged');
        dragState = null;
    }

    function onGlobalPanelOpen(event) {
        const openedId = String(event?.detail?.id || '').trim();
        if (openedId && openedId !== 'rpg' && open) close();
    }

    function onHeaderPointerDown(event) {
        if (!panel || event.button !== 0 || event.isPrimary === false) return;
        if (event.target?.closest?.('button, input, select, textarea, a, label')) return;
        const rect = panel.getBoundingClientRect?.();
        if (!rect) return;
        dragState = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            origLeft: rect.left,
            origTop: rect.top,
            width: Math.max(panel.offsetWidth || 0, rect.width || 0) || 440,
            height: Math.max(panel.offsetHeight || 0, rect.height || 0) || 520,
            moved: false,
        };
        event.currentTarget?.setPointerCapture?.(event.pointerId);
    }

    function onHeaderPointerMove(event) {
        if (!panel || !dragState || event.pointerId !== dragState.pointerId) return;
        const dx = event.clientX - dragState.startX;
        const dy = event.clientY - dragState.startY;
        if (!dragState.moved && Math.hypot(dx, dy) < 5) return;
        dragState.moved = true;
        panel.classList.add('is-dragging', 'is-dragged');
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
        const vw = globalThis.window?.innerWidth || 1280;
        const vh = globalThis.window?.innerHeight || 720;
        const curRect = panel.getBoundingClientRect?.();
        const curW = Math.max(panel.offsetWidth || 0, curRect?.width || 0) || dragState.width;
        const curH = Math.max(panel.offsetHeight || 0, curRect?.height || 0) || dragState.height;
        const maxLeft = Math.floor(Math.max(8, vw - curW - 8));
        const maxTop = Math.floor(Math.max(8, vh - curH - 8));
        const nextLeft = Math.floor(Math.max(8, Math.min(maxLeft, dragState.origLeft + dx)));
        const nextTop = Math.floor(Math.max(8, Math.min(maxTop, dragState.origTop + dy)));
        panel.style.left = `${nextLeft}px`;
        panel.style.top = `${nextTop}px`;
    }

    function onHeaderPointerUp(event) {
        if (!dragState || event.pointerId !== dragState.pointerId) return;
        panel?.classList.remove('is-dragging');
        dragState = null;
    }

    function onPanelPointerDown() {
        try { globalThis.__lpeApi?.bringPanelToFront?.('rpg'); } catch { /* ignore */ }
    }

    function setRailAttached(attached) {
        railAttached = Boolean(attached);
        if (fab) fab.hidden = railAttached;
        panel?.classList.toggle('lpe-rpg-panel-docked', railAttached);
    }

    function mount() {
        if (mounted || typeof document === 'undefined') return;
        mounted = true;

        fab = document.createElement('button');
        fab.type = 'button';
        fab.className = 'lpe-rpg-fab';
        fab.hidden = railAttached;
        fab.title = 'RPG Character Sheet';
        fab.setAttribute('aria-label', 'Open RPG Character Sheet');
        fab.innerHTML = `<span class="lpe-rpg-fab-crest">${CREST_SVG}</span><span>RPG</span>`;
        fab.addEventListener('click', () => toggle());

        panel = document.createElement('section');
        panel.className = 'lpe-rpg-panel';
        panel.classList.toggle('lpe-rpg-panel-docked', railAttached);
        panel.setAttribute('aria-label', 'RPG Character Sheet');
        panel.setAttribute('role', 'dialog');
        panel.hidden = true;
        panel.innerHTML = `
            <header class="lpe-rpg-head">
                <span class="lpe-rpg-title">Character Sheet <small class="lpe-rpg-sub"></small></span>
                <button type="button" class="lpe-rpg-btn lpe-rpg-btn-icon" data-action="close" title="Close" aria-label="Close">×</button>
            </header>
            <div class="lpe-rpg-body" data-role="body"></div>
        `;
        body = panel.querySelector('[data-role="body"]');

        panel.addEventListener('click', onClick);
        panel.addEventListener('change', onChange);
        panel.addEventListener('keydown', onKeydown);
        panel.addEventListener('pointerdown', onPanelPointerDown);
        const headEl = panel.querySelector('.lpe-rpg-head');
        if (headEl) {
            headEl.addEventListener('pointerdown', onHeaderPointerDown);
            headEl.addEventListener('pointermove', onHeaderPointerMove);
            headEl.addEventListener('pointerup', onHeaderPointerUp);
            headEl.addEventListener('pointercancel', onHeaderPointerUp);
            headEl.addEventListener('dblclick', (event) => {
            if (event.target?.closest?.('button, input, select, textarea, a, label')) return;
            resetDragPosition();
        });
        }
        globalThis.addEventListener?.('lpe:panel-open', onGlobalPanelOpen);

        document.body.appendChild(fab);
        document.body.appendChild(panel);
    }

    function openPanel() {
        mount();
        if (!panel) return;
        const changed = !open;
        open = true;
        panel.hidden = false;
        fab?.classList.add('lpe-rpg-fab-hidden');
        try {
            globalThis.__lpeApi?.notifyPanelOpened?.('rpg');
            globalThis.__lpeApi?.bringPanelToFront?.('rpg');
        } catch { /* ignore */ }
        render();
        if (changed) onOpenChange?.(true);
    }

    function close() {
        if (!open) return;
        open = false;
        disarmReset();
        dragState = null;
        panel?.classList?.remove?.('is-dragging');
        if (panel) panel.hidden = true;
        fab?.classList.remove('lpe-rpg-fab-hidden');
        onOpenChange?.(false);
    }

    function toggle() {
        if (open) close();
        else openPanel();
    }

    function destroy() {
        close();
        disarmReset();
        globalThis.removeEventListener?.('lpe:panel-open', onGlobalPanelOpen);
        mounted = false;
        fab?.remove();
        panel?.remove();
        fab = null;
        panel = null;
        body = null;
        drafts = {};
    }

    function armReset() {
        resetArmed = true;
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
            resetTimer = null;
            if (!resetArmed) return;
            resetArmed = false;
            if (open) render();
        }, RESET_ARM_MS);
    }

    function disarmReset() {
        resetArmed = false;
        clearTimeout(resetTimer);
        resetTimer = null;
    }

    function characterName() {
        try {
            const name = typeof getLpeName === 'function' ? String(getLpeName() || '').trim() : '';
            return name || 'Adventurer';
        } catch {
            return 'Adventurer';
        }
    }

    /* ---------------------------------------------------------------- */
    /* Draft preservation: typed-but-unsubmitted form values survive renders */
    /* ---------------------------------------------------------------- */

    function captureDrafts() {
        if (!body) return;
        for (const el of body.querySelectorAll('[data-role]')) {
            const role = el.dataset.role;
            if (!/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) continue;
            drafts[role] = el.type === 'checkbox' ? el.checked : el.value;
        }
    }

    function restoreDrafts() {
        if (!body) return;
        for (const [role, value] of Object.entries(drafts)) {
            const el = body.querySelector(`[data-role="${role}"]`);
            if (!el || el.disabled) continue;
            if (el.type === 'checkbox') el.checked = Boolean(value);
            else el.value = value;
        }
    }

    function clearDrafts(prefix) {
        for (const key of Object.keys(drafts)) {
            if (key.startsWith(prefix)) delete drafts[key];
        }
        if (!body) return;
        for (const el of body.querySelectorAll('[data-role]')) {
            if (!el.dataset.role?.startsWith(prefix)) continue;
            if (el.type === 'checkbox') el.checked = false;
            else if (el.type === 'number') el.value = el.defaultValue || '';
            else if (el.tagName === 'SELECT') el.selectedIndex = 0;
            else el.value = '';
        }
    }

    function draftValue(role) {
        return panel?.querySelector(`[data-role="${role}"]`)?.value;
    }

    /* ---------------------------------------------------------------- */
    /* Banner                                                            */
    /* ---------------------------------------------------------------- */

    function bannerHtml(state) {
        const p = state.progression;
        const maxed = p.level >= MAX_LEVEL;
        const xpPct = maxed ? 100 : pct(p.xp, p.xpToNext);
        const stageOptions = STAGES.map((s) => {
            const disabled = s.minLevel > p.level && s.id !== p.stage;
            return `<option value="${s.id}" ${s.id === p.stage ? 'selected' : ''} ${disabled ? 'disabled' : ''}>${escapeHtml(s.name)} (Lv ${s.minLevel}+)</option>`;
        }).join('');

        const resetControls = resetArmed
            ? `<span class="lpe-rpg-reset-confirm" role="group" aria-label="Confirm reset">
                    <button type="button" class="lpe-rpg-btn lpe-rpg-pill-btn lpe-rpg-btn-danger" data-action="reset-confirm" title="Wipe RPG state for this chat">Confirm Reset</button>
                    <button type="button" class="lpe-rpg-btn lpe-rpg-pill-btn lpe-rpg-btn-ghost" data-action="reset-cancel">Cancel</button>
               </span>`
            : '<button type="button" class="lpe-rpg-btn lpe-rpg-pill-btn lpe-rpg-btn-ghost" data-action="reset" title="Reset RPG state for this chat">Reset</button>';

        return `
            <div class="lpe-rpg-banner">
                <div class="lpe-rpg-banner-top">
                    <span class="lpe-rpg-crest">${CREST_SVG}</span>
                    <div class="lpe-rpg-identity">
                        <div class="lpe-rpg-name" title="${escapeHtml(characterName())}">${escapeHtml(characterName())}</div>
                        <div class="lpe-rpg-identity-row">
                            <label class="lpe-rpg-level" title="Level (1-${MAX_LEVEL})">
                                <span class="lpe-rpg-level-tag">LV</span>
                                <input type="number" class="lpe-rpg-input lpe-rpg-level-input" data-field="level" min="1" max="${MAX_LEVEL}" value="${p.level}" aria-label="Level">
                            </label>
                            <span class="lpe-rpg-tier lpe-rpg-tier-${p.tier}">Tier ${p.tier} · ${escapeHtml(tierName(p.level))}</span>
                        </div>
                    </div>
                    <div class="lpe-rpg-banner-actions">${resetControls}</div>
                </div>
                <div class="lpe-rpg-banner-row">
                    <label class="lpe-rpg-stage" title="Ascension Stage">
                        <span class="lpe-rpg-micro">Ascension</span>
                        <select class="lpe-rpg-input lpe-rpg-stage-select" data-field="stage" aria-label="Ascension Stage">${stageOptions}</select>
                    </label>
                    ${p.statPoints > 0
                        ? `<span class="lpe-rpg-points" title="Unspent stat points">Stat Points <b class="lpe-rpg-num">${p.statPoints}</b></span>`
                        : ''}
                </div>
                <div class="lpe-rpg-xp">
                    <div class="lpe-rpg-xp-head">
                        <span class="lpe-rpg-micro">Experience</span>
                        <span class="lpe-rpg-num lpe-rpg-xp-val">${maxed ? 'MAX' : `${p.xp} / ${p.xpToNext}`} <span class="lpe-rpg-xp-pct">${xpPct}%</span></span>
                    </div>
                    <div class="lpe-rpg-xp-row">
                        <div class="lpe-rpg-bar lpe-rpg-bar-xp ${maxed ? 'lpe-rpg-bar-max' : ''}" role="progressbar" aria-label="Experience" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${xpPct}">
                            <span class="lpe-rpg-bar-fill" style="width:${xpPct}%"></span>
                        </div>
                        <span class="lpe-rpg-xp-grant">
                            <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-role="xp-input" min="0" step="1" value="10" aria-label="XP amount" ${maxed ? 'disabled' : ''}>
                            <button type="button" class="lpe-rpg-btn lpe-rpg-btn-gold" data-action="add-xp" title="Grant XP" ${maxed ? 'disabled' : ''}>+XP</button>
                        </span>
                    </div>
                </div>
            </div>
        `;
    }

    /* ---------------------------------------------------------------- */
    /* Resources                                                         */
    /* ---------------------------------------------------------------- */

    function resourcesHtml(state, effective) {
        const rows = RESOURCE_KEYS.map((key) => {
            const base = state.resources[key] || { cur: 0, max: 1 };
            const eff = effective.resources[key] || base;
            const fill = pct(eff.cur, eff.max);
            const low = fill <= 25 ? 'lpe-rpg-gauge-low' : '';
            const buttons = RES_DELTAS.map((d) => `
                <button type="button" class="lpe-rpg-btn lpe-rpg-btn-xs ${d < 0 ? 'lpe-rpg-btn-minus' : 'lpe-rpg-btn-plus'}"
                        data-action="res-delta" data-key="${key}" data-delta="${d}" aria-label="${RESOURCE_LABELS[key]} ${signed(d)}">${signed(d)}</button>`).join('');
            return `
                <div class="lpe-rpg-gauge lpe-rpg-gauge-${key} ${low}">
                    <div class="lpe-rpg-gauge-head">
                        <span class="lpe-rpg-gauge-label">${RESOURCE_LABELS[key]}</span>
                        <span class="lpe-rpg-num lpe-rpg-gauge-val">${eff.cur} <span class="lpe-rpg-faint">/</span> ${eff.max}</span>
                    </div>
                    <div class="lpe-rpg-bar" role="progressbar" aria-label="${RESOURCE_LABELS[key]}" aria-valuemin="0" aria-valuemax="${eff.max}" aria-valuenow="${eff.cur}">
                        <span class="lpe-rpg-bar-fill" style="width:${fill}%"></span>
                    </div>
                    <div class="lpe-rpg-gauge-ctrl">
                        <span class="lpe-rpg-gauge-btns">${buttons}</span>
                        <span class="lpe-rpg-gauge-base" title="Base current / maximum">
                            <span class="lpe-rpg-micro">Base</span>
                            <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-field="res-cur" data-key="${key}" min="0" value="${base.cur}" aria-label="${RESOURCE_LABELS[key]} base current">
                            <span class="lpe-rpg-faint">/</span>
                            <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-field="res-max" data-key="${key}" min="1" value="${base.max}" aria-label="${RESOURCE_LABELS[key]} base maximum">
                        </span>
                    </div>
                </div>`;
        }).join('');
        return `<section class="lpe-rpg-section lpe-rpg-gauges" aria-label="Resources">${rows}</section>`;
    }

    /* ---------------------------------------------------------------- */
    /* Attributes                                                        */
    /* ---------------------------------------------------------------- */

    function attributesHtml(state, effective) {
        const points = state.progression.statPoints;
        const tiles = ATTR_KEYS.map((key) => {
            const base = state.attributes[key] ?? 0;
            const total = effective.attributes[key] ?? base;
            const delta = total - base;
            return `
                <div class="lpe-rpg-attr lpe-rpg-attr-${key}">
                    <div class="lpe-rpg-attr-head">
                        <span class="lpe-rpg-attr-short">${ATTR_SHORT_LABELS[key]}</span>
                        <span class="lpe-rpg-attr-name">${ATTR_LABELS[key]}</span>
                    </div>
                    <div class="lpe-rpg-attr-body">
                        <span class="lpe-rpg-attr-eff lpe-rpg-num" title="Effective">${total}</span>
                        ${delta ? `<span class="lpe-rpg-delta ${delta > 0 ? 'lpe-rpg-delta-pos' : 'lpe-rpg-delta-neg'}">${signed(delta)}</span>` : ''}
                        <span class="lpe-rpg-attr-side">
                            <label class="lpe-rpg-attr-base"><span class="lpe-rpg-micro">Base</span>
                                <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-field="attr" data-key="${key}" min="0" value="${base}" aria-label="${ATTR_LABELS[key]} base">
                            </label>
                            ${points > 0 ? `<button type="button" class="lpe-rpg-btn lpe-rpg-btn-alloc" data-action="alloc-key" data-key="${key}" title="Spend 1 stat point on ${ATTR_LABELS[key]}" aria-label="Allocate 1 point to ${ATTR_LABELS[key]}">+1</button>` : ''}
                        </span>
                    </div>
                </div>`;
        }).join('');
        return `
            <section class="lpe-rpg-section" aria-label="Attributes">
                <div class="lpe-rpg-section-title">
                    <span>Attributes</span>
                    ${points > 0 ? `<span class="lpe-rpg-points lpe-rpg-points-sm">${points} to spend</span>` : ''}
                </div>
                <div class="lpe-rpg-attrs">${tiles}</div>
            </section>`;
    }

    /* ---------------------------------------------------------------- */
    /* Conditions tab                                                    */
    /* ---------------------------------------------------------------- */

    function conditionCard(record) {
        const unitLabel = DURATION_UNIT_LABELS[record.unit] || record.unit;
        const permanent = record.unit === 'permanent' || record.remaining === null;
        const durPct = permanent ? 100 : pct(record.remaining, record.duration || record.remaining || 1);
        const chips = [];
        chips.push(permanent
            ? `<span class="lpe-rpg-chip">${escapeHtml(unitLabel)}</span>`
            : `<span class="lpe-rpg-chip lpe-rpg-num">${record.remaining}/${record.duration ?? record.remaining} ${escapeHtml(unitLabel)}</span>`);
        if (record.stackable || record.stacks > 1) chips.push(`<span class="lpe-rpg-chip lpe-rpg-num">×${record.stacks} stacks</span>`);
        for (const tag of record.tags || []) chips.push(`<span class="lpe-rpg-chip lpe-rpg-chip-tag">${escapeHtml(tag)}</span>`);

        return `
            <li class="lpe-rpg-card lpe-rpg-condition lpe-rpg-condition-${escapeHtml(record.kind)}">
                <div class="lpe-rpg-card-main">
                    <div class="lpe-rpg-card-line">
                        <span class="lpe-rpg-badge lpe-rpg-badge-${escapeHtml(record.kind)}">${escapeHtml(CONDITION_KIND_LABELS[record.kind] || record.kind)}</span>
                        <span class="lpe-rpg-card-name">${escapeHtml(record.name)}</span>
                    </div>
                    <div class="lpe-rpg-card-line">${chips.join('')}${modPills(record)}</div>
                    ${record.description ? `<div class="lpe-rpg-desc">${escapeHtml(record.description)}</div>` : ''}
                    <div class="lpe-rpg-dur" aria-hidden="true"><span style="width:${durPct}%"></span></div>
                </div>
                <div class="lpe-rpg-card-actions">
                    <button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm lpe-rpg-btn-danger" data-action="remove-condition" data-id="${escapeHtml(record.id)}">Remove</button>
                </div>
            </li>`;
    }

    function conditionsTab(state) {
        const conditions = state.conditions || [];
        return `
            <div class="lpe-rpg-toolbar">
                <span class="lpe-rpg-micro">Advance</span>
                <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-role="tick-amount" min="1" step="1" value="1" aria-label="Advance amount">
                <select class="lpe-rpg-input lpe-rpg-input-sm" data-role="tick-unit" aria-label="Advance unit">
                    <option value="all">all</option>
                    <option value="turns">${DURATION_UNIT_LABELS.turns}</option>
                    <option value="rounds">${DURATION_UNIT_LABELS.rounds}</option>
                </select>
                <button type="button" class="lpe-rpg-btn lpe-rpg-btn-gold" data-action="tick-conditions">Advance</button>
                <span class="lpe-rpg-spacer"></span>
                <button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm lpe-rpg-btn-danger" data-action="clear-conditions" ${conditions.length ? '' : 'disabled'}>Clear</button>
            </div>
            ${conditions.length
                ? `<ul class="lpe-rpg-list">${conditions.map(conditionCard).join('')}</ul>`
                : '<div class="lpe-rpg-empty">No active conditions</div>'}
            ${drawerHtml('condition', '+ Add Condition', `
                <div class="lpe-rpg-form-grid">
                    <input type="text" class="lpe-rpg-input lpe-rpg-span-2" data-role="cond-name" placeholder="Condition name" maxlength="80" aria-label="Condition name">
                    <select class="lpe-rpg-input" data-role="cond-kind" aria-label="Kind">
                        ${CONDITION_KINDS.map((k) => `<option value="${k}">${CONDITION_KIND_LABELS[k]}</option>`).join('')}
                    </select>
                    <span class="lpe-rpg-inline">
                        <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-role="cond-remaining" min="1" step="1" value="3" title="Duration" aria-label="Duration">
                        <select class="lpe-rpg-input" data-role="cond-unit" aria-label="Duration unit">
                            ${DURATION_UNITS.map((u) => `<option value="${u}">${DURATION_UNIT_LABELS[u]}</option>`).join('')}
                        </select>
                    </span>
                    <input type="text" class="lpe-rpg-input lpe-rpg-span-2" data-role="cond-desc" placeholder="Description (optional)" maxlength="160" aria-label="Description">
                    <div class="lpe-rpg-form-actions lpe-rpg-span-2">
                        <label class="lpe-rpg-check"><input type="checkbox" data-role="cond-stackable"> Stackable</label>
                        <button type="button" class="lpe-rpg-btn lpe-rpg-btn-gold" data-action="add-condition">Add Condition</button>
                    </div>
                </div>`)}
        `;
    }

    /* ---------------------------------------------------------------- */
    /* Equipment & bag tab                                               */
    /* ---------------------------------------------------------------- */

    function recordCard(record) {
        const chips = [];
        if (record.kind === 'equipment') chips.push(`<span class="lpe-rpg-chip">${escapeHtml(SLOT_LABELS[record.slot] || record.slot || '-')}</span>`);
        if (record.qty > 1) chips.push(`<span class="lpe-rpg-chip lpe-rpg-num">×${record.qty}</span>`);
        if (record.maxDurability !== null) chips.push(`<span class="lpe-rpg-chip lpe-rpg-num" title="Durability">Dur ${record.durability}/${record.maxDurability}</span>`);
        if (record.maxCharges !== null) chips.push(`<span class="lpe-rpg-chip lpe-rpg-num" title="Charges">Chg ${record.charges}/${record.maxCharges}</span>`);
        const id = escapeHtml(record.id);

        const actions = [];
        if (record.kind === 'equipment') {
            actions.push(record.equipped
                ? `<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm" data-action="unequip" data-id="${id}">Unequip</button>`
                : `<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm lpe-rpg-btn-gold" data-action="equip" data-id="${id}">Equip</button>`);
        }
        if ((record.kind !== 'skill' && record.kind !== 'equipment')
            || (record.kind === 'equipment' && (record.maxCharges !== null || record.maxDurability !== null))) {
            actions.push(`<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm" data-action="use" data-id="${id}">Use</button>`);
        }
        if (record.kind !== 'skill' && record.qty > 1) {
            actions.push(`<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm" data-action="split" data-id="${id}">Split</button>`);
        }
        actions.push(`<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm lpe-rpg-btn-danger" data-action="drop" data-id="${id}">${record.kind === 'skill' ? 'Forget' : 'Drop'}</button>`);

        return `
            <li class="lpe-rpg-card lpe-rpg-record ${record.equipped ? 'lpe-rpg-record-equipped' : ''}" data-kind="${escapeHtml(record.kind)}">
                <div class="lpe-rpg-card-main">
                    <div class="lpe-rpg-card-line">
                        <span class="lpe-rpg-badge lpe-rpg-badge-kind-${escapeHtml(record.kind)}">${escapeHtml(KIND_LABELS[record.kind] || record.kind)}</span>
                        <span class="lpe-rpg-card-name">${escapeHtml(record.name)}</span>
                        ${record.equipped ? '<span class="lpe-rpg-equipped-mark">Equipped</span>' : ''}
                    </div>
                    ${chips.length || modPills(record) ? `<div class="lpe-rpg-card-line">${chips.join('')}${modPills(record)}</div>` : ''}
                    ${record.description ? `<div class="lpe-rpg-desc">${escapeHtml(record.description)}</div>` : ''}
                </div>
                <div class="lpe-rpg-card-actions">${actions.join('')}</div>
            </li>`;
    }

    function listBlock(title, records, emptyText) {
        return `
            <div class="lpe-rpg-subtitle">${title} <span class="lpe-rpg-count">${records.length}</span></div>
            ${records.length
                ? `<ul class="lpe-rpg-list">${records.map(recordCard).join('')}</ul>`
                : `<div class="lpe-rpg-empty">${emptyText}</div>`}`;
    }

    function gearTab(state) {
        const inventory = state.inventory || [];
        const equipment = inventory.filter((r) => r.kind === 'equipment');
        const items = inventory.filter((r) => r.kind !== 'equipment' && r.kind !== 'skill');
        const strip = EQUIP_SLOTS.map((slot) => {
            const worn = equipment.find((r) => r.equipped && r.slot === slot);
            return `
                <div class="lpe-rpg-slot ${worn ? 'lpe-rpg-slot-filled' : ''}" title="${escapeHtml(SLOT_LABELS[slot] || slot)}${worn ? `: ${escapeHtml(worn.name)}` : ''}">
                    <span class="lpe-rpg-micro">${escapeHtml(SLOT_LABELS[slot] || slot)}</span>
                    <span class="lpe-rpg-slot-name">${worn ? escapeHtml(worn.name) : 'Empty'}</span>
                </div>`;
        }).join('');
        const kindOptions = ITEM_KINDS.filter((k) => k !== 'skill');

        return `
            <div class="lpe-rpg-slots" aria-label="Equipped gear">${strip}</div>
            ${listBlock('Equipment', equipment, 'No equipment')}
            ${listBlock('Items', items, 'Bag is empty')}
            ${drawerHtml('item', '+ Add Item / Gear', `
                <div class="lpe-rpg-form-grid">
                    <input type="text" class="lpe-rpg-input lpe-rpg-span-2" data-role="add-name" placeholder="Name" maxlength="80" aria-label="Item name">
                    <select class="lpe-rpg-input" data-role="add-kind" aria-label="Kind">
                        ${kindOptions.map((k) => `<option value="${k}">${KIND_LABELS[k]}</option>`).join('')}
                    </select>
                    <span class="lpe-rpg-inline">
                        <span class="lpe-rpg-micro">Qty</span>
                        <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-role="add-qty" min="1" value="1" title="Quantity" aria-label="Quantity">
                        <select class="lpe-rpg-input" data-role="add-slot" title="Slot (equipment only)" aria-label="Slot">
                            ${EQUIP_SLOTS.map((s) => `<option value="${s}">${SLOT_LABELS[s] || s}</option>`).join('')}
                        </select>
                    </span>
                    <select class="lpe-rpg-input" data-role="add-mod-key" aria-label="Modifier target">${modTargetOptions()}</select>
                    <input type="number" class="lpe-rpg-input" data-role="add-mod-val" step="1" placeholder="Modifier (e.g. 2)" aria-label="Modifier amount">
                    <input type="text" class="lpe-rpg-input lpe-rpg-span-2" data-role="add-desc" placeholder="Description (optional)" maxlength="160" aria-label="Description">
                    <div class="lpe-rpg-form-actions lpe-rpg-span-2">
                        <button type="button" class="lpe-rpg-btn lpe-rpg-btn-gold" data-action="add-item">Add to Bag</button>
                    </div>
                </div>`)}
        `;
    }

    /* ---------------------------------------------------------------- */
    /* Skills tab                                                        */
    /* ---------------------------------------------------------------- */

    function skillsTab(state) {
        const skills = (state.inventory || []).filter((r) => r.kind === 'skill');
        return `
            ${skills.length
                ? `<ul class="lpe-rpg-list">${skills.map(recordCard).join('')}</ul>`
                : '<div class="lpe-rpg-empty">No skills learned</div>'}
            <div class="lpe-rpg-quick">
                <div class="lpe-rpg-subtitle">+ Add Skill</div>
                <div class="lpe-rpg-form-grid">
                    <input type="text" class="lpe-rpg-input lpe-rpg-span-2" data-role="skill-name" placeholder="Skill name" maxlength="80" aria-label="Skill name">
                    <select class="lpe-rpg-input" data-role="skill-mod-key" aria-label="Skill modifier target">${modTargetOptions()}</select>
                    <input type="number" class="lpe-rpg-input" data-role="skill-mod-val" step="1" placeholder="Modifier (e.g. 1)" aria-label="Skill modifier amount">
                    <input type="text" class="lpe-rpg-input lpe-rpg-span-2" data-role="skill-desc" placeholder="Description (optional)" maxlength="160" aria-label="Skill description">
                    <div class="lpe-rpg-form-actions lpe-rpg-span-2">
                        <button type="button" class="lpe-rpg-btn lpe-rpg-btn-gold" data-action="add-skill">Learn Skill</button>
                    </div>
                </div>
            </div>`;
    }

    /* ---------------------------------------------------------------- */
    /* Tabs + drawers                                                    */
    /* ---------------------------------------------------------------- */

    function drawerHtml(key, label, content) {
        const isOpen = Boolean(drawers[key]);
        return `
            <div class="lpe-rpg-drawer ${isOpen ? 'lpe-rpg-drawer-open' : ''}">
                <button type="button" class="lpe-rpg-drawer-toggle" data-action="toggle-drawer" data-key="${key}" aria-expanded="${isOpen}">
                    <span>${label}</span><span class="lpe-rpg-chevron" aria-hidden="true"></span>
                </button>
                ${isOpen ? `<div class="lpe-rpg-drawer-body">${content}</div>` : ''}
            </div>`;
    }

    function tabsHtml(state) {
        const inventory = state.inventory || [];
        const counts = {
            conditions: (state.conditions || []).length,
            gear: inventory.filter((r) => r.kind !== 'skill').length,
            skills: inventory.filter((r) => r.kind === 'skill').length,
        };
        if (!TABS.some((t) => t.id === activeTab)) activeTab = TABS[0].id;
        const bar = TABS.map((t) => `
            <button type="button" class="lpe-rpg-tab ${t.id === activeTab ? 'lpe-rpg-tab-active' : ''}" role="tab"
                    id="lpe-rpg-tab-${t.id}" aria-selected="${t.id === activeTab}" aria-controls="lpe-rpg-tabpanel"
                    tabindex="${t.id === activeTab ? '0' : '-1'}" data-action="tab" data-key="${t.id}">
                <span class="lpe-rpg-tab-label">${escapeHtml(t.label)}</span>
                <span class="lpe-rpg-count">${counts[t.id]}</span>
            </button>`).join('');
        const content = activeTab === 'gear' ? gearTab(state)
            : activeTab === 'skills' ? skillsTab(state)
                : conditionsTab(state);
        return `
            <section class="lpe-rpg-section lpe-rpg-tabs-wrap">
                <div class="lpe-rpg-tabs" role="tablist" aria-label="Sheet sections">${bar}</div>
                <div class="lpe-rpg-tabpanel" id="lpe-rpg-tabpanel" role="tabpanel" aria-labelledby="lpe-rpg-tab-${activeTab}">${content}</div>
            </section>`;
    }

    /* ---------------------------------------------------------------- */
    /* Render                                                            */
    /* ---------------------------------------------------------------- */

    function render() {
        if (!panel || !body) return;
        const state = store.getState();
        const effective = computeEffectiveStats(state.attributes, state.resources, state.inventory, {
            conditions: state.conditions,
        });

        panel.classList.toggle('lpe-rpg-panel-docked', railAttached);
        const sub = panel.querySelector('.lpe-rpg-sub');
        if (sub) sub.textContent = `· ${characterName()}`;

        captureDrafts();
        const scroll = body.scrollTop;
        const focusKey = focusSignature(document.activeElement);

        body.innerHTML = `${bannerHtml(state)}${resourcesHtml(state, effective)}${attributesHtml(state, effective)}${tabsHtml(state)}`;

        restoreDrafts();
        body.scrollTop = scroll;
        restoreFocus(focusKey);
    }

    function focusSignature(el) {
        if (!el || !body?.contains(el)) return null;
        const d = el.dataset || {};
        if (d.action) return `[data-action="${d.action}"]${d.key ? `[data-key="${d.key}"]` : ''}${d.delta ? `[data-delta="${d.delta}"]` : ''}${d.id ? `[data-id="${CSS?.escape ? CSS.escape(d.id) : d.id}"]` : ''}`;
        if (d.field) return `[data-field="${d.field}"]${d.key ? `[data-key="${d.key}"]` : ''}`;
        if (d.role) return `[data-role="${d.role}"]`;
        return null;
    }

    function restoreFocus(selector) {
        if (!selector) return;
        try {
            body.querySelector(selector)?.focus({ preventScroll: true });
        } catch { /* ignore invalid selectors */ }
    }

    /* ---------------------------------------------------------------- */
    /* Events                                                            */
    /* ---------------------------------------------------------------- */

    function allocate(key) {
        if (!ATTR_KEYS.includes(key)) return;
        store.mutate((s) => {
            const spent = spendStatPoints(s.progression, 1);
            if (!spent.ok) return s;
            s.progression = spent.progression;
            s.attributes[key] = Math.max(0, (s.attributes[key] || 0) + 1);
            return s;
        });
    }

    function onClick(event) {
        const btn = event.target.closest('[data-action]');
        if (!btn || !panel?.contains(btn) || btn.disabled) return;
        const action = btn.dataset.action;
        const id = btn.dataset.id;
        const key = btn.dataset.key;

        if (resetArmed && action !== 'reset' && action !== 'reset-confirm' && action !== 'reset-cancel') disarmReset();

        try {
            switch (action) {
                case 'close':
                    close();
                    return;
                case 'reset':
                    if (resetArmed) { disarmReset(); store.reset(); } else armReset();
                    break;
                case 'reset-confirm':
                    disarmReset();
                    store.reset();
                    break;
                case 'reset-cancel':
                    disarmReset();
                    break;
                case 'tab':
                    if (TABS.some((t) => t.id === key)) activeTab = key;
                    break;
                case 'toggle-drawer':
                    if (key in drawers) drawers[key] = !drawers[key];
                    break;
                case 'add-xp': {
                    const amount = Math.max(0, Math.trunc(Number(draftValue('xp-input')) || 0));
                    if (!amount) return;
                    store.mutate((s) => {
                        s.progression = addXp(s.progression, amount).progression;
                        return s;
                    });
                    break;
                }
                case 'alloc':
                    // Legacy single-select allocation; kept for compatibility.
                    allocate(draftValue('alloc-attr') || key);
                    break;
                case 'alloc-key':
                    allocate(key);
                    break;
                case 'res-delta': {
                    const delta = Math.trunc(Number(btn.dataset.delta) || 0);
                    if (!RESOURCE_KEYS.includes(key) || !delta) return;
                    store.mutate((s) => {
                        const eff = computeEffectiveStats(s.attributes, s.resources, s.inventory, { conditions: s.conditions }).resources[key];
                        const cur = Math.max(0, Math.min(eff.max, eff.cur + delta));
                        s.resources[key] = { ...s.resources[key], cur };
                        return s;
                    });
                    break;
                }
                case 'add-item': {
                    const name = draftValue('add-name')?.trim();
                    if (!name) { panel.querySelector('[data-role="add-name"]')?.focus(); return; }
                    const kind = draftValue('add-kind') || 'item';
                    const qty = Math.max(1, Math.trunc(Number(draftValue('add-qty')) || 1));
                    const slot = draftValue('add-slot') || 'accessory';
                    const description = draftValue('add-desc')?.trim() || '';
                    const mods = buildMods(draftValue('add-mod-key'), draftValue('add-mod-val'));
                    const result = addItem(store.getState().inventory, {
                        name, kind, qty, slot, description, ...(mods ? { mods } : {}),
                    });
                    store.mutate((s) => { s.inventory = result.inventory; return s; });
                    clearDrafts('add-');
                    break;
                }
                case 'add-skill': {
                    const name = draftValue('skill-name')?.trim();
                    if (!name) { panel.querySelector('[data-role="skill-name"]')?.focus(); return; }
                    const description = draftValue('skill-desc')?.trim() || '';
                    const mods = buildMods(draftValue('skill-mod-key'), draftValue('skill-mod-val'));
                    const result = addItem(store.getState().inventory, {
                        name, kind: 'skill', description, ...(mods ? { mods } : {}),
                    });
                    store.mutate((s) => { s.inventory = result.inventory; return s; });
                    clearDrafts('skill-');
                    break;
                }
                case 'equip':
                case 'unequip':
                case 'use':
                case 'split':
                case 'drop': {
                    const op = { equip: equipItem, unequip: unequipItem, use: useItem, split: (inv, rid) => splitStack(inv, rid, 1), drop: removeItem }[action];
                    store.mutate((s) => {
                        const r = op(s.inventory, id);
                        if (r.ok) s.inventory = r.inventory;
                        return s;
                    });
                    break;
                }
                case 'add-condition': {
                    const name = draftValue('cond-name')?.trim();
                    if (!name) { panel.querySelector('[data-role="cond-name"]')?.focus(); return; }
                    const kind = draftValue('cond-kind') || 'status';
                    const unit = draftValue('cond-unit') || 'turns';
                    const stackable = Boolean(panel.querySelector('[data-role="cond-stackable"]')?.checked);
                    const description = draftValue('cond-desc')?.trim() || '';
                    const rawDuration = Math.max(1, Math.trunc(Number(draftValue('cond-remaining')) || 1));
                    store.addCondition({
                        name,
                        kind,
                        unit,
                        stackable,
                        remaining: unit === 'permanent' ? null : rawDuration,
                        duration: unit === 'permanent' ? null : rawDuration,
                        description,
                    });
                    clearDrafts('cond-');
                    break;
                }
                case 'remove-condition':
                    if (id) store.removeCondition(id);
                    break;
                case 'tick-conditions': {
                    const amount = Math.max(1, Math.trunc(Number(draftValue('tick-amount')) || 1));
                    const unit = draftValue('tick-unit') || 'all';
                    store.tickConditions(amount, unit === 'all' ? {} : { unit });
                    break;
                }
                case 'clear-conditions':
                    store.mutate((s) => { s.conditions = []; return s; });
                    break;
                default:
                    return;
            }
            render();
        } catch (error) {
            console.error('[LPE-RPG] action failed:', action, error);
        }
    }

    function onKeydown(event) {
        if (event.key === 'Escape') {
            if (resetArmed) { disarmReset(); render(); } else close();
            event.stopPropagation();
            return;
        }
        const tab = event.target.closest?.('.lpe-rpg-tab');
        if (tab && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
            event.preventDefault();
            const idx = TABS.findIndex((t) => t.id === activeTab);
            const next = TABS[(idx + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
            activeTab = next.id;
            render();
            body?.querySelector(`[data-action="tab"][data-key="${next.id}"]`)?.focus();
            return;
        }
        if (event.key === 'Enter' && event.target.matches?.('input[data-role]')) {
            const role = event.target.dataset.role;
            const map = { 'xp-input': 'add-xp', 'add-name': 'add-item', 'skill-name': 'add-skill', 'cond-name': 'add-condition', 'tick-amount': 'tick-conditions' };
            const target = map[role] && panel.querySelector(`[data-action="${map[role]}"]`);
            if (target) { event.preventDefault(); target.click(); }
        }
    }

    function onChange(event) {
        const el = event.target;
        if (!panel?.contains(el)) return;
        const field = el.dataset?.field;
        if (!field) return;
        const key = el.dataset.key;

        try {
            switch (field) {
                case 'level': {
                    const level = Number(el.value);
                    store.mutate((s) => { s.progression = setLevel(s.progression, level); return s; });
                    break;
                }
                case 'stage': {
                    const target = el.value;
                    store.mutate((s) => {
                        const r = advanceStage(s.progression, target);
                        if (r.ok) s.progression = r.progression;
                        return s;
                    });
                    break;
                }
                case 'attr': {
                    const value = Math.max(0, Math.trunc(Number(el.value) || 0));
                    store.mutate((s) => { s.attributes[key] = value; return s; });
                    break;
                }
                case 'res-cur': {
                    const value = Math.max(0, Math.trunc(Number(el.value) || 0));
                    store.mutate((s) => {
                        s.resources[key] = { ...s.resources[key], cur: value };
                        return s;
                    });
                    break;
                }
                case 'res-max': {
                    const value = Math.max(1, Math.trunc(Number(el.value) || 1));
                    store.mutate((s) => {
                        s.resources[key] = { ...s.resources[key], max: value, cur: Math.min(s.resources[key]?.cur ?? value, value) };
                        return s;
                    });
                    break;
                }
                default:
                    return;
            }
            render();
        } catch (error) {
            console.error('[LPE-RPG] change failed:', field, error);
        }
    }

    return { mount, render, open: openPanel, close, toggle, destroy, setRailAttached, isOpen: () => open, getElement: () => panel };
}
