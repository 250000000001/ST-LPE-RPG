/**
 * ST-LPE-RPG — compact inspection & mutation panel.
 *
 * Renders progression, attributes/resources, structured inventory (items,
 * equipment, skills) and writes every change through the isolated state store.
 * Pure DOM; no host globals, no framework.
 */

import {
    EQUIP_SLOTS,
    ITEM_KINDS,
    addItem,
    computeEffectiveStats,
    equipItem,
    removeItem,
    splitStack,
    unequipItem,
    useItem,
} from './items.js';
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

const ATTR_LABELS = { str: '力量', dex: '敏捷', con: '体质', int: '智力', spi: '精神' };
const RES_LABELS = { hp: 'HP', mp: 'MP', sp: 'SP' };
const KIND_LABELS = { item: '物品', equipment: '装备', consumable: '消耗品', skill: '技能' };
const SLOT_LABELS = {
    weapon: '武器', offhand: '副手', armor: '护甲', head: '头部', accessory: '饰品', trinket: '奇物',
};
const COND_KIND_LABELS = { buff: '增益', debuff: '减益', status: '状态', flag: '标记' };
const COND_KIND_LIST = ['buff', 'debuff', 'status', 'flag'];
const UNIT_LABELS = { turns: '回合', rounds: '轮', permanent: '永久' };
const UNIT_LIST = ['turns', 'rounds', 'permanent'];

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function modsSummary(record) {
    const parts = [];
    for (const [key, label] of Object.entries(ATTR_LABELS)) {
        const v = record.mods?.attributes?.[key];
        if (v) parts.push(`${label}${v > 0 ? '+' : ''}${v}`);
    }
    for (const [key, label] of Object.entries(RES_LABELS)) {
        const v = record.mods?.resources?.[key];
        if (v) parts.push(`${label}${v > 0 ? '+' : ''}${v}`);
    }
    return parts.join(' ');
}

export function createRpgUi({ store, getLpeName } = {}) {
    if (!store) throw new TypeError('createRpgUi requires a store');

    let fab = null;
    let panel = null;
    let body = null;
    let mounted = false;
    let open = false;

    function mount() {
        if (mounted || typeof document === 'undefined') return;
        mounted = true;

        fab = document.createElement('button');
        fab.type = 'button';
        fab.className = 'lpe-rpg-fab';
        fab.title = 'LPE RPG';
        fab.textContent = 'RPG';
        fab.addEventListener('click', () => toggle());

        panel = document.createElement('section');
        panel.className = 'lpe-rpg-panel';
        panel.setAttribute('aria-label', 'LPE RPG');
        panel.hidden = true;
        panel.innerHTML = `
            <header class="lpe-rpg-head">
                <span class="lpe-rpg-title">LPE RPG <small class="lpe-rpg-sub"></small></span>
                <span class="lpe-rpg-head-actions">
                    <button type="button" class="lpe-rpg-btn lpe-rpg-btn-ghost" data-action="reset" title="Reset RPG state for this chat">Reset</button>
                    <button type="button" class="lpe-rpg-btn lpe-rpg-btn-ghost" data-action="close" title="Close">×</button>
                </span>
            </header>
            <div class="lpe-rpg-body" data-role="body"></div>
        `;
        body = panel.querySelector('[data-role="body"]');

        panel.addEventListener('click', onClick);
        panel.addEventListener('change', onChange);

        document.body.appendChild(fab);
        document.body.appendChild(panel);
    }

    function openPanel() {
        mount();
        if (!panel) return;
        open = true;
        panel.hidden = false;
        fab?.classList.add('lpe-rpg-fab-hidden');
        render();
    }

    function close() {
        open = false;
        if (panel) panel.hidden = true;
        fab?.classList.remove('lpe-rpg-fab-hidden');
    }

    function toggle() {
        if (open) close();
        else openPanel();
    }

    function destroy() {
        mounted = false;
        open = false;
        fab?.remove();
        panel?.remove();
        fab = null;
        panel = null;
        body = null;
    }

    function progressionHtml(state) {
        const p = state.progression;
        const maxed = p.level >= MAX_LEVEL;
        const stageOptions = STAGES.map((s) => {
            const disabled = s.minLevel > p.level && s.id !== p.stage;
            return `<option value="${s.id}" ${s.id === p.stage ? 'selected' : ''} ${disabled ? 'disabled' : ''}>${escapeHtml(s.name)} (Lv${s.minLevel}+)</option>`;
        }).join('');

        return `
            <div class="lpe-rpg-card">
                <div class="lpe-rpg-card-title">Progression</div>
                <div class="lpe-rpg-row">
                    <label>Level
                        <input type="number" class="lpe-rpg-input" data-field="level" min="1" max="${MAX_LEVEL}" value="${p.level}">
                    </label>
                    <span class="lpe-rpg-pill">Tier ${p.tier} · ${escapeHtml(tierName(p.level))}</span>
                    <span class="lpe-rpg-pill">Stage · ${escapeHtml(stageName(p.stage))}</span>
                </div>
                <div class="lpe-rpg-row">
                    <span class="lpe-rpg-muted">XP ${p.xp} / ${maxed ? 'MAX' : p.xpToNext}</span>
                    <label class="lpe-rpg-inline">Add XP
                        <input type="number" class="lpe-rpg-input lpe-rpg-input-sm" data-role="xp-input" min="0" step="1" value="0" ${maxed ? 'disabled' : ''}>
                    </label>
                    <button type="button" class="lpe-rpg-btn" data-action="add-xp" ${maxed ? 'disabled' : ''}>Grant</button>
                </div>
                <div class="lpe-rpg-row">
                    <span class="lpe-rpg-pill">Stat Points · ${p.statPoints}</span>
                    <label class="lpe-rpg-inline">Allocate
                        <select class="lpe-rpg-input lpe-rpg-input-sm" data-role="alloc-attr">
                            ${Object.entries(ATTR_LABELS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
                        </select>
                    </label>
                    <button type="button" class="lpe-rpg-btn" data-action="alloc" ${p.statPoints < 1 ? 'disabled' : ''}>+1</button>
                </div>
                <div class="lpe-rpg-row">
                    <label class="lpe-rpg-inline">Stage
                        <select class="lpe-rpg-input" data-field="stage">${stageOptions}</select>
                    </label>
                </div>
            </div>
        `;
    }

    function attributesHtml(state, effective) {
        const rows = Object.entries(ATTR_LABELS).map(([key, label]) => {
            const base = state.attributes[key] ?? 0;
            const total = effective.attributes[key] ?? base;
            const delta = total - base;
            return `
                <tr>
                    <th>${label}</th>
                    <td><input type="number" class="lpe-rpg-input lpe-rpg-input-sm" data-field="attr" data-key="${key}" min="0" value="${base}"></td>
                    <td class="lpe-rpg-num">${total}${delta ? ` <span class="lpe-rpg-delta">(${delta > 0 ? '+' : ''}${delta})</span>` : ''}</td>
                </tr>`;
        }).join('');

        const resRows = Object.entries(RES_LABELS).map(([key, label]) => {
            const base = state.resources[key] || { cur: 0, max: 1 };
            const eff = effective.resources[key] || base;
            return `
                <tr>
                    <th>${label}</th>
                    <td>
                        <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-field="res-cur" data-key="${key}" min="0" value="${base.cur}">
                        <span class="lpe-rpg-muted">/</span>
                        <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-field="res-max" data-key="${key}" min="1" value="${base.max}">
                    </td>
                    <td class="lpe-rpg-num">${eff.cur} / ${eff.max}</td>
                </tr>`;
        }).join('');

        return `
            <div class="lpe-rpg-card">
                <div class="lpe-rpg-card-title">Attributes &amp; Resources</div>
                <table class="lpe-rpg-table">
                    <thead><tr><th></th><th>Base</th><th>Effective</th></tr></thead>
                    <tbody>${rows}${resRows}</tbody>
                </table>
            </div>
        `;
    }

    function recordRow(record) {
        const meta = [];
        if (record.kind === 'equipment') meta.push(`slot:${escapeHtml(SLOT_LABELS[record.slot] || record.slot || '—')}`);
        if (record.qty > 1) meta.push(`×${record.qty}`);
        if (record.maxDurability !== null) meta.push(`dur ${record.durability}/${record.maxDurability}`);
        if (record.maxCharges !== null) meta.push(`chg ${record.charges}/${record.maxCharges}`);
        const mods = modsSummary(record);
        if (mods) meta.push(mods);

        const actions = [];
        if (record.kind === 'equipment') {
            actions.push(record.equipped
                ? `<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm" data-action="unequip" data-id="${escapeHtml(record.id)}">Unequip</button>`
                : `<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm" data-action="equip" data-id="${escapeHtml(record.id)}">Equip</button>`);
        }
        if (record.kind !== 'skill' && record.kind !== 'equipment') {
            actions.push(`<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm" data-action="use" data-id="${escapeHtml(record.id)}">Use</button>`);
        }
        if (record.kind === 'equipment' && (record.maxCharges !== null || record.maxDurability !== null)) {
            actions.push(`<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm" data-action="use" data-id="${escapeHtml(record.id)}">Use</button>`);
        }
        if (record.kind !== 'skill' && record.qty > 1) {
            actions.push(`<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm" data-action="split" data-id="${escapeHtml(record.id)}">Split</button>`);
        }
        actions.push(`<button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm lpe-rpg-btn-danger" data-action="drop" data-id="${escapeHtml(record.id)}">Drop</button>`);

        return `
            <li class="lpe-rpg-item ${record.equipped ? 'lpe-rpg-item-equipped' : ''}" data-kind="${record.kind}">
                <div class="lpe-rpg-item-main">
                    <span class="lpe-rpg-item-name">${escapeHtml(record.name)}</span>
                    <span class="lpe-rpg-badge">${escapeHtml(KIND_LABELS[record.kind] || record.kind)}</span>
                    <span class="lpe-rpg-muted">${escapeHtml(meta.join(' · '))}</span>
                    ${record.description ? `<div class="lpe-rpg-desc">${escapeHtml(record.description)}</div>` : ''}
                </div>
                <div class="lpe-rpg-item-actions">${actions.join('')}</div>
            </li>`;
    }

    function inventoryHtml(state) {
        const inventory = state.inventory || [];
        const equipment = inventory.filter((r) => r.kind === 'equipment');
        const skills = inventory.filter((r) => r.kind === 'skill');
        const others = inventory.filter((r) => r.kind !== 'equipment' && r.kind !== 'skill');

        const section = (title, records) => `
            <div class="lpe-rpg-subtitle">${title} <span class="lpe-rpg-muted">(${records.length})</span></div>
            ${records.length
                ? `<ul class="lpe-rpg-list">${records.map(recordRow).join('')}</ul>`
                : '<div class="lpe-rpg-empty">None</div>'}
        `;

        return `
            <div class="lpe-rpg-card">
                <div class="lpe-rpg-card-title">Inventory</div>
                ${section('Equipment', equipment)}
                ${section('Items', others)}
                ${section('Skills', skills)}
                <form class="lpe-rpg-add" data-role="add-form" onsubmit="return false;">
                    <div class="lpe-rpg-row">
                        <input type="text" class="lpe-rpg-input" data-role="add-name" placeholder="Name" maxlength="80">
                        <select class="lpe-rpg-input lpe-rpg-input-sm" data-role="add-kind">
                            ${ITEM_KINDS.map((k) => `<option value="${k}">${KIND_LABELS[k]}</option>`).join('')}
                        </select>
                        <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-role="add-qty" min="1" value="1" title="Quantity">
                        <select class="lpe-rpg-input lpe-rpg-input-sm" data-role="add-slot" title="Slot (equipment)">
                            ${EQUIP_SLOTS.map((s) => `<option value="${s}">${SLOT_LABELS[s] || s}</option>`).join('')}
                        </select>
                        <button type="button" class="lpe-rpg-btn" data-action="add-item">Add</button>
                    </div>
                    <input type="text" class="lpe-rpg-input lpe-rpg-add-desc" data-role="add-desc" placeholder="Description (optional)" maxlength="160">
                </form>
            </div>
        `;
    }

    function conditionRow(record) {
        const meta = [];
        meta.push(record.unit === 'permanent' ? 'permanent' : `${record.remaining}/${record.duration} ${UNIT_LABELS[record.unit] || record.unit}`);
        if (record.stackable || record.stacks > 1) meta.push(`stacks ${record.stacks}`);
        if (record.tags?.length) meta.push(record.tags.join(','));
        const mods = modsSummary(record);
        if (mods) meta.push(mods);

        return `
            <li class="lpe-rpg-item lpe-rpg-condition lpe-rpg-condition-${record.kind}">
                <div class="lpe-rpg-item-main">
                    <span class="lpe-rpg-item-name">${escapeHtml(record.name)}</span>
                    <span class="lpe-rpg-badge lpe-rpg-badge-${record.kind}">${escapeHtml(COND_KIND_LABELS[record.kind] || record.kind)}</span>
                    <span class="lpe-rpg-muted">${escapeHtml(meta.join(' · '))}</span>
                    ${record.description ? `<div class="lpe-rpg-desc">${escapeHtml(record.description)}</div>` : ''}
                </div>
                <div class="lpe-rpg-item-actions">
                    <button type="button" class="lpe-rpg-btn lpe-rpg-btn-sm lpe-rpg-btn-danger" data-action="remove-condition" data-id="${escapeHtml(record.id)}">Remove</button>
                </div>
            </li>`;
    }

    function conditionsHtml(state) {
        const conditions = state.conditions || [];
        return `
            <div class="lpe-rpg-card">
                <div class="lpe-rpg-card-title">Conditions <span class="lpe-rpg-muted">(${conditions.length})</span></div>
                ${conditions.length
                    ? `<ul class="lpe-rpg-list">${conditions.map(conditionRow).join('')}</ul>`
                    : '<div class="lpe-rpg-empty">No active conditions</div>'}
                <div class="lpe-rpg-row lpe-rpg-tick-row">
                    <label class="lpe-rpg-inline">Tick
                        <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-role="tick-amount" min="1" step="1" value="1">
                    </label>
                    <select class="lpe-rpg-input lpe-rpg-input-sm" data-role="tick-unit">
                        <option value="all">all</option>
                        <option value="turns">${UNIT_LABELS.turns}</option>
                        <option value="rounds">${UNIT_LABELS.rounds}</option>
                    </select>
                    <button type="button" class="lpe-rpg-btn" data-action="tick-conditions">Advance</button>
                    <button type="button" class="lpe-rpg-btn lpe-rpg-btn-danger" data-action="clear-conditions">Clear</button>
                </div>
                <form class="lpe-rpg-add" data-role="add-condition-form" onsubmit="return false;">
                    <div class="lpe-rpg-row">
                        <input type="text" class="lpe-rpg-input" data-role="cond-name" placeholder="Condition name" maxlength="80">
                        <select class="lpe-rpg-input lpe-rpg-input-sm" data-role="cond-kind">
                            ${COND_KIND_LIST.map((k) => `<option value="${k}">${COND_KIND_LABELS[k]}</option>`).join('')}
                        </select>
                        <input type="number" class="lpe-rpg-input lpe-rpg-input-xs" data-role="cond-remaining" min="1" step="1" value="3" title="Duration">
                        <select class="lpe-rpg-input lpe-rpg-input-sm" data-role="cond-unit">
                            ${UNIT_LIST.map((u) => `<option value="${u}">${UNIT_LABELS[u]}</option>`).join('')}
                        </select>
                        <label class="lpe-rpg-inline lpe-rpg-check"><input type="checkbox" data-role="cond-stackable"> Stack</label>
                        <button type="button" class="lpe-rpg-btn" data-action="add-condition">Add</button>
                    </div>
                    <input type="text" class="lpe-rpg-input lpe-rpg-add-desc" data-role="cond-desc" placeholder="Description (optional)" maxlength="160">
                </form>
            </div>
        `;
    }

    function render() {
        if (!panel || !body) return;
        const state = store.getState();
        const effective = computeEffectiveStats(state.attributes, state.resources, state.inventory, {
            conditions: state.conditions,
        });

        const sub = panel.querySelector('.lpe-rpg-sub');
        if (sub) {
            let name = '';
            try { name = typeof getLpeName === 'function' ? String(getLpeName() || '') : ''; } catch { name = ''; }
            sub.textContent = name ? `· ${name}` : '';
        }

        body.innerHTML = `${progressionHtml(state)}${attributesHtml(state, effective)}${conditionsHtml(state)}${inventoryHtml(state)}`;
    }

    function onClick(event) {
        const btn = event.target.closest('[data-action]');
        if (!btn || !panel?.contains(btn)) return;
        const action = btn.dataset.action;
        const id = btn.dataset.id;

        try {
            switch (action) {
                case 'close':
                    close();
                    return;
                case 'reset':
                    store.reset();
                    break;
                case 'add-xp': {
                    const input = panel.querySelector('[data-role="xp-input"]');
                    const amount = Math.max(0, Number(input?.value) || 0);
                    store.mutate((s) => {
                        s.progression = addXp(s.progression, amount).progression;
                        return s;
                    });
                    break;
                }
                case 'alloc': {
                    const select = panel.querySelector('[data-role="alloc-attr"]');
                    const key = select?.value;
                    store.mutate((s) => {
                        const spent = spendStatPoints(s.progression, 1);
                        if (!spent.ok) return s;
                        s.progression = spent.progression;
                        s.attributes[key] = Math.max(0, (s.attributes[key] || 0) + 1);
                        return s;
                    });
                    break;
                }
                case 'add-item': {
                    const name = panel.querySelector('[data-role="add-name"]')?.value?.trim();
                    if (!name) return;
                    const kind = panel.querySelector('[data-role="add-kind"]')?.value || 'item';
                    const qty = Math.max(1, Number(panel.querySelector('[data-role="add-qty"]')?.value) || 1);
                    const slot = panel.querySelector('[data-role="add-slot"]')?.value || 'accessory';
                    const description = panel.querySelector('[data-role="add-desc"]')?.value?.trim() || '';
                    const result = addItem(store.getState().inventory, {
                        name, kind, qty, slot, description,
                    });
                    store.mutate((s) => { s.inventory = result.inventory; return s; });
                    break;
                }
                case 'equip': {
                    store.mutate((s) => {
                        const r = equipItem(s.inventory, id);
                        if (r.ok) s.inventory = r.inventory;
                        return s;
                    });
                    break;
                }
                case 'unequip': {
                    store.mutate((s) => {
                        const r = unequipItem(s.inventory, id);
                        if (r.ok) s.inventory = r.inventory;
                        return s;
                    });
                    break;
                }
                case 'use': {
                    store.mutate((s) => {
                        const r = useItem(s.inventory, id);
                        if (r.ok) s.inventory = r.inventory;
                        return s;
                    });
                    break;
                }
                case 'split': {
                    store.mutate((s) => {
                        const r = splitStack(s.inventory, id, 1);
                        if (r.ok) s.inventory = r.inventory;
                        return s;
                    });
                    break;
                }
                case 'drop': {
                    store.mutate((s) => {
                        const r = removeItem(s.inventory, id);
                        if (r.ok) s.inventory = r.inventory;
                        return s;
                    });
                    break;
                }
                case 'add-condition': {
                    const name = panel.querySelector('[data-role="cond-name"]')?.value?.trim();
                    if (!name) return;
                    const kind = panel.querySelector('[data-role="cond-kind"]')?.value || 'status';
                    const unit = panel.querySelector('[data-role="cond-unit"]')?.value || 'turns';
                    const stackable = Boolean(panel.querySelector('[data-role="cond-stackable"]')?.checked);
                    const description = panel.querySelector('[data-role="cond-desc"]')?.value?.trim() || '';
                    const rawDuration = Math.max(1, Number(panel.querySelector('[data-role="cond-remaining"]')?.value) || 1);
                    store.addCondition({
                        name,
                        kind,
                        unit,
                        stackable,
                        remaining: unit === 'permanent' ? null : rawDuration,
                        duration: unit === 'permanent' ? null : rawDuration,
                        description,
                    });
                    break;
                }
                case 'remove-condition':
                    if (id) store.removeCondition(id);
                    break;
                case 'tick-conditions': {
                    const amount = Math.max(1, Number(panel.querySelector('[data-role="tick-amount"]')?.value) || 1);
                    const unit = panel.querySelector('[data-role="tick-unit"]')?.value || 'all';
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

    return { mount, render, open: openPanel, close, toggle, destroy, isOpen: () => open };
}
