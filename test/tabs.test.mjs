import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initTabs } from '../web/tabs.mjs';

// Minimal fake DOM: elements with attributes, hidden, parent links, bubbling listeners,
// focus tracking, [role="tab"]-style querySelectorAll, and ownerDocument.getElementById.
class FakeElement {
  constructor(doc, attrs = {}) {
    this.ownerDocument = doc;
    this.attrs = { ...attrs };
    this.hidden = false;
    this.children = [];
    this.parent = null;
    this.listeners = {};
    this.focusCount = 0;
    doc.all.push(this);
  }
  append(child) { child.parent = this; this.children.push(child); return child; }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  contains(node) {
    for (let n = node; n; n = n.parent) if (n === this) return true;
    return false;
  }
  querySelectorAll(selector) {
    const m = selector.match(/^\[([\w-]+)="([^"]*)"\]$/);
    const out = [];
    const walk = (el) => {
      for (const c of el.children) {
        if (m && c.getAttribute(m[1]) === m[2]) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  dispatch(type, props = {}) {
    const event = { type, target: this, defaultPrevented: false, ...props, preventDefault() { event.defaultPrevented = true; } };
    for (let n = this; n; n = n.parent) for (const fn of n.listeners[type] ?? []) fn(event);
    return event;
  }
  focus() { this.ownerDocument.activeElement = this; this.focusCount++; }
}

class FakeDocument {
  constructor() { this.all = []; this.activeElement = null; }
  getElementById(id) { return this.all.find((el) => el.getAttribute('id') === id) ?? null; }
}

// Builds <nav role="tablist"> with three tabs, each controlling a panel.
function setup({ withPanels = true } = {}) {
  const doc = new FakeDocument();
  const tablist = new FakeElement(doc, { role: 'tablist' });
  const ids = ['plan', 'board', 'tokens'];
  const tabs = ids.map((name) => tablist.append(new FakeElement(doc, {
    role: 'tab', id: `tab-${name}`, 'aria-controls': `view-${name}`, 'aria-selected': 'false', tabindex: '-1',
  })));
  // Without panels, none are created, so getElementById finds no panel.
  const panels = withPanels
    ? ids.map((name) => new FakeElement(doc, { role: 'tabpanel', id: `view-${name}` }))
    : [];
  panels.forEach((p) => { p.hidden = true; });
  // Panels are not inside the tablist; they sit beside it in the document.
  const root = new FakeElement(doc, {});
  root.append(tablist);
  if (withPanels) panels.forEach((p) => root.append(p));
  return { doc, tablist, tabs, panels, root };
}

function memoryStorage(initial = {}) {
  const data = { ...initial };
  const calls = { get: [], set: [] };
  return {
    data, calls,
    getItem(k) { calls.get.push(k); return Object.hasOwn(data, k) ? data[k] : null; },
    setItem(k, v) { calls.set.push([k, v]); data[k] = String(v); },
  };
}

const throwingStorage = () => ({
  getItem() { throw new Error('denied'); },
  setItem() { throw new Error('full'); },
});

const selectedIds = (tabs) => tabs.filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.getAttribute('id'));
const hiddenPanels = (panels) => panels.map((p) => p.hidden);

test('null tablist returns null', () => {
  assert.equal(initTabs(null), null);
  assert.equal(initTabs(undefined), null);
});

test('defaults to tab-board when nothing is stored', () => {
  const { tablist, tabs, panels } = setup();
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  assert.equal(tabsApi.selected(), 'tab-board');
  assert.deepEqual(selectedIds(tabs), ['tab-board']);
  assert.deepEqual(hiddenPanels(panels), [true, false, true]);
});

test('defaults to the first tab when defaultId is unknown', () => {
  const { tablist, tabs } = setup();
  const tabsApi = initTabs(tablist, { defaultId: 'tab-nope' });
  assert.equal(tabsApi.selected(), 'tab-plan');
  assert.deepEqual(selectedIds(tabs), ['tab-plan']);
});

test('no storage given: uses defaultId and does not throw', () => {
  const { tablist } = setup();
  assert.equal(initTabs(tablist).selected(), 'tab-board');
});

test('restores the stored tab on init without writing storage', () => {
  const { tablist, tabs, panels } = setup();
  const storage = memoryStorage({ 'kanban.tab': 'tab-tokens' });
  const tabsApi = initTabs(tablist, { storage });
  assert.equal(tabsApi.selected(), 'tab-tokens');
  assert.deepEqual(selectedIds(tabs), ['tab-tokens']);
  assert.deepEqual(hiddenPanels(panels), [true, true, false]);
  assert.deepEqual(storage.calls.get, ['kanban.tab']);
  assert.deepEqual(storage.calls.set, []);
});

test('uses a custom key', () => {
  const { tablist } = setup();
  const storage = memoryStorage({ 'my.key': 'tab-plan', 'kanban.tab': 'tab-tokens' });
  assert.equal(initTabs(tablist, { storage, key: 'my.key' }).selected(), 'tab-plan');
});

test('bad stored value falls back to defaultId', () => {
  const { tablist, tabs } = setup();
  const storage = memoryStorage({ 'kanban.tab': 'tab-unknown' });
  assert.equal(initTabs(tablist, { storage }).selected(), 'tab-board');
  assert.deepEqual(selectedIds(tabs), ['tab-board']);
  assert.deepEqual(storage.calls.set, []);
});

test('non-string stored value is ignored', () => {
  const { tablist } = setup();
  const storage = { getItem: () => ({ toString: () => 'tab-plan' }), setItem() {} };
  assert.equal(initTabs(tablist, { storage }).selected(), 'tab-board');
});

test('throwing storage on read falls back to defaultId and does not throw', () => {
  const { tablist, tabs } = setup();
  const tabsApi = initTabs(tablist, { storage: throwingStorage() });
  assert.equal(tabsApi.selected(), 'tab-board');
  assert.deepEqual(selectedIds(tabs), ['tab-board']);
});

test('throwing storage on write still switches the view', () => {
  const { tablist, tabs, panels } = setup();
  const tabsApi = initTabs(tablist, { storage: throwingStorage() });
  assert.doesNotThrow(() => tabsApi.select('tab-plan'));
  assert.equal(tabsApi.selected(), 'tab-plan');
  assert.deepEqual(selectedIds(tabs), ['tab-plan']);
  assert.deepEqual(hiddenPanels(panels), [false, true, true]);
});

test('select sets aria-selected, tabindex and hidden for every tab and panel', () => {
  const { tablist, tabs, panels } = setup();
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  tabsApi.select('tab-tokens');
  assert.deepEqual(tabs.map((t) => t.getAttribute('aria-selected')), ['false', 'false', 'true']);
  assert.deepEqual(tabs.map((t) => t.getAttribute('tabindex')), ['-1', '-1', '0']);
  assert.deepEqual(hiddenPanels(panels), [true, true, false]);
});

test('aria-controls points at the panel with the matching id', () => {
  const { tablist, tabs, panels } = setup();
  initTabs(tablist, { storage: memoryStorage() });
  tabs.forEach((tab, i) => {
    assert.equal(tab.getAttribute('aria-controls'), panels[i].getAttribute('id'));
  });
});

test('select with an unknown id is ignored: no change, no storage, no onChange', () => {
  const { tablist, tabs, panels } = setup();
  const storage = memoryStorage();
  const seen = [];
  const tabsApi = initTabs(tablist, { storage, onChange: (id) => seen.push(id) });
  tabsApi.select('tab-missing');
  assert.equal(tabsApi.selected(), 'tab-board');
  assert.deepEqual(selectedIds(tabs), ['tab-board']);
  assert.deepEqual(hiddenPanels(panels), [true, false, true]);
  assert.deepEqual(storage.calls.set, []);
  assert.deepEqual(seen, []);
});

test('select with focus:true focuses the tab', () => {
  const { tablist, tabs } = setup();
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  tabsApi.select('tab-plan', { focus: true });
  assert.equal(tabs[0].focusCount, 1);
  assert.equal(tabs[1].focusCount, 0);
});

test('select without focus does not move focus', () => {
  const { tablist, tabs } = setup();
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  tabsApi.select('tab-plan');
  assert.equal(tabs.some((t) => t.focusCount > 0), false);
});

test('click on a tab selects it and saves it', () => {
  const { tablist, tabs, panels } = setup();
  const storage = memoryStorage();
  const tabsApi = initTabs(tablist, { storage });
  tabs[2].dispatch('click');
  assert.equal(tabsApi.selected(), 'tab-tokens');
  assert.deepEqual(selectedIds(tabs), ['tab-tokens']);
  assert.deepEqual(hiddenPanels(panels), [true, true, false]);
  assert.deepEqual(storage.calls.set, [['kanban.tab', 'tab-tokens']]);
  assert.equal(storage.data['kanban.tab'], 'tab-tokens');
});

test('click on a child of a tab selects that tab', () => {
  const { doc, tablist, tabs } = setup();
  const label = new FakeElement(doc, {});
  tabs[0].append(label);
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  label.dispatch('click');
  assert.equal(tabsApi.selected(), 'tab-plan');
});

test('click outside any tab does nothing', () => {
  const { doc, tablist } = setup();
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  tablist.dispatch('click', { target: new FakeElement(doc, {}) });
  assert.equal(tabsApi.selected(), 'tab-board');
});

test('ArrowRight moves to the next tab and wraps to the first', () => {
  const { tablist, tabs, panels } = setup();
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  tablist.dispatch('keydown', { key: 'ArrowRight', target: tabs[1] });
  assert.equal(tabsApi.selected(), 'tab-tokens');
  assert.equal(tabs[2].focusCount, 1);
  assert.deepEqual(hiddenPanels(panels), [true, true, false]);
  tablist.dispatch('keydown', { key: 'ArrowRight', target: tabs[2] });
  assert.equal(tabsApi.selected(), 'tab-plan');
  assert.equal(tabs[0].focusCount, 1);
});

test('ArrowLeft moves to the previous tab and wraps to the last', () => {
  const { tablist, tabs } = setup();
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  tablist.dispatch('keydown', { key: 'ArrowLeft', target: tabs[1] });
  assert.equal(tabsApi.selected(), 'tab-plan');
  tablist.dispatch('keydown', { key: 'ArrowLeft', target: tabs[0] });
  assert.equal(tabsApi.selected(), 'tab-tokens');
  assert.equal(tabs[2].focusCount, 1);
});

test('arrow keys use the selected tab when the target is not a tab', () => {
  const { doc, tablist, tabs } = setup();
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  tablist.dispatch('keydown', { key: 'ArrowRight', target: new FakeElement(doc, {}) });
  assert.equal(tabsApi.selected(), 'tab-tokens');
  assert.equal(tabs[2].focusCount, 1);
});

test('Home selects the first tab and End the last, with focus', () => {
  const { tablist, tabs, panels } = setup();
  const storage = memoryStorage();
  const tabsApi = initTabs(tablist, { storage });
  const end = tablist.dispatch('keydown', { key: 'End', target: tabs[1] });
  assert.equal(tabsApi.selected(), 'tab-tokens');
  assert.equal(tabs[2].focusCount, 1);
  assert.equal(end.defaultPrevented, true);
  const home = tablist.dispatch('keydown', { key: 'Home', target: tabs[2] });
  assert.equal(tabsApi.selected(), 'tab-plan');
  assert.equal(tabs[0].focusCount, 1);
  assert.equal(home.defaultPrevented, true);
  assert.deepEqual(hiddenPanels(panels), [false, true, true]);
  assert.equal(storage.data['kanban.tab'], 'tab-plan');
});

test('arrow, Home and End call preventDefault', () => {
  const { tablist, tabs } = setup();
  initTabs(tablist, { storage: memoryStorage() });
  for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) {
    assert.equal(tablist.dispatch('keydown', { key, target: tabs[0] }).defaultPrevented, true, key);
  }
});

test('other keys are ignored: no selection change, no preventDefault', () => {
  const { tablist, tabs } = setup();
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  for (const key of ['Enter', ' ', 'a', 'ArrowUp', 'ArrowDown', 'Tab']) {
    const ev = tablist.dispatch('keydown', { key, target: tabs[0] });
    assert.equal(ev.defaultPrevented, false, key);
  }
  assert.equal(tabsApi.selected(), 'tab-board');
  assert.equal(tabs.some((t) => t.focusCount > 0), false);
});

test('aria-selected and tabindex stay consistent after several changes', () => {
  const { tablist, tabs } = setup();
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  tabsApi.select('tab-plan');
  tabsApi.select('tab-tokens');
  tabsApi.select('tab-board');
  assert.deepEqual(tabs.map((t) => t.getAttribute('aria-selected')), ['false', 'true', 'false']);
  assert.deepEqual(tabs.map((t) => t.getAttribute('tabindex')), ['-1', '0', '-1']);
});

test('a missing panel is skipped without throwing', () => {
  const { tablist, tabs, panels } = setup({ withPanels: false });
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  assert.doesNotThrow(() => tabsApi.select('tab-tokens'));
  assert.deepEqual(tabs.map((t) => t.getAttribute('aria-selected')), ['false', 'false', 'true']);
  assert.equal(panels.length, 0);
});

test('onChange is called with the id on each select, and on click and keys', () => {
  const { tablist, tabs } = setup();
  const seen = [];
  const tabsApi = initTabs(tablist, { storage: memoryStorage(), onChange: (id) => seen.push(id) });
  assert.deepEqual(seen, []);
  tabsApi.select('tab-plan');
  tabs[2].dispatch('click');
  tablist.dispatch('keydown', { key: 'ArrowLeft', target: tabs[2] });
  assert.deepEqual(seen, ['tab-plan', 'tab-tokens', 'tab-board']);
});

test('onChange is not called on init, nor for an unknown id', () => {
  const { tablist } = setup();
  const seen = [];
  const tabsApi = initTabs(tablist, { storage: memoryStorage({ 'kanban.tab': 'tab-plan' }), onChange: (id) => seen.push(id) });
  tabsApi.select('tab-missing');
  assert.deepEqual(seen, []);
});

test('no tabs: init and select are safe and selected() is null', () => {
  const doc = new FakeDocument();
  const tablist = new FakeElement(doc, { role: 'tablist' });
  const tabsApi = initTabs(tablist, { storage: memoryStorage() });
  assert.equal(tabsApi.selected(), null);
  assert.doesNotThrow(() => tabsApi.select('tab-board'));
  assert.doesNotThrow(() => tablist.dispatch('keydown', { key: 'ArrowRight', target: tablist }));
});
