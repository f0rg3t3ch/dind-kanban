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
  set innerHTML(html) { this.kids = []; parseInto(this, String(html)); }

  getAttribute(n) { return this.attrs.has(n) ? this.attrs.get(n) : null; }
  getBoundingClientRect() { return this.rect ?? { left: 0, top: 0 }; }

  remove() {
    if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this);
    this.parent = null;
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

  dispatch(type) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ type }); }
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

const FIXTURE = `<span id="conn"></span><div id="agents"></div>
<div id="network"><div class="net-wrap"></div></div>
<main id="board">${COLUMNS.map((c) => `<section class="column" data-column="${c}">`
  + `<h2>${c}</h2><span class="count">0</span><div class="cards"></div></section>`).join('')}</main>`;

function makeDocument() {
  const root = new FakeEl('#document');
  parseInto(root, FIXTURE);
  return {
    title: '',
    getElementById: (id) => root.querySelector(`#${id}`),
    querySelector: (s) => root.querySelector(s),
    querySelectorAll: (s) => root.querySelectorAll(s),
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

globalThis.window = {
  matchMedia: () => ({ get matches() { return reduceMotion; } }),
};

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
async function boot() {
  timers = [];
  intervals = [];
  sources = [];
  reduceMotion = true;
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

