// Tests for the live browser client, web/app.js, against hand-made DOM and EventSource fakes.
// The fake DOM parses the markup that render.mjs produces, so selectors and dataset see real structure.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const COLUMNS = ['assigned', 'working', 'done', 'blocked', 'cancelled'];
const MOVE_FALLBACK_MS = 500; // MOVE_MS + 100 in app.js
const RETRY_MS = 3000;
const AGE_MS = 15000;

// ---- fake DOM -------------------------------------------------------------------------------

const DECODE = { lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&' };
const ENCODE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const decode = (s) => s.replace(/&(lt|gt|quot|#39|amp);/g, (_, e) => DECODE[e]);
const encode = (s) => String(s).replace(/[&<>"']/g, (c) => ENCODE[c]);
const kebab = (p) => p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);

const TOKEN_SRC = '<(\\/?)([a-zA-Z][\\w-]*)((?:\\s+[^\\s"\'>\\/=]+(?:\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s"\'>]+))?)*)\\s*(\\/?)>';
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

class FakeEl {
  constructor(tag, attrs = {}) {
    this.tag = tag;
    this.attrs = new Map(Object.entries(attrs));
    this.kids = []; // FakeEl elements or { text } nodes
    this.parent = null;
    this.listeners = new Map();
    this.style = {};
    this.rect = null;
    this.focused = false;
    this.showCount = 0;
    const self = this;
    this.dataset = new Proxy({}, {
      get: (_, p) => self.attrs.get(`data-${kebab(String(p))}`),
      set: (_, p, v) => { self.attrs.set(`data-${kebab(String(p))}`, String(v)); return true; },
    });
    this.classList = {
      add: (...c) => { const s = self.classSet(); c.forEach((x) => s.add(x)); self.setClasses(s); },
      remove: (...c) => { const s = self.classSet(); c.forEach((x) => s.delete(x)); self.setClasses(s); },
      contains: (c) => self.classSet().has(c),
    };
  }

  classSet() { return new Set((this.attrs.get('class') ?? '').split(/\s+/).filter(Boolean)); }
  setClasses(s) { if (s.size) this.attrs.set('class', [...s].join(' ')); else this.attrs.delete('class'); }

  get children() { return this.kids.filter((k) => k instanceof FakeEl); }
  get content() { const self = this; return { get firstElementChild() { return self.children[0] ?? null; } }; }

  get textContent() { return this.kids.map((k) => (k instanceof FakeEl ? k.textContent : k.text)).join(''); }
  set textContent(v) { this.kids = [{ text: String(v) }]; }

  get innerHTML() { return this.kids.map((k) => (k instanceof FakeEl ? serialize(k) : encode(k.text))).join(''); }
  set innerHTML(html) {
    for (const k of this.kids) if (k instanceof FakeEl) k.parent = null; // old children are detached
    this.kids = [];
    parseInto(this, String(html));
  }

  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  setAttribute(n, v) { this.attrs.set(n, String(v)); }
  // The hidden property reflects the hidden attribute, as in the DOM.
  get hidden() { return this.attrs.has('hidden'); }
  set hidden(v) { if (v) this.attrs.set('hidden', ''); else this.attrs.delete('hidden'); }
  get ownerDocument() { return globalThis.document; }
  getBoundingClientRect() { return this.rect ?? { left: 0, top: 0 }; }

  remove() {
    if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this);
    this.parent = null;
  }

  replaceWith(node) {
    const p = this.parent;
    node.remove();
    p.kids.splice(p.kids.indexOf(this), 1, node);
    node.parent = p;
    this.parent = null;
  }

  // True when node is this element or one of its descendants, as Node.contains does.
  contains(node) {
    for (let n = node; n; n = n.parent) if (n === this) return true;
    return false;
  }

  insertBefore(node, ref) {
    node.remove();
    node.parent = this;
    const i = ref ? this.kids.indexOf(ref) : -1;
    if (i < 0) this.kids.push(node);
    else this.kids.splice(i, 0, node);
    return node;
  }

  querySelector(sel) { return selectorAll(this, sel)[0] ?? null; }
  querySelectorAll(sel) { return selectorAll(this, sel); }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }

  // Fires an event at this element and bubbles it up through the parents, as the DOM does.
  // init adds fields such as key; the returned event shows whether preventDefault was called.
  dispatch(type, init = {}) {
    const evt = {
      type,
      target: this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      ...init,
    };
    for (let n = this; n; n = n.parent) {
      for (const fn of [...(n.listeners.get(type) ?? [])]) fn(evt);
    }
    return evt;
  }

  // Dialog and focus behaviour, enough for app.js: open state as an attribute, 'close' fired on close.
  get open() { return this.attrs.has('open'); }
  showModal() { this.showCount += 1; this.attrs.set('open', ''); }
  close() {
    if (!this.open) return;
    this.attrs.delete('open');
    this.dispatch('close');
  }
  get isConnected() { let n = this; while (n.parent) n = n.parent; return n.tag === '#document'; }

  // One focused element per document, as in the DOM. Focus on a detached element is not kept.
  focus() {
    if (focusedEl && focusedEl !== this) focusedEl.focused = false;
    this.focused = true;
    focusedEl = this;
  }

  // Nearest ancestor-or-self matching a simple selector chain, as Element.closest does.
  closest(sel) {
    const parts = sel.trim().split(/\s+/).map(compound);
    for (let n = this; n && n.tag !== '#document'; n = n.parent) {
      if (matchesChain(n, parts)) return n;
    }
    return null;
  }
}

function serialize(el) {
  const attrs = [...el.attrs].map(([k, v]) => ` ${k}="${encode(v)}"`).join('');
  return `<${el.tag}${attrs}>${el.innerHTML}</${el.tag}>`;
}

function parseAttrs(text) {
  const out = {};
  for (const a of text.matchAll(ATTR)) out[a[1]] = decode(a[2] ?? a[3] ?? a[4] ?? '');
  return out;
}

function parseInto(root, html) {
  const re = new RegExp(TOKEN_SRC, 'g');
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const addText = (s) => { if (s) top().kids.push({ text: decode(s) }); };
  let last = 0;
  let m;
  while ((m = re.exec(html)) !== null) {
    addText(html.slice(last, m.index));
    last = re.lastIndex;
    const [, closing, name, attrText, selfClose] = m;
    const tag = name.toLowerCase();
    if (closing) {
      const idx = stack.findLastIndex((e) => e.tag === tag);
      if (idx > 0) stack.length = idx;
      continue;
    }
    const el = new FakeEl(tag, parseAttrs(attrText));
    el.parent = top();
    top().kids.push(el);
    if (!selfClose) stack.push(el);
  }
  addText(html.slice(last));
}

function compound(s) {
  const c = { tag: null, id: null, cls: [], attr: [] };
  for (const m of s.matchAll(/([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)) {
    if (m[1]) c.tag = m[1].toLowerCase();
    else if (m[2]) c.id = m[2];
    else if (m[3]) c.cls.push(m[3]);
    else c.attr.push([m[4], m[5]]);
  }
  return c;
}

function matchCompound(el, c) {
  if (el.tag === '#document') return false;
  if (c.tag !== null && el.tag !== c.tag) return false;
  if (c.id !== null && el.attrs.get('id') !== c.id) return false;
  if (!c.cls.every((x) => el.classSet().has(x))) return false;
  return c.attr.every(([n, v]) => el.attrs.has(n) && (v === undefined || el.attrs.get(n) === v));
}

function matchesChain(el, parts) {
  if (!matchCompound(el, parts[parts.length - 1])) return false;
  let i = parts.length - 2;
  for (let anc = el.parent; i >= 0 && anc; anc = anc.parent) {
    if (matchCompound(anc, parts[i])) i -= 1;
  }
  return i < 0;
}

function selectorAll(root, sel) {
  const parts = sel.trim().split(/\s+/).map(compound);
  const out = [];
  const walk = (node) => {
    for (const k of node.children) {
      if (matchesChain(k, parts)) out.push(k);
      walk(k);
    }
  };
  walk(root);
  return out;
}

let focusedEl = null; // the element focus() last moved to, in the current fake document

// Mirrors index.html: the tablist, one tabpanel per view, and the views' contents.
const FIXTURE = `<div class="tabs" role="tablist" aria-label="Views">`
  + `<button type="button" role="tab" class="tab" id="tab-plan" aria-controls="view-plan" aria-selected="false" tabindex="-1">Plan</button>`
  + `<button type="button" role="tab" class="tab" id="tab-board" aria-controls="view-board" aria-selected="true" tabindex="0">Kanban</button>`
  + `<button type="button" role="tab" class="tab" id="tab-tokens" aria-controls="view-tokens" aria-selected="false" tabindex="-1">Tokens</button>`
  + `</div>`
  + `<span id="conn"></span><div id="agents"></div>`
  + `<div class="view" id="view-plan" role="tabpanel" aria-labelledby="tab-plan" hidden><div id="plan"></div></div>`
  + `<div class="view" id="view-board" role="tabpanel" aria-labelledby="tab-board">`
  + `<div id="network"><div class="net-wrap"></div></div>`
  + `<main id="board">${COLUMNS.map((c) => `<section class="column" data-column="${c}">`
    + `<h2>${c}</h2><span class="count">0</span><div class="cards"></div></section>`).join('')}</main>`
  + `</div>`
  + `<div class="view" id="view-tokens" role="tabpanel" aria-labelledby="tab-tokens" hidden>`
  + `<section id="tokens" class="tokens-view" aria-labelledby="tokens-title"><h2 id="tokens-title">Tokens</h2>`
  + `<div class="tokens-body" role="region" tabindex="0" aria-labelledby="tokens-title"></div></section></div>`
  + `<dialog id="detail"><button type="button" class="detail-close">&times;</button><div class="detail-body"></div></dialog>`;

function makeDocument() {
  const root = new FakeEl('#document');
  parseInto(root, FIXTURE);
  return {
    title: '',
    getElementById: (id) => root.querySelector(`#${id}`),
    querySelector: (s) => root.querySelector(s),
    querySelectorAll: (s) => root.querySelectorAll(s),
    get activeElement() { return focusedEl && focusedEl.isConnected ? focusedEl : null; },
    createElement: (tag) => new FakeEl(tag),
  };
}

// ---- fake timers, window and EventSource ----------------------------------------------------

const realTimers = {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
};
let timers = [];
let intervals = [];
let sources = [];
let reduceMotion = true;

globalThis.setTimeout = (fn, ms = 0, ...args) => {
  const t = { fn, ms, args, cleared: false, fired: false };
  timers.push(t);
  return t;
};
globalThis.clearTimeout = (t) => { if (t) t.cleared = true; };
globalThis.setInterval = (fn, ms) => {
  const t = { fn, ms };
  intervals.push(t);
  return t;
};
globalThis.clearInterval = () => {};

const winListeners = new Map();
globalThis.window = {
  matchMedia: () => ({ get matches() { return reduceMotion; } }),
  location: { hash: '' },
  addEventListener(type, fn) {
    if (!winListeners.has(type)) winListeners.set(type, []);
    winListeners.get(type).push(fn);
  },
};
const fireWindow = (type) => { for (const fn of winListeners.get(type) ?? []) fn({ type }); };

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  constructor(url) {
    this.url = url;
    this.readyState = FakeEventSource.CONNECTING;
    this.closed = false;
    this.listeners = new Map();
    sources.push(this);
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  close() { this.closed = true; this.readyState = FakeEventSource.CLOSED; }

  emit(type, data) {
    const evt = data === undefined ? {} : { data };
    for (const fn of this.listeners.get(type) ?? []) fn(evt);
  }
}
globalThis.EventSource = FakeEventSource;

after(() => {
  Object.assign(globalThis, {
    setTimeout: realTimers.setTimeout,
    clearTimeout: realTimers.clearTimeout,
    setInterval: realTimers.setInterval,
    clearInterval: realTimers.clearInterval,
  });
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.EventSource;
});

// ---- helpers --------------------------------------------------------------------------------

let caseNo = 0;

// Fresh document, fakes and module instance per test. app.js runs its side effects on import.
// storage is a getter for window.localStorage: it may return a fake store or throw, as blocked storage does.
async function boot({ hash = '', storage = () => undefined } = {}) {
  timers = [];
  intervals = [];
  sources = [];
  reduceMotion = true;
  winListeners.clear();
  focusedEl = null;
  globalThis.window.location = { hash };
  Object.defineProperty(globalThis.window, 'localStorage', { configurable: true, get: storage });
  globalThis.document = makeDocument();
  await import(`../web/app.js?case=${++caseNo}`);
  return { doc: globalThis.document };
}

const openStream = (es) => { es.readyState = FakeEventSource.OPEN; es.emit('open'); };
const send = (es, type, payload) => {
  es.emit(type, typeof payload === 'string' ? payload : JSON.stringify(payload));
};
const pending = (ms) => timers.filter((t) => !t.cleared && !t.fired && t.ms === ms);
const fire = (t) => { t.fired = true; t.fn(...t.args); };

const section = (doc, name) => doc.querySelector(`section[data-column="${name}"]`);
const cardsIn = (doc, name) => section(doc, name).querySelector('.cards').children;
const idsIn = (doc, name) => cardsIn(doc, name).map((c) => c.dataset.id);
const countsOf = (doc) => Object.fromEntries(
  COLUMNS.map((c) => [c, section(doc, c).querySelector('.count').textContent]),
);
const connOf = (doc) => doc.getElementById('conn');

const T = (over) => ({
  id: 't1', agent: 'a1', role: 'backend-agent', repo: 'dind-kanban', goal: 'Fix it',
  files: [], from: 'lead', fromTask: null, column: 'working', status: 'working',
  result: null, open: null, error: null,
  createdAt: '2026-11-30T10:00:00.000Z', updatedAt: '2026-11-30T11:00:00.000Z', history: [],
  ...over,
});

const board = (tasks, agents = {}) => ({
  tasks: Object.fromEntries(tasks.map((t) => [t.id, t])),
  agents,
});

// Asserts the hostile text is shown as plain text: no injected elements, no event-handler attributes.
function assertNoInjectedMarkup(doc) {
  for (const tag of ['script', 'img', 'b']) {
    assert.equal(doc.querySelectorAll(tag).length, 0, `no <${tag}> element may be injected`);
  }
  for (const attr of ['onerror', 'onload', 'onclick']) {
    assert.equal(doc.querySelectorAll(`[${attr}]`).length, 0, `no [${attr}] attribute may be injected`);
  }
}

// ---- tests ----------------------------------------------------------------------------------

test('starts as connecting, opens /api/stream, and "open" marks the connection live', async () => {
  const { doc } = await boot();
  assert.equal(connOf(doc).textContent, 'connecting');
  assert.equal(connOf(doc).dataset.state, 'connecting');
  assert.equal(sources.length, 1);
  assert.equal(sources[0].url, '/api/stream');

  openStream(sources[0]);
  assert.equal(connOf(doc).textContent, 'live');
  assert.equal(connOf(doc).dataset.state, 'live');
});

test('a board event fills each column, its count, the agents panel and the title', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([
    T({ id: 't1', goal: 'Alpha', updatedAt: '2026-11-30T11:00:00.000Z' }),
    T({ id: 't2', goal: 'Beta', updatedAt: '2026-11-30T11:30:00.000Z' }),
    T({ id: 't3', column: 'done', goal: 'Gamma' }),
    T({ id: 't4', column: 'blocked', goal: 'Delta' }),
  ], { a1: { taskId: 't2' }, a2: { taskId: null } }));

  assert.deepEqual(countsOf(doc), { assigned: '0', working: '2', done: '1', blocked: '1', cancelled: '0' });
  assert.deepEqual(idsIn(doc, 'working'), ['t2', 't1'], 'newest updatedAt first');
  assert.deepEqual(idsIn(doc, 'done'), ['t3']);
  assert.equal(doc.title, 'Mesh Kanban (2 working)');

  const agents = doc.getElementById('agents').children;
  assert.equal(agents.length, 2);
  assert.equal(agents[0].querySelector('.agent-name').textContent, 'a1');
  assert.equal(agents[0].dataset.busy, 'true');
  assert.equal(agents[0].querySelector('.agent-task').textContent, 'Beta');
  assert.equal(agents[1].dataset.busy, 'false');
  assert.equal(agents[1].querySelector('.agent-task').textContent, 'idle');
});

test('a later board event replaces the cards shown before it', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1' }), T({ id: 't2' })]));
  assert.deepEqual(idsIn(doc, 'working'), ['t1', 't2']);

  send(es, 'board', board([T({ id: 't3', column: 'done' })]));
  assert.deepEqual(idsIn(doc, 'working'), []);
  assert.deepEqual(idsIn(doc, 'done'), ['t3']);
  assert.equal(countsOf(doc).working, '0');
  assert.equal(doc.title, 'Mesh Kanban (0 working)');
});

test('bad JSON and non-object payloads in board and task events are ignored without a throw', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1' })]));
  const before = { working: idsIn(doc, 'working'), counts: countsOf(doc), title: doc.title };

  for (const raw of ['not json{', '', 'null', '[1,2]', '"text"', '42']) {
    assert.doesNotThrow(() => send(es, 'board', raw), `board ${JSON.stringify(raw)}`);
    assert.doesNotThrow(() => send(es, 'task', raw), `task ${JSON.stringify(raw)}`);
  }

  assert.deepEqual(idsIn(doc, 'working'), before.working);
  assert.deepEqual(countsOf(doc), before.counts);
  assert.equal(doc.title, before.title);
});

test('a task event moves a card to its new column, updates the counts and flashes', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1', goal: 'Move me' })], { a1: { taskId: 't1' } }));

  send(es, 'task', {
    event: { type: 'finished', ts: '2026-11-30T12:00:00.000Z', id: 't1' },
    task: T({ id: 't1', goal: 'Move me', column: 'done', status: 'done', updatedAt: '2026-11-30T12:00:00.000Z' }),
    agents: { a1: { taskId: null } },
  });

  assert.deepEqual(idsIn(doc, 'working'), []);
  assert.deepEqual(idsIn(doc, 'done'), ['t1']);
  assert.deepEqual(countsOf(doc), { assigned: '0', working: '0', done: '1', blocked: '0', cancelled: '0' });
  assert.equal(doc.title, 'Mesh Kanban (0 working)');
  assert.equal(cardsIn(doc, 'done')[0].classList.contains('flash'), true);
  assert.equal(doc.querySelectorAll('#board .card').length, 1, 'the old card is gone, not duplicated');
  assert.equal(doc.getElementById('agents').children[0].dataset.busy, 'false');
});

test('a usage event updates the token count in place: no flash, same position, focus kept', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([
    T({ id: 't1', updatedAt: '2026-11-30T11:00:00.000Z' }),
    T({ id: 't2', updatedAt: '2026-11-30T10:30:00.000Z' }),
    T({ id: 't3', updatedAt: '2026-11-30T10:00:00.000Z' }),
  ]));
  const before = [...cardsIn(doc, 'working')];
  before[1].focus();
  const order = idsIn(doc, 'working');

  send(es, 'task', {
    event: { type: 'usage', ts: '2026-11-30T11:05:00.000Z', id: 't2' },
    task: T({ id: 't2', updatedAt: '2026-11-30T10:30:00.000Z', usage: { total: 1500, input: 1000, output: 500 } }),
    agents: {},
  });

  assert.deepEqual(idsIn(doc, 'working'), order, 'card order unchanged');
  const after = [...cardsIn(doc, 'working')];
  assert.notEqual(after[1], before[1], 'the card markup was replaced');
  assert.match(after[1].querySelector('.tokens').textContent, /1\.5k tok/);
  assert.equal(after.some((c) => c.classList.contains('flash')), false, 'no card flashes');
  assert.equal(after[1].classList.contains('moving'), false);
  assert.equal(doc.activeElement, after[1], 'focus stays on the updated card');
  assert.equal(doc.querySelectorAll('#board .card').length, 3, 'no card duplicated');
});

test('a usage event for a card not in the task column falls back to the full path and flashes', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1' })]));

  send(es, 'task', {
    event: { type: 'usage', ts: '2026-11-30T11:05:00.000Z', id: 't1' },
    task: T({ id: 't1', column: 'done', status: 'done', usage: { total: 10 } }),
    agents: {},
  });

  assert.deepEqual(idsIn(doc, 'done'), ['t1']);
  assert.equal(cardsIn(doc, 'done')[0].classList.contains('flash'), true);
});

test('a non-usage task event on a card in place still flashes', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1' })]));

  send(es, 'task', { event: { type: 'started', ts: '2026-11-30T11:05:00.000Z', id: 't1' }, task: T({ id: 't1', goal: 'Changed' }), agents: {} });

  assert.equal(cardsIn(doc, 'working')[0].classList.contains('flash'), true);
});

test('a task event for a new task inserts its card at the sorted position', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([
    T({ id: 't1', column: 'assigned', updatedAt: '2026-11-30T11:00:00.000Z' }),
    T({ id: 't2', column: 'assigned', updatedAt: '2026-11-30T10:00:00.000Z' }),
  ]));
  assert.deepEqual(idsIn(doc, 'assigned'), ['t1', 't2']);

  send(es, 'task', { task: T({ id: 't9', column: 'assigned', updatedAt: '2026-11-30T12:00:00.000Z' }) });
  assert.deepEqual(idsIn(doc, 'assigned'), ['t9', 't1', 't2']);

  send(es, 'task', { task: T({ id: 't8', column: 'assigned', updatedAt: '2026-11-30T10:30:00.000Z' }) });
  assert.deepEqual(idsIn(doc, 'assigned'), ['t9', 't1', 't8', 't2']);
  assert.equal(countsOf(doc).assigned, '4');
});

test('a task event with no valid id only refreshes the agents, leaving cards alone', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1' })], { a1: { taskId: null } }));

  send(es, 'task', { task: { column: 'done' }, agents: { a1: { taskId: 't1' } } });
  assert.equal(doc.getElementById('agents').children[0].dataset.busy, 'true', 'agents still applied');
  assert.deepEqual(idsIn(doc, 'working'), ['t1']);
  assert.deepEqual(idsIn(doc, 'done'), []);

  send(es, 'task', { task: { id: 5, column: 'done' } });
  send(es, 'task', { agents: { a1: { taskId: null } } });
  assert.deepEqual(idsIn(doc, 'working'), ['t1']);
  assert.deepEqual(idsIn(doc, 'done'), []);
  assert.equal(doc.getElementById('agents').children[0].dataset.busy, 'false', 'agents-only event applied');
});

test('a task in an unknown column is removed from the board and does not throw', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1' })]));

  assert.doesNotThrow(() => send(es, 'task', { task: T({ id: 't1', column: 'archived' }) }));
  assert.equal(doc.querySelectorAll('#board .card').length, 0);
  assert.equal(countsOf(doc).working, '0');
});

test('hostile task text appears only escaped, on both the board and the task-event paths', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  const evil = `<img src=x onerror="alert('x')"><script>alert(1)</script> & "q" javascript:alert(1)`;
  const evilAgent = '<img src=x onerror=alert(2)>';
  send(es, 'board', board([
    T({ id: 't1', goal: evil, files: ['<b onclick="x">f</b>'], result: '"><svg onload=alert(3)>', agent: evilAgent }),
  ], { [evilAgent]: { taskId: 't1' } }));

  assertNoInjectedMarkup(doc);
  const goal = cardsIn(doc, 'working')[0].querySelector('.goal');
  assert.equal(goal.textContent, evil, 'the text round-trips as plain text');
  assert.equal(goal.getAttribute('title'), evil);
  assert.equal(doc.getElementById('agents').querySelector('.agent-name').textContent, evilAgent);
  assert.equal(doc.getElementById('agents').querySelector('.agent-task').textContent, evil);

  send(es, 'task', { task: T({ id: 't2', goal: evil, column: 'done' }) });
  assertNoInjectedMarkup(doc);
  assert.equal(cardsIn(doc, 'done')[0].querySelector('.goal').textContent, evil);
});

test('"error" with a closed stream marks offline and reconnects after the retry delay', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);

  es.readyState = FakeEventSource.CLOSED;
  es.emit('error');
  assert.equal(connOf(doc).textContent, 'offline');
  assert.equal(es.closed, true);
  assert.equal(sources.length, 1, 'no reconnect before the delay');
  assert.equal(pending(RETRY_MS).length, 1);

  fire(pending(RETRY_MS)[0]);
  assert.equal(sources.length, 2);
  assert.equal(sources[1].url, '/api/stream');

  openStream(sources[1]);
  assert.equal(connOf(doc).textContent, 'live');
});

test('"error" while still connecting shows connecting and does not reconnect', async () => {
  const { doc } = await boot();
  const es = sources[0];
  es.readyState = FakeEventSource.CONNECTING;
  es.emit('error');
  assert.equal(connOf(doc).textContent, 'connecting');
  assert.equal(pending(RETRY_MS).length, 0);
  assert.equal(sources.length, 1);
});

test('"error" on an open stream leaves the connection state alone', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  es.emit('error');
  assert.equal(connOf(doc).textContent, 'live');
  assert.equal(pending(RETRY_MS).length, 0);
});

test('the periodic age tick rewrites each card age from its updatedAt', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  send(es, 'board', board([T({ id: 't1', updatedAt: fiveMinAgo })]));

  const age = doc.querySelector('#board .card .age');
  age.textContent = 'stale';
  const tick = intervals.find((t) => t.ms === AGE_MS);
  assert.ok(tick, 'updateAges runs every 15s');
  tick.fn();
  assert.equal(age.textContent, '5m');
});

test('with motion allowed, a card that changes column slides from its old spot, then settles', async () => {
  const { doc } = await boot();
  reduceMotion = false;
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1' })]));

  cardsIn(doc, 'working')[0].rect = { left: 100, top: 40 };
  send(es, 'task', { task: T({ id: 't1', column: 'done' }) });

  const moved = cardsIn(doc, 'done')[0];
  assert.equal(moved.classList.contains('moving'), true);
  assert.equal(moved.style.transition, 'transform 400ms ease');
  assert.equal(moved.style.transform, '', 'the slide ends at the natural position');

  assert.equal(pending(MOVE_FALLBACK_MS).length, 1);
  fire(pending(MOVE_FALLBACK_MS)[0]);
  assert.equal(moved.classList.contains('moving'), false);
  assert.equal(moved.style.transition, '');
});

test('with reduced motion, a column change does not animate', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1' })]));
  cardsIn(doc, 'working')[0].rect = { left: 100, top: 40 };
  send(es, 'task', { task: T({ id: 't1', column: 'done' }) });

  assert.equal(cardsIn(doc, 'done')[0].classList.contains('moving'), false);
  assert.equal(pending(MOVE_FALLBACK_MS).length, 0);
});

// ---- task details dialog --------------------------------------------------------------------

const dialogOf = (doc) => doc.getElementById('detail');
const cardById = (doc, id) => doc.querySelectorAll('#board .card').find((c) => c.dataset.id === id);
const goalIn = (doc) => dialogOf(doc).querySelector('.detail-goal').textContent;
const hashOf = () => globalThis.window.location.hash;
const setHash = (h) => { globalThis.window.location.hash = h; };
const clickEl = (el) => el.dispatch('click');
const keyOn = (el, key) => el.dispatch('keydown', { key });

// Boots with two tasks in working and a live stream, then opens the first card by click.
async function bootWithOpenTask(tasks = [T({ id: 't1', goal: 'Alpha goal' })], opts) {
  const made = await boot(opts);
  const es = sources[0];
  openStream(es);
  send(es, 'board', board(tasks));
  return made;
}

test('clicking a card opens its task in the details dialog and sets the task hash', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha goal' })]);
  const dlg = dialogOf(doc);
  assert.equal(dlg.open, false);

  clickEl(cardById(doc, 't1'));
  assert.equal(dlg.open, true);
  assert.equal(dlg.showCount, 1);
  assert.equal(goalIn(doc), 'Alpha goal');
  assert.equal(hashOf(), '#task=t1');
});

test('a click on the column chrome, not a card, does not open the dialog', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1' })]);
  clickEl(section(doc, 'working').querySelector('h2'));
  assert.equal(dialogOf(doc).open, false);
  assert.equal(hashOf(), '');
});

test('Enter and Space open a focused card and prevent the default; other keys do nothing', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha goal' })]);
  const dlg = dialogOf(doc);
  const card = cardById(doc, 't1');

  const other = keyOn(card, 'a');
  assert.equal(other.defaultPrevented, false);
  assert.equal(dlg.open, false);

  const enter = keyOn(card, 'Enter');
  assert.equal(enter.defaultPrevented, true);
  assert.equal(dlg.open, true);
  clickEl(dlg.querySelector('.detail-close'));

  const space = keyOn(card, ' ');
  assert.equal(space.defaultPrevented, true);
  assert.equal(dlg.open, true);
  assert.equal(goalIn(doc), 'Alpha goal');
});

test('the close button and a click on the backdrop close the dialog; clicks inside the body do not', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha goal' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));

  clickEl(dlg.querySelector('.detail-goal'));
  clickEl(dlg.querySelector('.detail-meta dt'));
  assert.equal(dlg.open, true, 'a click inside the body keeps the dialog open');

  clickEl(dlg.querySelector('.detail-close'));
  assert.equal(dlg.open, false, '× closes it');

  clickEl(cardById(doc, 't1'));
  dlg.dispatch('click'); // a click on the dialog element itself is the backdrop
  assert.equal(dlg.open, false, 'backdrop click closes it');
});

test('closing the dialog clears the task hash and focuses the card that was open', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));
  clickEl(dlg.querySelector('.detail-close'));
  assert.equal(hashOf(), '');
  assert.equal(cardById(doc, 't1').focused, true);

  clickEl(cardById(doc, 't1'));
  dlg.close(); // as Esc does natively
  assert.equal(hashOf(), '');
  assert.equal(dlg.open, false);
});

test('a parent button in the details opens the parent task in the same dialog', async () => {
  const { doc } = await bootWithOpenTask([
    T({ id: 't1', goal: 'Parent goal' }),
    T({ id: 't2', goal: 'Child goal', fromTask: 't1' }),
  ]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't2'));
  assert.equal(goalIn(doc), 'Child goal');

  const parent = dlg.querySelector('.detail-parent');
  assert.equal(parent.dataset.open, 't1');
  clickEl(parent);
  assert.equal(goalIn(doc), 'Parent goal');
  assert.equal(dlg.showCount, 1, 'an open dialog is not shown twice');
  assert.equal(hashOf(), '#task=t1');
});

test('a parent button whose task is not on the board leaves the dialog as it is', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't2', goal: 'Child goal', fromTask: 'gone' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't2'));
  clickEl(dlg.querySelector('.detail-parent'));
  assert.equal(dlg.open, true);
  assert.equal(goalIn(doc), 'Child goal');
  assert.equal(hashOf(), '#task=t2');
});

test('a task event re-renders the open dialog; one for another task does not', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Old goal' }), T({ id: 't9', goal: 'Other' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));
  const es = sources[0];

  send(es, 'task', { task: T({ id: 't1', goal: 'New goal', column: 'done', result: 'Shipped it' }) });
  assert.equal(dlg.open, true);
  assert.equal(goalIn(doc), 'New goal');
  assert.equal(dlg.querySelector('.detail').dataset.column, 'done');
  assert.equal(dlg.querySelector('.detail-result p').textContent, 'Shipped it');

  send(es, 'task', { task: T({ id: 't9', goal: 'Elsewhere' }) });
  assert.equal(goalIn(doc), 'New goal', 'an unrelated task does not touch the dialog');
});

test('a board event that drops the open task closes the dialog and clears the hash', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha goal' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));

  send(sources[0], 'board', board([T({ id: 't2' })]));
  assert.equal(dlg.open, false);
  assert.equal(hashOf(), '');
});

test('a hash naming a task opens it once the first board arrives, and is kept', async () => {
  const { doc } = await boot({ hash: '#task=t2' });
  const dlg = dialogOf(doc);
  const es = sources[0];
  openStream(es);
  assert.equal(dlg.open, false, 'nothing to open before the board');

  send(es, 'board', board([T({ id: 't1', goal: 'One' }), T({ id: 't2', goal: 'Two' })]));
  assert.equal(dlg.open, true);
  assert.equal(goalIn(doc), 'Two');
  assert.equal(hashOf(), '#task=t2');

  send(es, 'board', board([T({ id: 't1', goal: 'One' }), T({ id: 't2', goal: 'Two!' })]));
  assert.equal(dlg.showCount, 1, 'later boards do not reopen the dialog');
  assert.equal(goalIn(doc), 'Two!');
});

test('a hash naming an unknown task is ignored on the first board', async () => {
  const { doc } = await boot({ hash: '#task=ghost' });
  openStream(sources[0]);
  send(sources[0], 'board', board([T({ id: 't1' })]));
  assert.equal(dialogOf(doc).open, false);
});

test('hashchange opens the task it names, ids round-trip, and other hashes are ignored', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'One' }), T({ id: 'a/b c', goal: 'Slash' })]);
  const dlg = dialogOf(doc);

  setHash(`#task=${encodeURIComponent('a/b c')}`);
  fireWindow('hashchange');
  assert.equal(dlg.open, true);
  assert.equal(goalIn(doc), 'Slash');

  setHash('#other');
  fireWindow('hashchange');
  assert.equal(goalIn(doc), 'Slash', 'a non-task hash changes nothing');

  setHash('#task=ghost');
  fireWindow('hashchange');
  assert.equal(goalIn(doc), 'Slash', 'an unknown task changes nothing');

  setHash('#task=t1');
  fireWindow('hashchange');
  assert.equal(goalIn(doc), 'One');
  assert.equal(dlg.showCount, 1, 'switching tasks reuses the open dialog');
});

test('a card click sets an encoded hash, and the echo of that hash does not re-render', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 'a/b c', goal: 'Slash' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 'a/b c'));
  assert.equal(hashOf(), '#task=a%2Fb%20c');

  dlg.querySelector('.detail-goal').textContent = 'touched';
  fireWindow('hashchange');
  assert.equal(dlg.querySelector('.detail-goal').textContent, 'touched', 'same task: no re-render');
});

test('task text in the details dialog is escaped', async () => {
  const evil = `<img src=x onerror="alert('x')"><script>alert(1)</script> & "q" javascript:alert(1)`;
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: evil, result: '"><svg onload=alert(3)>' })]);
  clickEl(cardById(doc, 't1'));
  assertNoInjectedMarkup(doc);
  assert.equal(goalIn(doc), evil, 'the goal shows as plain text');
});

// ---- task details dialog: edge cases --------------------------------------------------------

test('clicking card B while card A is open swaps the body and hash without a second showModal', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha' }), T({ id: 't2', goal: 'Beta' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));
  clickEl(cardById(doc, 't2'));
  assert.equal(dlg.showCount, 1, 'the dialog is shown once');
  assert.equal(dlg.open, true);
  assert.equal(goalIn(doc), 'Beta');
  assert.equal(dlg.querySelectorAll('.detail').length, 1, 'one body, not two');
  assert.equal(hashOf(), '#task=t2');
});

test('a click or Enter/Space on a child of a card opens that card; Enter/Space are prevented there', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha' })]);
  const dlg = dialogOf(doc);

  clickEl(cardById(doc, 't1').querySelector('.goal'));
  assert.equal(dlg.open, true);
  assert.equal(hashOf(), '#task=t1');
  clickEl(dlg.querySelector('.detail-close'));

  const age = cardById(doc, 't1').querySelector('.age');
  const evt = keyOn(age, 'Enter');
  assert.equal(evt.defaultPrevented, true);
  assert.equal(dlg.open, true);
  assert.equal(goalIn(doc), 'Alpha');
});

test('Enter and Space inside the open dialog do not reopen, re-render or prevent default', async () => {
  const { doc } = await bootWithOpenTask([
    T({ id: 't1', goal: 'Alpha' }),
    T({ id: 't2', goal: 'Beta', fromTask: 't1' }),
  ]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't2'));
  const body = dlg.querySelector('.detail-goal');
  for (const key of ['Enter', ' ']) {
    assert.equal(keyOn(body, key).defaultPrevented, false, `${JSON.stringify(key)} is left to the browser`);
  }
  assert.equal(dlg.showCount, 1);
  assert.equal(dlg.open, true);
  assert.equal(goalIn(doc), 'Beta');
  assert.equal(hashOf(), '#task=t2');
});

test('malformed or wrong-case task hashes on load open nothing and do not throw', async () => {
  for (const hash of ['#task=%E0%A4%A', '#task=', '#TASK=t1', '#task', 'task=t1']) {
    const { doc } = await boot({ hash });
    openStream(sources[0]);
    send(sources[0], 'board', board([T({ id: 't1' })]));
    assert.equal(dialogOf(doc).open, false, `${JSON.stringify(hash)} opens nothing`);
  }
});

test('hashchange to a malformed or wrong-case hash leaves the open dialog as it is', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha' }), T({ id: 't2', goal: 'Beta' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));
  for (const h of ['#task=%E0%A4%A', '#task=', '#TASK=t2']) {
    setHash(h);
    fireWindow('hashchange');
    assert.equal(goalIn(doc), 'Alpha', `${JSON.stringify(h)} changes nothing`);
  }
  assert.equal(dlg.open, true);
  assert.equal(dlg.showCount, 1);
});

test('task ids with #, &, %, spaces, unicode, quotes and markup round-trip through the hash', async () => {
  const id = `a#b&c%d e/é"'<script>x</script>`;
  const { doc } = await bootWithOpenTask([T({ id, goal: 'Odd' }), T({ id: 'plain', goal: 'Plain' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, id));
  assert.equal(hashOf(), `#task=${encodeURIComponent(id)}`);
  assert.equal(goalIn(doc), 'Odd');
  assertNoInjectedMarkup(doc);

  clickEl(dlg.querySelector('.detail-close'));
  setHash(`#task=${encodeURIComponent(id)}`);
  fireWindow('hashchange');
  assert.equal(dlg.open, true, 'the encoded hash reopens it');
  assert.equal(goalIn(doc), 'Odd');
  assert.equal(dlg.showCount, 2);
});

test('closing and reopening the same card shows it again and sets the hash again', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));
  dlg.close();
  assert.equal(hashOf(), '');
  clickEl(cardById(doc, 't1'));
  assert.equal(dlg.open, true);
  assert.equal(dlg.showCount, 2);
  assert.equal(hashOf(), '#task=t1');
});

test('a reconnect keeps the open dialog open and re-renders it from the new board', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Old' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));
  const es = sources[0];

  es.readyState = FakeEventSource.CLOSED;
  es.emit('error');
  const retry = pending(RETRY_MS);
  assert.equal(retry.length, 1, 'one reconnect is scheduled');
  fire(retry[0]);
  assert.equal(sources.length, 2, 'a new stream is opened');

  const es2 = sources[1];
  openStream(es2);
  send(es2, 'board', board([T({ id: 't1', goal: 'New' })]));
  assert.equal(dlg.open, true, 'still open after reconnect');
  assert.equal(dlg.showCount, 1);
  assert.equal(goalIn(doc), 'New');
  assert.equal(hashOf(), '#task=t1');
});

test('a task event before the first board opens nothing; the hash opens the task on the board', async () => {
  const { doc } = await boot({ hash: '#task=t2' });
  const dlg = dialogOf(doc);
  const es = sources[0];
  openStream(es);
  send(es, 'task', { task: T({ id: 't2', goal: 'Early' }) });
  assert.equal(dlg.open, false);

  send(es, 'board', board([T({ id: 't1', goal: 'One' }), T({ id: 't2', goal: 'Two' })]));
  assert.equal(dlg.open, true);
  assert.equal(goalIn(doc), 'Two', 'the board version is shown');
  assert.equal(hashOf(), '#task=t2');
});

test('a task moving column while open keeps the dialog, its hash, its focus and shows the error', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha', column: 'working' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));
  send(sources[0], 'task', {
    task: T({ id: 't1', goal: 'Alpha', column: 'blocked', status: 'blocked', error: 'stuck' }),
  });
  assert.equal(dlg.open, true);
  assert.equal(hashOf(), '#task=t1');
  assert.equal(dlg.querySelector('.detail').dataset.column, 'blocked');
  assert.equal(cardById(doc, 't1').dataset.column, 'blocked');
  assert.equal(dlg.querySelector('.detail-result h3').textContent, 'Error');
  assert.equal(cardById(doc, 't1').focused, false, 'focus is not moved while the dialog stays open');
});

test('after its card is removed, the task reopens neither from its stale hash nor from a later task event', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha' }), T({ id: 't2' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));
  send(sources[0], 'board', board([T({ id: 't2' })]));
  assert.equal(dlg.open, false);
  assert.equal(hashOf(), '');

  setHash('#task=t1');
  fireWindow('hashchange');
  assert.equal(dlg.open, false, 'an unknown task does not open');

  send(sources[0], 'task', { task: T({ id: 't1', goal: 'Back' }) });
  assert.equal(dlg.open, false, 'a task event does not reopen the dialog');
});

test('a task event with bad JSON or no task object leaves the open dialog alone', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));
  const es = sources[0];
  dlg.querySelector('.detail-goal').textContent = 'touched';

  send(es, 'task', '{"task": {"id": ');
  send(es, 'task', 'null');
  send(es, 'task', { task: null });
  send(es, 'task', { task: 'not-an-object' });
  assert.equal(dlg.open, true);
  assert.equal(dlg.querySelector('.detail-goal').textContent, 'touched', 'no re-render');
  assert.equal(hashOf(), '#task=t1');
});

test('hash cleared to empty (Back) closes the open dialog', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', goal: 'Alpha' })]);
  const dlg = dialogOf(doc);
  clickEl(cardById(doc, 't1'));
  setHash('');
  fireWindow('hashchange');
  assert.equal(dlg.open, false);
});

test('the ages in the open dialog refresh on the 15s tick', async () => {
  const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  const { doc } = await bootWithOpenTask([
    T({ id: 't1', history: [{ column: 'working', ts: fiveMinAgo }] }),
  ]);
  clickEl(cardById(doc, 't1'));
  const time = dialogOf(doc).querySelector('.detail-history time');
  assert.equal(time.textContent, '5m');

  time.textContent = 'stale';
  const tick = intervals.find((t) => t.ms === AGE_MS);
  assert.ok(tick, 'updateAges runs every 15s');
  tick.fn();
  assert.equal(time.textContent, '5m');
});

test('a 15s tick keeps focus in the open dialog: the focused control is not re-rendered', async () => {
  const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  const { doc } = await bootWithOpenTask([
    T({ id: 't1', history: [{ column: 'working', ts: fiveMinAgo }] }),
  ]);
  clickEl(cardById(doc, 't1'));
  const dlg = dialogOf(doc);
  const btn = dlg.querySelector('.detail-close');
  btn.focus();

  intervals.find((t) => t.ms === AGE_MS).fn();
  assert.equal(dlg.querySelector('.detail-close'), btn, 'the same control is still in the dialog');
  assert.equal(btn.focused, true, 'focus stays on the control');
  assert.equal(dlg.querySelector('.detail-history time').textContent, '5m');
});

// ---- task details dialog: focus during live updates and return on close ---------------------

const USAGE = (task) => ({
  event: { type: 'usage', ts: '2026-11-30T11:05:00.000Z', id: task.id },
  task,
  agents: {},
});

test('a usage event that leaves the dialog output unchanged does not re-render the dialog body', async () => {
  const task = T({ id: 't1', goal: 'Alpha goal', fromTask: 't0' });
  const { doc } = await bootWithOpenTask([task]);
  clickEl(cardById(doc, 't1'));
  const dlg = dialogOf(doc);
  const detail = dlg.querySelector('.detail');
  const btn = dlg.querySelector('.detail-parent');
  btn.focus();

  send(sources[0], 'task', USAGE(task));

  assert.equal(dlg.querySelector('.detail'), detail, 'the dialog body was not written again');
  assert.equal(doc.activeElement, btn, 'focus stays on the same control');
});

test('a change in the dialog output keeps focus on the matching control', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', fromTask: 't0' })]);
  clickEl(cardById(doc, 't1'));
  const dlg = dialogOf(doc);
  const parent = dlg.querySelector('.detail-parent');
  parent.focus();

  send(sources[0], 'task', USAGE(T({ id: 't1', fromTask: 't0', usage: { total: 1500, input: 1000, output: 500 } })));

  const after = dlg.querySelector('.detail-parent');
  assert.notEqual(after, parent, 'the dialog was re-rendered');
  assert.match(dlg.textContent, /Tokens1,500/, 'the new token count is shown');
  assert.equal(doc.activeElement, after, 'focus moved to the new parent button');
});

test('when the focused control is gone after a change, focus goes to the close button', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1', fromTask: 't0' })]);
  clickEl(cardById(doc, 't1'));
  const dlg = dialogOf(doc);
  dlg.querySelector('.detail-parent').focus();

  // No parent now: the button's data-open is empty, so no control matches it.
  send(sources[0], 'task', USAGE(T({ id: 't1', fromTask: null, usage: { total: 10, input: 5, output: 5 } })));

  assert.equal(doc.activeElement, dlg.querySelector('.detail-close'));
});

test('closing a dialog opened from a plan row focuses that row button', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't1' })]);
  const row = doc.createElement('button');
  row.classList.add('plan-root');
  row.dataset.open = 't1';
  doc.getElementById('plan').insertBefore(row, null);

  row.focus();
  clickEl(row);
  const dlg = dialogOf(doc);
  assert.equal(dlg.open, true);
  clickEl(dlg.querySelector('.detail-close'));

  assert.equal(doc.activeElement, row, 'focus returns to the plan row');
  assert.equal(cardById(doc, 't1').focused, false, 'the card is not focused');
});

test('when the opener was removed, closing focuses the task card', async () => {
  // t1 has a parent, so the plan itself has no row for it: the removed row is the only one.
  const { doc } = await bootWithOpenTask([T({ id: 't0' }), T({ id: 't1', fromTask: 't0' })]);
  const row = doc.createElement('button');
  row.classList.add('plan-root');
  row.dataset.open = 't1';
  doc.getElementById('plan').insertBefore(row, null);

  row.focus();
  clickEl(row);
  row.remove();
  const dlg = dialogOf(doc);
  clickEl(dlg.querySelector('.detail-close'));

  assert.equal(doc.activeElement, cardById(doc, 't1'));
});

test('opening another task from the open dialog keeps the first opener for the close', async () => {
  const { doc } = await bootWithOpenTask([
    T({ id: 't1', goal: 'Parent goal' }),
    T({ id: 't2', goal: 'Child goal', fromTask: 't1' }),
  ]);
  const card = cardById(doc, 't2');
  card.focus();
  clickEl(card);
  const dlg = dialogOf(doc);
  const parent = dlg.querySelector('.detail-parent');
  parent.focus();
  clickEl(parent);
  assert.equal(goalIn(doc), 'Parent goal');

  clickEl(dlg.querySelector('.detail-close'));
  assert.equal(doc.activeElement, cardById(doc, 't2'), 'focus returns to the card that opened the dialog');
});

// ---- plan row opener: the plan re-renders on live updates, so the row is looked up again -------

const planRow = (doc, key) => [...doc.getElementById('plan').querySelectorAll('.plan-root')]
  .find((el) => el.dataset.open === key) ?? null;

test('closing a dialog opened from a plan row focuses the new row after the plan re-rendered', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't0' }), T({ id: 't1' })]);
  const oldRow = planRow(doc, 't1');
  assert.ok(oldRow, 'the plan rendered a root row for t1');
  oldRow.focus();
  clickEl(oldRow);
  const dlg = dialogOf(doc);

  // A token usage event re-renders the plan panel, replacing the row the dialog was opened from.
  send(sources[0], 'task', USAGE(T({ id: 't1', usage: { total: 900, input: 600, output: 300 } })));
  assert.equal(oldRow.isConnected, false, 'the opener row was replaced');
  const newRow = planRow(doc, 't1');
  assert.notEqual(newRow, oldRow, 'the plan was re-rendered');

  clickEl(dlg.querySelector('.detail-close'));
  assert.equal(doc.activeElement, newRow, 'focus goes to the new row with the same data-open');
  assert.equal(cardById(doc, 't1').focused, false, 'the card is not focused');
});

test('closing a dialog whose plan row is gone from the plan focuses the task card', async () => {
  const { doc } = await bootWithOpenTask([T({ id: 't0' }), T({ id: 't1' })]);
  const row = planRow(doc, 't1');
  row.focus();
  clickEl(row);
  const dlg = dialogOf(doc);

  // t1 now has a parent on the board, so it is no longer a plan root.
  send(sources[0], 'task', USAGE(T({ id: 't1', fromTask: 't0', usage: { total: 900, input: 600, output: 300 } })));
  assert.equal(planRow(doc, 't1'), null, 't1 is no longer a plan root');

  clickEl(dlg.querySelector('.detail-close'));
  assert.equal(doc.activeElement, cardById(doc, 't1'), 'focus falls back to the card');
});

// ---- tabs and the Tokens view ---------------------------------------------------------------

// A fake localStorage: getItem returns null for a missing key, as the real one does.
const fakeStore = (init = {}) => {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    get: (k) => m.get(k),
  };
};

const tabEl = (doc, id) => doc.getElementById(id);
const selectedTab = (doc) => doc.querySelectorAll('[role="tab"]')
  .filter((t) => t.getAttribute('aria-selected') === 'true')
  .map((t) => t.getAttribute('id'));
const panelHidden = (doc, id) => doc.getElementById(id).hidden;
const USAGE_OF = (input, output) => ({ input, cacheWrite: 0, cacheRead: 0, output });

test('the Kanban tab is selected by default: its panel shows, the others are hidden', async () => {
  const { doc } = await boot();
  assert.deepEqual(selectedTab(doc), ['tab-board']);
  assert.equal(tabEl(doc, 'tab-board').getAttribute('tabindex'), '0');
  assert.equal(tabEl(doc, 'tab-plan').getAttribute('tabindex'), '-1');
  assert.equal(panelHidden(doc, 'view-board'), false);
  assert.equal(panelHidden(doc, 'view-plan'), true);
  assert.equal(panelHidden(doc, 'view-tokens'), true);
});

test('a stored tab id restores that tab on boot, without a click', async () => {
  const store = fakeStore({ 'kanban.tab': 'tab-tokens' });
  const { doc } = await boot({ storage: () => store });
  assert.deepEqual(selectedTab(doc), ['tab-tokens']);
  assert.equal(panelHidden(doc, 'view-tokens'), false);
  assert.equal(panelHidden(doc, 'view-board'), true);
});

test('an unknown stored tab id falls back to the Kanban tab', async () => {
  const store = fakeStore({ 'kanban.tab': 'tab-nope' });
  const { doc } = await boot({ storage: () => store });
  assert.deepEqual(selectedTab(doc), ['tab-board']);
});

test('clicking a tab shows its panel and stores its id', async () => {
  const store = fakeStore();
  const { doc } = await boot({ storage: () => store });
  tabEl(doc, 'tab-tokens').dispatch('click');
  assert.deepEqual(selectedTab(doc), ['tab-tokens']);
  assert.equal(panelHidden(doc, 'view-tokens'), false);
  assert.equal(panelHidden(doc, 'view-board'), true);
  assert.equal(store.get('kanban.tab'), 'tab-tokens');
});

test('a localStorage getter that throws does not stop the page booting', async () => {
  const { doc } = await boot({
    storage: () => { throw new Error('storage blocked'); },
  });
  assert.equal(sources.length, 1, 'the stream still opens');
  assert.deepEqual(selectedTab(doc), ['tab-board']);
  assert.equal(connOf(doc).textContent, 'connecting');
  tabEl(doc, 'tab-tokens').dispatch('click');
  assert.deepEqual(selectedTab(doc), ['tab-tokens'], 'tabs still switch without storage');
});

test('a board event renders the tokens table: an agent row with its role, and the All agents total', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([
    T({ id: 't1', agent: 'a1', role: 'backend-agent', column: 'working', usage: USAGE_OF(1000, 500) }),
    T({ id: 't2', agent: 'a2', role: 'frontend-agent', column: 'done', usage: USAGE_OF(200, 100) }),
    T({ id: 't3', agent: 'a3', role: 'qa-agent', column: 'done', usage: null }),
  ], { a1: { taskId: 't1' }, a2: { taskId: null }, a3: { taskId: null } }));

  const body = doc.querySelector('#tokens .tokens-body');
  assert.ok(body.querySelector('table.tok-table'), 'the table is rendered');
  assert.ok(body.querySelector('tbody tr[data-agent="a1"]'), 'a1 has a row');
  assert.ok(body.querySelector('tbody tr[data-agent="a2"]'), 'a2 has a row');
  assert.equal(body.querySelector('tr[data-agent="a1"] .role').textContent, 'backend-agent');
  assert.equal(body.querySelectorAll('tr[data-agent="a3"]').length, 0, 'an agent with no tokens has no row');
  assert.match(body.querySelector('tfoot').textContent, /All agents/);
});

test('with no usage yet, the tokens body says so and the Total card reads zero', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1', usage: null })], { a1: { taskId: 't1' } }));

  assert.equal(doc.querySelector('#tokens .tokens-body .tok-empty').textContent, 'No token usage yet');
  assert.equal(doc.querySelector('#tokens .tok-card[data-kind="total"] .tok-value').textContent, '0');
});

test('a usage task event updates the Total card and the table without a board reload', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1', agent: 'a1', column: 'working', usage: USAGE_OF(1000, 500) })],
    { a1: { taskId: 't1' } }));
  const total = () => doc.querySelector('#tokens .tok-card[data-kind="total"] .tok-value').textContent;
  assert.equal(total(), '1.5k');

  send(es, 'task', {
    event: { type: 'usage', ts: '2026-11-30T11:05:00.000Z', id: 't1' },
    task: T({ id: 't1', agent: 'a1', column: 'working', usage: USAGE_OF(1000, 600) }),
    agents: { a1: { taskId: 't1' } },
  });
  assert.equal(total(), '1.6k');
  assert.equal(doc.querySelector('#tokens tr[data-agent="a1"] .num').textContent, '1');
});

test('a usage task event updates the All agents total row as well as the Total card', async () => {
  const { doc } = await boot();
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1', agent: 'a1', column: 'working', usage: USAGE_OF(1000, 500) })],
    { a1: { taskId: 't1' } }));
  send(es, 'task', {
    event: { type: 'usage', ts: '2026-11-30T11:05:00.000Z', id: 't1' },
    task: T({ id: 't1', agent: 'a1', column: 'working', usage: USAGE_OF(1000, 600) }),
    agents: { a1: { taskId: 't1' } },
  });
  // Num cells in the foot: Tasks, Input, Cache write, Cache read, Output, Total, From cache.
  const totalCell = doc.querySelectorAll('#tokens .tokens-body tfoot td.num')[5];
  assert.equal(totalCell.textContent, '1,600', 'the All agents Total cell follows the usage');
});

test('closing a dialog whose card is in the hidden Kanban panel selects the Kanban tab, then focuses the card', async () => {
  const store = fakeStore();
  const { doc } = await boot({ storage: () => store });
  const es = sources[0];
  openStream(es);
  send(es, 'board', board([T({ id: 't1', goal: 'Open me', column: 'working' })], { a1: { taskId: 't1' } }));

  const card = doc.querySelector('#board .card[data-id="t1"]');
  card.focus();
  card.dispatch('keydown', { key: 'Enter' });
  assert.equal(doc.getElementById('detail').open, true, 'the dialog opened from the card');

  tabEl(doc, 'tab-tokens').dispatch('click'); // the user switches view while the dialog is open
  assert.equal(panelHidden(doc, 'view-board'), true);

  doc.getElementById('detail').close();
  assert.deepEqual(selectedTab(doc), ['tab-board'], 'the Kanban tab is selected again');
  assert.equal(panelHidden(doc, 'view-board'), false);
  assert.equal(store.get('kanban.tab'), 'tab-board');
  assert.equal(doc.activeElement, card, 'focus lands on the card');
});
