import test from 'node:test';
import assert from 'node:assert/strict';

import { createRpgStateStore } from '../src/state.js';
import { createRpgUi } from '../src/ui.js';

function createFakeDom(t) {
    class FakeNode {
        constructor(tag) {
            this.tagName = tag.toUpperCase();
            this.children = [];
            this.attrs = {};
            this.style = {};
            this.hidden = false;
            this.listeners = new Map();
            this.classList = {
                set: new Set(),
                add: (c) => this.classList.set.add(c),
                remove: (c) => this.classList.set.delete(c),
                toggle: (c, f) => (f === undefined ? (this.classList.set.has(c) ? this.classList.set.delete(c) : this.classList.set.add(c)) : (f ? this.classList.set.add(c) : this.classList.set.delete(c))),
                contains: (c) => this.classList.set.has(c),
            };
        }
        set className(v) {
            this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
        }
        get className() {
            return [...this.classList.set].join(' ');
        }
        setAttribute(k, v) { this.attrs[k] = String(v); }
        getAttribute(k) { return this.attrs[k]; }
        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, []);
            this.listeners.get(type).push(fn);
        }
        dispatchEvent(ev) {
            for (const fn of this.listeners.get(ev.type) || []) fn(ev);
        }
        appendChild(el) { this.children.push(el); return el; }
        append(...els) { this.children.push(...els); }
        remove() { this.removed = true; }
        contains() { return false; }
        getBoundingClientRect() { return { left: 200, top: 90, width: 420, height: 500 }; }
        setPointerCapture() {}
        querySelector(sel) {
            if (sel === '.lpe-rpg-head') return this._head;
            if (sel === '[data-role="body"]') return this._body;
            return null;
        }
        querySelectorAll() { return []; }
        set innerHTML(html) {
            if (String(html).includes('lpe-rpg-head')) {
                this._head = new FakeNode('header');
                this._head.className = 'lpe-rpg-head';
                this._body = new FakeNode('div');
                this.children = [this._head, this._body];
            }
        }
    }

    const winListeners = new Map();
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevAdd = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener');
    const prevRem = Object.getOwnPropertyDescriptor(globalThis, 'removeEventListener');
    const prevApi = Object.getOwnPropertyDescriptor(globalThis, '__lpeApi');

    const body = new FakeNode('body');
    const doc = { body, createElement: (tag) => new FakeNode(tag) };
    const win = { innerWidth: 1280, innerHeight: 720 };

    const addL = (type, fn) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
    };
    const remL = (type, fn) => winListeners.get(type)?.delete(fn);
    const emitGlobal = (type, detail) => {
        for (const fn of winListeners.get(type) || []) fn({ type, detail });
    };

    Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
    Object.defineProperty(globalThis, 'addEventListener', { configurable: true, value: addL });
    Object.defineProperty(globalThis, 'removeEventListener', { configurable: true, value: remL });

    t.after(() => {
        for (const [k, d] of [['document', prevDoc], ['window', prevWin], ['addEventListener', prevAdd], ['removeEventListener', prevRem], ['__lpeApi', prevApi]]) {
            if (d) Object.defineProperty(globalThis, k, d);
            else delete globalThis[k];
        }
    });

    return { emitGlobal };
}

test('RPG panel enforces mutual exclusion and supports clamped header dragging with dblclick reset', (t) => {
    const { emitGlobal } = createFakeDom(t);
    const calls = [];
    globalThis.__lpeApi = {
        notifyPanelOpened: (id) => calls.push(['notify', id]),
        bringPanelToFront: (id) => calls.push(['front', id]),
    };

    const meta = {};
    const store = createRpgStateStore({
        adapter: {
            getMeta: () => meta,
            saveMeta: () => {},
            getChat: () => [],
            saveChat: () => {},
            getChatKey: () => 'rpg-test',
        },
    });
    const ui = createRpgUi({ store });
    ui.open();
    assert.equal(ui.isOpen(), true);
    assert.ok(calls.some(([k, v]) => k === 'notify' && v === 'rpg'));

    const panel = ui.getElement();
    const head = panel.querySelector('.lpe-rpg-head');
    head.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 250, clientY: 110, target: head, currentTarget: head });
    head.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 350, clientY: 170 });
    assert.equal(panel.style.left, '300px');
    assert.equal(panel.style.top, '150px');
    assert.equal(panel.style.right, 'auto');
    // Dragging past viewport right/bottom clamps within 8px margin (1280-420-8=852, 720-500-8=212)
    head.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 2000, clientY: 2000 });
    assert.equal(panel.style.left, '852px');
    assert.equal(panel.style.top, '212px');
    head.dispatchEvent({ type: 'pointerup', pointerId: 1 });
    head.dispatchEvent({ type: 'dblclick', target: head });
    assert.equal(panel.style.left, '');
    assert.equal(panel.style.top, '');

    // Opening another panel closes RPG panel
    emitGlobal('lpe:panel-open', { id: 'custom-panel' });
    assert.equal(ui.isOpen(), false);
    ui.destroy();
});
