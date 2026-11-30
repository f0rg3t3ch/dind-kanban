import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, formatAge, renderCard, renderAgent, columnOf } from '../web/render.mjs';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const base = {
  id: 't1', agent: 'a1', role: 'backend-agent', repo: 'dind-kanban', goal: 'Fix it',
  files: [], fromTask: null, column: 'working', status: null, result: null, open: null,
  error: null, updatedAt: '2026-11-30T11:55:00.000Z',
};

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
