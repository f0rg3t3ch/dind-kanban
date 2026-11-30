import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, formatAge, renderCard, renderAgent, columnOf } from '../web/render.mjs';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const base = {
  id: 't1', agent: 'a1', role: 'backend-agent', repo: 'dind-kanban', goal: 'Fix it',
  files: [], fromTask: null, column: 'working', status: null, result: null, open: null,
  error: null, updatedAt: '2026-11-30T11:55:00.000Z',
};

// Every value is escaped, so each "<...>" token is a real tag and its attribute names are the only "name="" pairs.
const eventAttrs = (html) => (html.match(/<[^>]*>/g) || [])
  .flatMap((tag) => [...tag.matchAll(/\s([a-zA-Z-:]+)="/g)].map((m) => m[1]))
  .filter((name) => /^on/i.test(name));

test('escapeHtml escapes all five characters and null/undefined', () => {
  assert.equal(escapeHtml(`<script>alert("x")</script>&'`), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
});

test('formatAge units', () => {
  assert.equal(formatAge('2026-11-30T11:59:48.000Z', NOW), '12s');
  assert.equal(formatAge('2026-11-30T11:55:00.000Z', NOW), '5m');
  assert.equal(formatAge('2026-11-30T09:00:00.000Z', NOW), '3h');
  assert.equal(formatAge('2026-11-28T12:00:00.000Z', NOW), '2d');
  assert.equal(formatAge('2026-11-30T12:00:30.000Z', NOW), '0s');
  assert.equal(formatAge('not a date', NOW), '');
  assert.equal(formatAge(undefined, NOW), '');
});

test('renderCard escapes script and quotes in every field', () => {
  const html = renderCard({
    ...base,
    id: 'a"b', role: '<i>', agent: '<script>x</script>', repo: "r'&",
    goal: '<script>alert(1)</script> "q"', updatedAt: '2026-11-30T11:55:00.000Z',
  }, NOW);
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<i>'));
  assert.ok(html.includes('data-id="a&quot;b"'));
  assert.ok(html.includes('title="&lt;script&gt;alert(1)&lt;/script&gt; &quot;q&quot;"'));
  assert.ok(html.includes('<span class="repo">r&#39;&amp;</span>'));
});

test('renderCard never emits a raw injected goal', () => {
  const goal = '<img src=x onerror=alert(1)>';
  const html = renderCard({ ...base, goal }, NOW);
  assert.ok(!html.includes(goal));
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('renderCard has the documented structure and data attributes', () => {
  const html = renderCard({ ...base, updatedAt: '2026-11-30T11:55:00.000Z' }, NOW);
  assert.equal(
    html,
    '<article class="card" data-id="t1" data-role="backend-agent" data-column="working">'
    + '<div class="card-top"><span class="agent">a1</span><span class="role">backend-agent</span></div>'
    + '<p class="goal" title="Fix it">Fix it</p>'
    + '<div class="meta"><span class="repo">dind-kanban</span>'
    + '<time class="age" datetime="2026-11-30T11:55:00.000Z">5m</time></div>'
    + '<p class="result"></p></article>',
  );
});

test('renderCard result falls back to error, then empty', () => {
  assert.match(renderCard({ ...base, result: 'done ok', error: 'boom' }, NOW), /<p class="result">done ok<\/p>/);
  assert.match(renderCard({ ...base, result: null, error: 'boom' }, NOW), /<p class="result">boom<\/p>/);
  assert.match(renderCard({ ...base, result: null, error: null }, NOW), /<p class="result"><\/p>/);
});

test('renderCard adds sub class only for subtasks', () => {
  assert.match(renderCard({ ...base, fromTask: 't0' }, NOW), /^<article class="card sub"/);
  assert.match(renderCard({ ...base, fromTask: null }, NOW), /^<article class="card"/);
});

test('renderCard renders files list only when non-empty and escapes it', () => {
  assert.ok(!renderCard({ ...base, files: [] }, NOW).includes('class="files"'));
  const html = renderCard({ ...base, files: ['src/a.mjs', '<b>x</b>'] }, NOW);
  assert.ok(html.includes('<ul class="files"><li>src/a.mjs</li><li>&lt;b&gt;x&lt;/b&gt;</li></ul>'));
});

test('renderAgent idle vs busy', () => {
  assert.equal(
    renderAgent('a1', null),
    '<div class="agent" data-busy="false"><span class="agent-name">a1</span><span class="agent-task">idle</span></div>',
  );
  assert.equal(
    renderAgent('a1', { goal: '<b>go</b>' }),
    '<div class="agent" data-busy="true"><span class="agent-name">a1</span><span class="agent-task">&lt;b&gt;go&lt;/b&gt;</span></div>',
  );
  assert.match(renderAgent('<x>', null), /<span class="agent-name">&lt;x&gt;<\/span>/);
});

test('columnOf filters by column and sorts newest updatedAt first', () => {
  const state = {
    tasks: {
      a: { id: 'a', column: 'done', updatedAt: '2026-11-30T10:00:00.000Z' },
      b: { id: 'b', column: 'done', updatedAt: '2026-11-30T11:00:00.000Z' },
      c: { id: 'c', column: 'working', updatedAt: '2026-11-30T12:00:00.000Z' },
      d: { id: 'd', column: 'done', updatedAt: '2026-11-30T09:00:00.000Z' },
    },
    agents: {},
  };
  assert.deepEqual(columnOf(state, 'done').map((t) => t.id), ['b', 'a', 'd']);
  assert.deepEqual(columnOf(state, 'working').map((t) => t.id), ['c']);
  assert.deepEqual(columnOf(state, 'blocked'), []);
});

test('columnOf tolerates an empty or malformed state', () => {
  assert.deepEqual(columnOf({ tasks: {}, agents: {} }, 'done'), []);
  assert.deepEqual(columnOf(null, 'done'), []);
  assert.deepEqual(columnOf({}, 'done'), []);
});

test('formatAge unit boundaries and invalid input', () => {
  assert.equal(formatAge(new Date(NOW - 59_000).toISOString(), NOW), '59s');
  assert.equal(formatAge(new Date(NOW - 60_000).toISOString(), NOW), '1m');
  assert.equal(formatAge(new Date(NOW - 3_599_000).toISOString(), NOW), '59m');
  assert.equal(formatAge(new Date(NOW - 3_600_000).toISOString(), NOW), '1h');
  assert.equal(formatAge(new Date(NOW - 86_399_000).toISOString(), NOW), '23h');
  assert.equal(formatAge(new Date(NOW - 86_400_000).toISOString(), NOW), '1d');
  assert.equal(formatAge('', NOW), '');
  assert.equal(formatAge(null, NOW), '');
  assert.equal(formatAge(1_700_000_000_000, NOW), '', 'numeric timestamps are not ISO strings');
  assert.equal(formatAge('2026-11-30T11:00:00.000Z', null), '', 'null nowMs');
  assert.equal(formatAge('2026-11-30T11:00:00.000Z', 'x'), '', 'string nowMs');
  assert.equal(formatAge('2026-11-30T11:00:00.000Z', NaN), '', 'NaN nowMs');
});

test('formatAge with a future timestamp is 0s, never negative', () => {
  assert.equal(formatAge('2026-11-30T12:30:00.000Z', NOW), '0s');
  assert.doesNotMatch(formatAge('2026-11-30T12:30:00.000Z', NOW), /-/);
});

test('BUG: formatAge with nowMs Infinity must not print "Infinityd"', { todo: 'BUG: web/render.mjs:24 formatAge returns "Infinityd" for nowMs=Infinity' }, () => {
  assert.doesNotMatch(formatAge('2026-11-30T11:55:00.000Z', Infinity), /Infinity/);
});

test('renderCard: every text field with markup and quote payloads stays escaped', () => {
  const payloads = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '" onmouseover="alert(1)',
    "' onfocus='alert(1)",
    '&amp;<b>',
    'javascript:alert(1)',
  ];
  for (const p of payloads) {
    const html = renderCard({
      ...base, id: p, agent: p, role: p, repo: p, goal: p, result: p, files: [p],
      column: p, updatedAt: p,
    }, NOW);
    assert.ok(!html.includes('<script'), `script tag for ${p}`);
    assert.ok(!html.includes('<img'), `img tag for ${p}`);
    assert.ok(!html.includes('<b>'), `b tag for ${p}`);
    assert.deepEqual(eventAttrs(html), [], `no event-handler attribute for ${p}`);
    assert.ok(!html.includes('" onmouseover'), `no attribute breakout for ${p}`);
    assert.ok(!html.includes("' onfocus"), `no single-quote breakout for ${p}`);
    assert.ok(!html.includes('href='), `no href for ${p}`);
  }
});

test('renderCard tolerates null, undefined, number and array fields', () => {
  const html = renderCard({
    id: null, agent: undefined, role: 42, repo: null, goal: undefined,
    files: null, result: 0, error: null, updatedAt: null, column: undefined,
  }, NOW);
  assert.match(html, /^<article class="card" data-id="" data-role="42" data-column="">/);
  assert.match(html, /<p class="result">0<\/p>/);
  assert.ok(!html.includes('class="files"'), 'null files: no list');
  assert.ok(!html.includes('undefined') && !html.includes('null'), 'no literal undefined/null');
  assert.match(html, /<time class="age" datetime=""><\/time>/);
});

test('renderCard files: non-array ignored, null and number items rendered as text', () => {
  assert.ok(!renderCard({ ...base, files: 'src/a.mjs' }, NOW).includes('class="files"'));
  assert.ok(!renderCard({ ...base, files: { 0: 'x' } }, NOW).includes('class="files"'));
  const html = renderCard({ ...base, files: [null, 0] }, NOW);
  assert.ok(html.includes('<ul class="files"><li></li><li>0</li></ul>'));
});

test('renderCard sub class needs a truthy fromTask; 0 and empty string are plain', () => {
  assert.match(renderCard({ ...base, fromTask: 0 }, NOW), /^<article class="card"/);
  assert.match(renderCard({ ...base, fromTask: '' }, NOW), /^<article class="card"/);
});

test('renderAgent: empty task object is busy with empty text; names escaped', () => {
  assert.equal(
    renderAgent('a1', {}),
    '<div class="agent" data-busy="true"><span class="agent-name">a1</span><span class="agent-task"></span></div>',
  );
  const html = renderAgent('"><script>x</script>', { goal: "' onfocus='x" });
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes("' onfocus"));
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;'));
});

test('columnOf: unknown column is empty; invalid and missing updatedAt sort last; ties keep order', () => {
  const state = {
    tasks: {
      a: { id: 'a', column: 'done', updatedAt: 'not a date' },
      b: { id: 'b', column: 'done', updatedAt: '2026-11-30T11:00:00.000Z' },
      c: { id: 'c', column: 'done' },
      d: null,
      e: { id: 'e', column: 'done', updatedAt: '2026-11-30T11:00:00.000Z' },
      f: { id: 'f', column: 'nope', updatedAt: '2026-11-30T12:00:00.000Z' },
    },
  };
  assert.deepEqual(columnOf(state, 'nope').map((t) => t.id), ['f']);
  assert.deepEqual(columnOf(state, 'missing'), []);
  assert.deepEqual(columnOf(state, 'done').map((t) => t.id), ['b', 'e', 'a', 'c']);
});

test('columnOf: tasks that are not an object yield an empty list', () => {
  assert.deepEqual(columnOf({ tasks: 'xx' }, 'done'), []);
  assert.deepEqual(columnOf({ tasks: null }, 'done'), []);
});
