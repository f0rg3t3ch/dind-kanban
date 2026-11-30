// Edge cases and a seeded fuzz for renderDetail (web/render.mjs). Assertions are on the returned
// HTML strings. Known bugs are marked with { todo: 'BUG: ...' } so they show up without failing npm test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderDetail } from '../web/render.mjs';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const base = { id: 't1', goal: 'Goal', column: 'done', updatedAt: '2026-11-30T11:00:00Z' };

// ---- helpers ------------------------------------------------------------------------------------

const unescapeHtml = (s) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// Same tag and attribute grammar as web.static.test.mjs.
const TAG = /<(\/?)([a-zA-Z][\w:-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>=`]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+)))?/g;

const attrsOf = (tagAttrs) => [...tagAttrs.matchAll(ATTR)].map((a) => ({
  name: a[1],
  value: unescapeHtml(a[2] ?? a[3] ?? a[4] ?? ''),
}));

// Every '<' and '>' must belong to a well-formed tag; no raw quotes or '&' outside entities in text;
// tags balance; no event-handler attributes; exactly one id="detail-title".
function assertSafeDetail(out, label) {
  const tags = [...out.matchAll(TAG)];
  assert.equal((out.match(/</g) ?? []).length, tags.length, `${label}: stray '<'`);
  assert.equal((out.match(/>/g) ?? []).length, tags.length, `${label}: stray '>'`);

  const text = out.replace(TAG, '');
  assert.doesNotMatch(text, /["'<>]/, `${label}: raw quote or angle bracket in text`);
  assert.doesNotMatch(out, /&(?!(?:amp|lt|gt|quot|#39);)/, `${label}: bare '&'`);

  const stack = [];
  let titles = 0;
  for (const t of tags) {
    const [whole, close, name, attrs] = t;
    if (close) {
      assert.equal(stack.pop(), name, `${label}: unbalanced </${name}> in ${whole.slice(0, 80)}`);
      continue;
    }
    for (const a of attrsOf(attrs)) {
      assert.doesNotMatch(a.name, /^on/i, `${label}: event handler ${a.name}`);
      if (a.name === 'id' && a.value === 'detail-title') titles++;
    }
    if (!t[4]) stack.push(name); // self-closing tags leave the stack alone
  }
  assert.deepEqual(stack, [], `${label}: unclosed tags ${stack.join(',')}`);
  assert.equal(titles, 1, `${label}: expected exactly one id="detail-title", got ${titles}`);
}

// Decoded text of the first element matching open-tag regex `re` (group 1 = inner HTML).
const innerOf = (out, re) => {
  const m = out.match(re);
  assert.ok(m, `missing ${re}`);
  return unescapeHtml(m[1]);
};

// ---- seeded fuzz --------------------------------------------------------------------------------

// Mulberry32: small seeded PRNG so every run sees the same inputs.
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FRAGMENTS = [
  '<', '>', '"', "'", '&', '`', '</script>', '<script>alert(1)</script>', '<svg onload=alert(1)>',
  'javascript:alert(1)', '"><img src=x onerror=alert(1)>', "' onmouseover='x", '&lt;b&gt;',
  '‮', 'é', '漢字', '😀', 'x y', ' onload=', '=', '/', '\\', '\n', '\t',
];

function makeFuzz(seed) {
  const rnd = prng(seed);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const str = () => {
    const n = 1 + Math.floor(rnd() * 4);
    let s = '';
    for (let i = 0; i < n; i++) {
      s += rnd() < 0.5 ? pick(FRAGMENTS) : Math.floor(rnd() * 1e6).toString(36);
    }
    return s;
  };
  const maybe = (p, fn) => (rnd() < p ? fn() : undefined);
  const iso = () => (rnd() < 0.8
    ? new Date(1.8e12 + Math.floor(rnd() * 1e9)).toISOString()
    : str());
  const entry = () => {
    const roll = rnd();
    if (roll < 0.1) return null;
    if (roll < 0.2) return str();
    if (roll < 0.3) return { ts: iso() }; // no column
    return { column: pick(['assigned', 'working', 'done', 'blocked', 'cancelled', str()]), ts: iso() };
  };
  const task = () => ({
    id: str(),
    agent: str(),
    role: str(),
    repo: str(),
    goal: str(),
    check: maybe(0.5, str),
    from: maybe(0.5, str),
    fromTask: maybe(0.4, str),
    column: pick(['assigned', 'working', 'done', 'blocked', 'cancelled', str()]),
    result: maybe(0.5, str),
    error: maybe(0.3, str),
    open: maybe(0.4, str),
    files: maybe(0.5, () => [str(), str()]),
    history: maybe(0.6, () => Array.from({ length: Math.floor(rnd() * 4) }, entry)),
    updatedAt: iso(),
  });
  return { rnd, task, str };
}

const N = 500;

test('fuzz renderDetail: 500 seeded tasks produce safe, balanced markup with one detail-title', () => {
  const f = makeFuzz(0x5eed4);
  for (let i = 0; i < N; i++) {
    const t = f.task();
    const out = renderDetail(t, 1.8e12 + i * 1000);
    assertSafeDetail(out, `renderDetail #${i}`);
  }
});

test('fuzz renderDetail: null, undefined and primitive tasks do not throw', () => {
  const f = makeFuzz(0x5eed5);
  const inputs = [null, undefined, 0, '', 'str', [], true];
  for (let i = 0; i < 50; i++) inputs.push(f.task());
  for (const [i, t] of inputs.entries()) {
    const out = renderDetail(t, NOW);
    assertSafeDetail(out, `renderDetail input #${i}`);
  }
});

// ---- targeted edge cases ------------------------------------------------------------------------

test('renderDetail: javascript: and quotes in fromTask survive round-trip through data-open', () => {
  const fromTask = `javascript:alert("1")'<b>&amp;`;
  const out = renderDetail({ ...base, fromTask }, NOW);
  assertSafeDetail(out, 'fromTask payload');
  const m = out.match(/<button type="button" class="detail-parent" data-open="([^"]*)">([\s\S]*?)<\/button>/);
  assert.ok(m, 'parent button missing');
  assert.equal(unescapeHtml(m[1]), fromTask, 'data-open decodes to the original id');
  assert.equal(unescapeHtml(m[2]), fromTask, 'button text decodes to the original id');
  assert.doesNotMatch(out, /\shref=/, 'no href: the parent is a button, not a link');
});

test('renderDetail: a 20k-char goal is rendered in full', () => {
  const goal = 'abcdefghij'.repeat(2000);
  const out = renderDetail({ ...base, goal }, NOW);
  assertSafeDetail(out, '20k goal');
  assert.equal(innerOf(out, /<h2 id="detail-title" class="detail-goal">([\s\S]*?)<\/h2>/), goal);
});

test('renderDetail: unicode, RTL override, emoji and newlines are kept verbatim', () => {
  const goal = 'שלום ‮RTL‬ 漢字 😀 é';
  const result = 'line1\nline2\r\n\tindented';
  const out = renderDetail({ ...base, goal, result }, NOW);
  assertSafeDetail(out, 'unicode');
  assert.equal(innerOf(out, /<h2 id="detail-title" class="detail-goal">([\s\S]*?)<\/h2>/), goal);
  assert.equal(innerOf(out, /<section class="detail-result"><h3>Result<\/h3><p>([\s\S]*?)<\/p>/), result);
});

test('renderDetail: 100-entry history keeps the input order and count', () => {
  const cols = ['assigned', 'working', 'done', 'blocked', 'cancelled'];
  const history = Array.from({ length: 100 }, (_, i) => ({
    column: cols[i % cols.length],
    ts: new Date(Date.parse('2026-11-30T00:00:00Z') + i * 60000).toISOString(),
  }));
  const out = renderDetail({ ...base, history }, NOW);
  assertSafeDetail(out, '100 history');
  const seen = [...out.matchAll(/<li data-column="([^"]*)">/g)].map((m) => m[1]);
  assert.deepEqual(seen, history.map((h) => h.column));
});

test('renderDetail: an unknown column is shown and cannot inject attributes', () => {
  const column = 'weird" onmouseover="alert(1)';
  const out = renderDetail({ ...base, column, history: [{ column, ts: '2026-11-30T11:59:00Z' }] }, NOW);
  assertSafeDetail(out, 'unknown column');
  const root = out.match(/<div class="detail" data-column="([^"]*)">/);
  assert.ok(root, 'root .detail keeps its data-column');
  assert.equal(unescapeHtml(root[1]), column);
});

test('renderDetail: bad, future and missing timestamps give safe ages', () => {
  const history = [
    { column: 'done', ts: 'nope' },
    { column: 'done', ts: '2030-01-01T00:00:00Z' },
    { column: 'done' },
  ];
  const out = renderDetail({ ...base, history }, NOW);
  assertSafeDetail(out, 'timestamps');
  const times = [...out.matchAll(/<time datetime="([^"]*)">([^<]*)<\/time>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(times, [['nope', ''], ['2030-01-01T00:00:00Z', '0s'], ['', '']]);
});

test('renderDetail: a missing nowMs leaves history ages empty but still renders the entries', () => {
  const out = renderDetail({ ...base, history: [{ column: 'done', ts: '2026-11-30T11:59:00Z' }] });
  assertSafeDetail(out, 'no nowMs');
  assert.match(out, /<li data-column="done">done <time datetime="2026-11-30T11:59:00Z"><\/time><\/li>/);
});

test('renderDetail: history mixes valid entries with junk, and the valid ones still render', () => {
  const out = renderDetail({
    ...base,
    history: [null, 'x', { column: 'done', ts: '2026-11-30T11:59:00Z' }, {}],
  }, NOW);
  assertSafeDetail(out, 'mixed history');
  assert.match(out, /<li data-column="done">done <time datetime="2026-11-30T11:59:00Z">1m<\/time><\/li>/);
});

test('renderDetail: history null/string/no-column entries are skipped', { todo: 'BUG: web/render.mjs:88-90 null, string and column-less history entries render as empty <li>' }, () => {
  const out = renderDetail({
    ...base,
    history: [null, 'x', { column: 'done', ts: '2026-11-30T11:59:00Z' }, {}],
  }, NOW);
  const items = [...out.matchAll(/<li data-column="([^"]*)">/g)].map((m) => m[1]);
  assert.deepEqual(items, ['done']);
});

test('renderDetail: null entries in files are skipped', { todo: 'BUG: web/render.mjs:66 a null file renders an empty <li></li>' }, () => {
  const out = renderDetail({ ...base, files: [null, 'a.js'] }, NOW);
  assert.equal((out.match(/<li>/g) ?? []).length, 1);
  assert.match(out, /<ul class="files"><li>a\.js<\/li><\/ul>/);
});

test('renderDetail: files with null still render the valid file', () => {
  const out = renderDetail({ ...base, files: [null, 'a.js'] }, NOW);
  assertSafeDetail(out, 'null file');
  assert.match(out, /<li>a\.js<\/li>/);
});

test('renderDetail: result "" with an error shows the error', () => {
  const out = renderDetail({ ...base, result: '', error: 'boom' }, NOW);
  assertSafeDetail(out, 'empty result');
  assert.match(out, /<section class="detail-result"><h3>Error<\/h3><p>boom<\/p><\/section>/);
});

test('renderDetail: open 0 is rendered as text', () => {
  const out = renderDetail({ ...base, open: 0 }, NOW);
  assertSafeDetail(out, 'open 0');
  assert.match(out, /<section class="detail-open"><h3>Open<\/h3><p>0<\/p><\/section>/);
});

test('renderDetail: open false has no Open section', { todo: 'BUG: web/render.mjs:82 open:false renders an Open section containing "false"' }, () => {
  const out = renderDetail({ ...base, open: false }, NOW);
  assert.doesNotMatch(out, /detail-open/);
});

test('renderDetail: missing and null task fields render only the title, root and empty ages', () => {
  const out = renderDetail({}, NOW);
  assertSafeDetail(out, 'empty object');
  assert.equal(out, '<div class="detail" data-column=""><h2 id="detail-title" class="detail-goal"></h2></div>');
  assert.equal(renderDetail(undefined, NOW), out);
  assert.equal(renderDetail(null, NOW), out);
});

test('renderDetail: null for every optional field renders the same as missing', () => {
  const nulls = Object.fromEntries(['check', 'from', 'fromTask', 'result', 'error', 'open', 'files', 'history']
    .map((k) => [k, null]));
  assert.equal(renderDetail({ ...base, ...nulls }, NOW), renderDetail(base, NOW));
});
