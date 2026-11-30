// Static checks on web/index.html, web/style.css and web/favicon.svg, plus a seeded XSS fuzz of the
// pure renderers (renderCard, renderAgent, renderNetwork). Files are read with fs and parsed with
// regexes; no dependencies.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { renderCard, renderAgent, renderDetail } from '../web/render.mjs';
import { renderNetwork } from '../web/network.mjs';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const read = (f) => readFileSync(path.join(WEB, f), 'utf8');

const html = read('index.html');
const htmlNoComments = html.replace(/<!--[\s\S]*?-->/g, '');
const css = read('style.css');
const favicon = read('favicon.svg');
const appJs = read('app.js');

// ---------- index.html ----------

test('index.html: <html> has a lang attribute', () => {
  assert.match(htmlNoComments, /<html\b[^>]*\slang="[a-zA-Z-]+"/);
});

test('index.html: exactly one <h1>', () => {
  assert.equal((htmlNoComments.match(/<h1\b/g) ?? []).length, 1);
});

test('index.html: has a <main> element', () => {
  assert.match(htmlNoComments, /<main\b/);
});

test('index.html: the only script is <script type="module" src="app.js"> with no inline body', () => {
  const scripts = [...htmlNoComments.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1, 'expected exactly one <script> element');
  const [, attrs, body] = scripts[0];
  assert.match(attrs, /\btype="module"/);
  assert.match(attrs, /\bsrc="app\.js"/);
  assert.equal(body.trim(), '', 'inline script body is not allowed (CSP default-src self)');
});

test('index.html: no inline style= attributes (CSP)', () => {
  assert.doesNotMatch(htmlNoComments, /\sstyle\s*=/i);
});

test('index.html: no on*= event handler attributes (CSP)', () => {
  assert.doesNotMatch(htmlNoComments, /\son[a-z]+\s*=/i);
});

test('index.html: every local href/src points at an existing file in web/', () => {
  const refs = [...htmlNoComments.matchAll(/\b(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length > 0, 'expected at least one local reference');
  for (const ref of refs) {
    if (/^(https?:|\/\/|data:|mailto:|#)/i.test(ref)) continue;
    assert.ok(!path.isAbsolute(ref) && !ref.startsWith('/'), `absolute reference: ${ref}`);
    assert.ok(existsSync(path.join(WEB, ref)), `missing local file: web/${ref}`);
  }
});

test('index.html: every id that app.js looks up by getElementById exists', () => {
  const ids = [...appJs.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(ids.length > 0);
  for (const id of ids) {
    assert.ok(new RegExp(`\\sid="${id}"`).test(htmlNoComments), `missing id="${id}"`);
  }
});

test('index.html: #network .net-wrap exists inside #network', () => {
  const m = htmlNoComments.match(/<section\b[^>]*\sid="network"[^>]*>([\s\S]*?)<\/section>/);
  assert.ok(m, 'missing #network section');
  assert.match(m[1], /<div\b[^>]*class="net-wrap"/);
});

test('index.html: #board has a section.column[data-column] for each of the 5 columns, with .count and .cards', () => {
  const columns = ['assigned', 'working', 'done', 'blocked', 'cancelled'];
  assert.match(htmlNoComments, /<main\b[^>]*\sid="board"/);
  for (const col of columns) {
    const m = htmlNoComments.match(
      new RegExp(`<section\\b[^>]*class="column"[^>]*data-column="${col}"[^>]*>([\\s\\S]*?)</section>`),
    );
    assert.ok(m, `missing section.column[data-column="${col}"]`);
    assert.match(m[1], /class="count"/, `column ${col} has no .count`);
    assert.match(m[1], /class="cards"/, `column ${col} has no .cards`);
  }
});

test('index.html: #conn announces changes (aria-live or role=status)', () => {
  const m = htmlNoComments.match(/<span\b[^>]*\sid="conn"[^>]*>/);
  assert.ok(m, 'missing #conn');
  assert.ok(/\saria-live=/.test(m[0]) || /\srole="status"/.test(m[0]), m[0]);
});

// ---------- style.css ----------

test('style.css: no url() pointing at a remote host', () => {
  assert.doesNotMatch(css, /url\(\s*['"]?(https?:)?\/\//i);
});

test('style.css: no @import of a remote host', () => {
  assert.doesNotMatch(css, /@import\s+(url\(\s*)?['"]?(https?:)?\/\//i);
});

test('style.css: has a prefers-reduced-motion block', () => {
  assert.match(css, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
});

// The @media (prefers-reduced-motion: reduce) block, brace-matched. '' if missing.
function reducedMotionBlock(source) {
  const start = source.search(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
  if (start < 0) return '';
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(open + 1, i);
  }
  return '';
}

test('style.css: the reduced-motion block covers .detail-dialog', () => {
  const block = reducedMotionBlock(css);
  assert.ok(block.length > 0, 'no reduced-motion block');
  assert.match(block, /\.detail-dialog\b/);
});

test('style.css: every .detail* class renderDetail emits has a CSS rule', () => {
  const fixture = renderDetail({
    id: 't1', agent: 'a', role: 'r', repo: 'x', goal: 'g', column: 'done', from: 'lead',
    check: 'npm test', fromTask: 'parent', files: ['f'], result: 'ok', open: 'later',
    history: [{ column: 'done', ts: '2026-11-30T11:59:00Z' }],
    updatedAt: '2026-11-30T11:59:00Z',
  }, Date.parse('2026-11-30T12:00:00Z'));
  const classes = new Set();
  for (const m of fixture.matchAll(/\sclass="([^"]+)"/g)) {
    for (const c of m[1].split(/\s+/)) if (/^detail/.test(c)) classes.add(c);
  }
  assert.ok(classes.size >= 7, `expected the fixture to emit detail classes, got ${[...classes]}`);
  for (const c of classes) {
    assert.match(css, new RegExp(`\\.${c}(?![\\w-])`), `no CSS rule for .${c}`);
  }
});

test("index.html: #detail dialog is labelled by renderDetail's title id", () => {
  const titleId = renderDetail({ id: 't1', goal: 'g' }, 0).match(/<h2 id="([^"]+)"/)?.[1];
  assert.equal(titleId, 'detail-title', 'renderDetail emits no h2 id');
  const dialog = htmlNoComments.match(/<dialog\b[^>]*\sid="detail"[^>]*>/);
  assert.ok(dialog, 'missing <dialog id="detail">');
  assert.match(dialog[0], /\sclass="detail-dialog"/);
  assert.match(dialog[0], new RegExp(`\\saria-labelledby="${titleId}"`));
});

test('index.html: the detail dialog has a type=button close button with an aria-label and a .detail-body', () => {
  const m = htmlNoComments.match(/<dialog\b[^>]*\sid="detail"[^>]*>([\s\S]*?)<\/dialog>/);
  assert.ok(m, 'missing dialog#detail');
  const btn = m[1].match(/<button\b[^>]*class="detail-close"[^>]*>/);
  assert.ok(btn, 'missing button.detail-close');
  assert.match(btn[0], /\stype="button"/);
  assert.match(btn[0], /\saria-label="[^"]+"/);
  assert.match(m[1], /<div\b[^>]*class="detail-body"/);
});

// ---------- favicon.svg ----------

test('favicon.svg: no <script> and no on* attributes', () => {
  assert.doesNotMatch(favicon, /<script/i);
  assert.doesNotMatch(favicon, /\son[a-z]+\s*=/i);
});

// ---------- XSS fuzz ----------

// Mulberry32: small seeded PRNG so every run sees the same 500 inputs.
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

// Raw markup that must never survive escaping. 'javascript:' is text-safe, so it is checked
// only inside href/src-style attribute values (see assertSafeMarkup).
const RAW_PAYLOADS = [
  '<script', '</script>', '<svg onload=', '<img src=x onerror='
];
const FRAGMENTS = [
  '<', '>', '"', "'", '&', '`', '</script>', '<script>alert(1)</script>', '<svg onload=alert(1)>',
  'javascript:alert(1)', '"><img src=x onerror=alert(1)>', "' onmouseover='x", '&lt;b&gt;',
  '‮', 'é', '漢字', '😀', 'x y', ' onload=', '=', '/', '\\',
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
  const iso = () => (rnd() < 0.8
    ? new Date(1.8e12 + Math.floor(rnd() * 1e9)).toISOString()
    : str());
  const task = (i) => ({
    id: rnd() < 0.5 ? str() : `t-${i}`,
    agent: str(),
    role: str(),
    repo: str(),
    goal: str(),
    result: rnd() < 0.5 ? str() : undefined,
    error: rnd() < 0.3 ? str() : undefined,
    files: rnd() < 0.5 ? [str(), str()] : undefined,
    from: rnd() < 0.5 ? 'lead' : str(),
    fromTask: rnd() < 0.3 ? str() : undefined,
    column: pick(['assigned', 'working', 'done', 'blocked', 'cancelled', str()]),
    createdAt: iso(),
    updatedAt: iso(),
  });
  const state = () => {
    const tasks = {};
    const agents = {};
    const n = Math.floor(rnd() * 5);
    for (let i = 0; i < n; i++) {
      const t = task(i);
      tasks[t.id] = t;
      agents[t.agent] = { taskId: rnd() < 0.6 ? t.id : null };
    }
    return { tasks, agents };
  };
  return { rnd, task, state, str };
}

// Every '<' and '>' in the output must belong to a well-formed tag. Escaped text has none, so any
// stray one means unescaped content. Attributes must be quoted and contain no raw quotes or '<'.
const TAG = /<(\/?)([a-zA-Z][\w:-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>=`]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+)))?/g;

function assertSafeMarkup(out, label) {
  for (const p of RAW_PAYLOADS) {
    assert.ok(!out.toLowerCase().includes(p), `${label}: raw payload ${JSON.stringify(p)} in output`);
  }
  const tags = [...out.matchAll(TAG)];
  const lt = (out.match(/</g) ?? []).length;
  const gt = (out.match(/>/g) ?? []).length;
  assert.equal(lt, tags.length, `${label}: stray '<' not part of a well-formed tag`);
  assert.equal(gt, tags.length, `${label}: stray '>' not part of a well-formed tag`);
  for (const t of tags) {
    for (const a of t[3].matchAll(ATTR)) {
      const name = a[1];
      assert.doesNotMatch(name, /^on/i, `${label}: event handler attribute ${name} in ${t[0].slice(0, 120)}`);
      const value = a[2] ?? a[3] ?? a[4] ?? '';
      if (/^(href|src|xlink:href|action|formaction)$/i.test(name)) {
        assert.doesNotMatch(value, /^\s*javascript:/i, `${label}: javascript: URL in ${name}`);
      }
    }
  }
}

const N = 500;

test('fuzz renderCard: 500 seeded task objects produce safe markup', () => {
  const f = makeFuzz(0x5eed1);
  for (let i = 0; i < N; i++) {
    const t = f.task(i);
    const out = renderCard(t, 1.8e12 + i * 1000);
    assertSafeMarkup(out, `renderCard #${i}`);
  }
});

test('fuzz renderAgent: 500 seeded name/task pairs produce safe markup', () => {
  const f = makeFuzz(0x5eed2);
  for (let i = 0; i < N; i++) {
    const name = f.str();
    const task = f.rnd() < 0.5 ? null : f.task(i);
    const out = renderAgent(name, task);
    assertSafeMarkup(out, `renderAgent #${i}`);
  }
});

test('fuzz renderNetwork: 500 seeded board states produce safe markup', () => {
  const f = makeFuzz(0x5eed3);
  for (let i = 0; i < N; i++) {
    const st = f.state();
    const out = renderNetwork(st, 1.8e12 + i * 1000);
    assertSafeMarkup(out, `renderNetwork #${i}`);
  }
});
