import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderPlan } from '../web/plan.mjs';

const sample = {
  total: 4,
  byColumn: { assigned: 1, working: 1, done: 1, blocked: 0, cancelled: 1 },
  roots: [
    { id: 't1', goal: 'Ship it', agent: 'a1', role: 'backend-agent', column: 'working', children: { total: 2, byColumn: { done: 1 } } },
  ],
};

const EMPTY = [
  '<div class="plan-head"><h2 id="plan-title">Plan</h2><span class="plan-pct">No active tasks</span></div>',
  '<progress class="plan-progress" max="1" value="0" aria-label="No active tasks"></progress>',
  '<ul class="plan-columns"><li data-column="assigned"><span class="plan-count">0</span> <span class="plan-label">Assigned</span></li>'
    + '<li data-column="working"><span class="plan-count">0</span> <span class="plan-label">Working</span></li>'
    + '<li data-column="done"><span class="plan-count">0</span> <span class="plan-label">Done</span></li>'
    + '<li data-column="blocked"><span class="plan-count">0</span> <span class="plan-label">Blocked</span></li>'
    + '<li data-column="cancelled"><span class="plan-count">0</span> <span class="plan-label">Cancelled</span></li></ul>',
  '<p class="plan-empty">No tasks yet</p>',
].join('\n');

test('renderPlan produces the exact structure', () => {
  const expected = [
    '<div class="plan-head"><h2 id="plan-title">Plan</h2><span class="plan-pct">33% done</span></div>',
    '<progress class="plan-progress" max="3" value="1" aria-label="1 of 3 tasks done"></progress>',
    '<ul class="plan-columns">'
      + '<li data-column="assigned"><span class="plan-count">1</span> <span class="plan-label">Assigned</span></li>'
      + '<li data-column="working"><span class="plan-count">1</span> <span class="plan-label">Working</span></li>'
      + '<li data-column="done"><span class="plan-count">1</span> <span class="plan-label">Done</span></li>'
      + '<li data-column="blocked"><span class="plan-count">0</span> <span class="plan-label">Blocked</span></li>'
      + '<li data-column="cancelled"><span class="plan-count">1</span> <span class="plan-label">Cancelled</span></li>'
      + '</ul>',
    '<ul class="plan-roots"><li data-column="working" data-role="backend-agent">'
      + '<button type="button" class="plan-root" data-open="t1" aria-haspopup="dialog" '
      + 'aria-label="Ship it, a1, backend-agent, Working, 1/2 subtasks done">'
      + '<span class="plan-goal" title="Ship it">Ship it</span> <span class="agent">a1</span> '
      + '<span class="role">backend-agent</span> <span class="plan-status">Working</span> '
      + '<span class="plan-frac">1/2</span></button>'
      + '<progress class="plan-child-progress" max="2" value="1" aria-label="1 of 2 subtasks done"></progress>'
      + '</li></ul>',
  ].join('\n');
  assert.equal(renderPlan(sample), expected);
});

test('renderPlan omits section and inline style', () => {
  const html = renderPlan(sample);
  assert.ok(!html.includes('<section'));
  assert.ok(!html.includes('style='));
});

test('percent rounds and reads "% done"', () => {
  const two = renderPlan({ total: 3, byColumn: { done: 2 }, roots: [] });
  assert.ok(two.includes('<span class="plan-pct">67% done</span>'));
  const one = renderPlan({ total: 8, byColumn: { done: 1 }, roots: [] });
  assert.ok(one.includes('<span class="plan-pct">13% done</span>'));
  assert.ok(renderPlan({ total: 3, byColumn: { done: 0 }, roots: [] }).includes('<span class="plan-pct">0% done</span>'));
});

test('no active tasks: head text and progress label when the denominator is 0', () => {
  const zero = renderPlan({ total: 0, byColumn: {}, roots: [] });
  assert.ok(zero.includes('<span class="plan-pct">No active tasks</span>'));
  assert.ok(zero.includes('max="1" value="0" aria-label="No active tasks"'));
  assert.ok(!zero.includes('NaN'));
  const cancelled = renderPlan({ total: 3, byColumn: { cancelled: 3 }, roots: [] });
  assert.ok(cancelled.includes('<span class="plan-pct">No active tasks</span>'));
  assert.ok(cancelled.includes('aria-label="No active tasks"'));
});

test('cancelled tasks are excluded from the denominator', () => {
  const html = renderPlan({ total: 5, byColumn: { done: 3, cancelled: 2 }, roots: [] });
  assert.ok(html.includes('<span class="plan-pct">100% done</span>'));
  assert.ok(html.includes('<progress class="plan-progress" max="3" value="3" aria-label="3 of 3 tasks done">'));
  // The cancelled count is still shown in its column.
  assert.ok(html.includes('<li data-column="cancelled"><span class="plan-count">2</span>'));
});

test('empty plan shows the empty state instead of the roots list', () => {
  assert.equal(renderPlan({ total: 0, byColumn: {}, roots: [] }), EMPTY);
  assert.ok(!renderPlan({ total: 0, byColumn: {}, roots: [] }).includes('plan-roots'));
});

test('null, missing and non-numeric fields read as zero', () => {
  assert.equal(renderPlan(null), EMPTY);
  assert.equal(renderPlan(undefined), EMPTY);
  assert.equal(renderPlan({}), EMPTY);
  assert.equal(renderPlan({ total: null, byColumn: null, roots: null }), EMPTY);
  assert.equal(renderPlan({ total: 'x', byColumn: { done: 'y' }, roots: [null, 'bad'] }), EMPTY);
  const html = renderPlan({ total: 2, byColumn: { done: null }, roots: [{ id: 'a', children: null }] });
  assert.ok(html.includes('<span class="plan-pct">0% done</span>'));
  assert.ok(!html.includes('NaN') && !html.includes('undefined'));
});

test('child progress and fraction are omitted when there are no subtasks', () => {
  const html = renderPlan({
    total: 1,
    byColumn: { assigned: 1 },
    roots: [
      { id: 'a', goal: 'g', agent: 'x', role: 'r', column: 'assigned', children: { total: 0, byColumn: { done: 0 } } },
      { id: 'b', goal: 'h', agent: 'y', role: 'r', column: 'assigned' },
    ],
  });
  assert.ok(!html.includes('plan-frac'));
  assert.ok(!html.includes('plan-child-progress'));
  assert.equal((html.match(/class="plan-root"/g) || []).length, 2);
});

test('role span and data-role are omitted when the role is empty', () => {
  const html = renderPlan({ total: 1, byColumn: {}, roots: [{ id: 'a', goal: 'g', agent: 'x', role: '', column: 'working' }] });
  assert.ok(!html.includes('class="role"'));
  assert.ok(!html.includes('data-role'));
  assert.ok(html.includes('<span class="agent">x</span> <span class="plan-status">Working</span></button>'));
});

test('data-role is set on the root li when the role is non-empty', () => {
  const html = renderPlan({ total: 1, byColumn: {}, roots: [{ id: 'a', goal: 'g', agent: 'x', role: 'qa-agent', column: 'done' }] });
  assert.ok(html.includes('<li data-column="done" data-role="qa-agent">'));
});

test('status label follows the column; unknown columns get no status span', () => {
  const html = renderPlan({
    total: 2,
    byColumn: {},
    roots: [
      { id: 'a', goal: 'g', agent: 'x', column: 'blocked' },
      { id: 'b', goal: 'h', agent: 'y', column: 'constructor' },
    ],
  });
  assert.ok(html.includes('<span class="plan-status">Blocked</span>'));
  assert.ok(!html.includes('plan-status">constructor'));
  assert.equal((html.match(/class="plan-status"/g) || []).length, 1);
});

test('token total span is present only when the total is above 0', () => {
  const withTokens = renderPlan({ total: 1, byColumn: { done: 1 }, tokens: { total: 48213 }, roots: [] });
  assert.ok(withTokens.includes('<span class="plan-tokens" title="48,213 tokens">48.2k tokens used</span>'));
  assert.ok(withTokens.includes('<span class="plan-pct">100% done</span><span class="plan-tokens"'));

  const none = renderPlan({ total: 1, byColumn: { done: 1 }, tokens: { total: 0 }, roots: [] });
  assert.ok(!none.includes('plan-tokens'));
  assert.ok(!renderPlan({ total: 1, byColumn: {}, roots: [] }).includes('plan-tokens'));
  assert.ok(!renderPlan({ total: 1, byColumn: {}, tokens: { total: 'many' }, roots: [] }).includes('plan-tokens'));
});

test('root token span is present only when the task total is above 0', () => {
  const withTokens = renderPlan({
    total: 1,
    byColumn: {},
    roots: [{ id: 'a', goal: 'g', agent: 'x', column: 'working', tokens: { total: 1500 } }],
  });
  assert.ok(withTokens.includes('<span class="tokens" title="1,500 tokens">1.5k tokens</span>'));

  const none = renderPlan({
    total: 1,
    byColumn: {},
    roots: [{ id: 'a', goal: 'g', agent: 'x', column: 'working', tokens: { total: 0 } }],
  });
  assert.ok(!none.includes('class="tokens"'));
  assert.ok(!renderPlan({ total: 1, byColumn: {}, roots: [{ id: 'a', goal: 'g', agent: 'x', column: 'working' }] }).includes('class="tokens"'));
});

test('root button aria-label lists goal, agent, role, status, subtasks and tokens', () => {
  const html = renderPlan({
    total: 1,
    byColumn: {},
    roots: [{
      id: 'a', goal: 'Ship it', agent: 'a1', role: 'backend-agent', column: 'done',
      tokens: { total: 48213 }, children: { total: 4, byColumn: { done: 3 } },
    }],
  });
  assert.ok(html.includes(
    'aria-label="Ship it, a1, backend-agent, Done, 3/4 subtasks done, 48.2k tokens"',
  ));
  assert.ok(html.includes('aria-haspopup="dialog"'));
});

test('one token reads "1 token" in the row, its title and the aria-label', () => {
  const html = renderPlan({
    total: 1,
    byColumn: {},
    tokens: { total: 1 },
    roots: [{ id: 'a', goal: 'g', agent: 'x', column: 'working', tokens: { total: 1 } }],
  });
  assert.ok(html.includes('<span class="tokens" title="1 token">1 token</span>'));
  assert.ok(html.includes('aria-label="g, x, Working, 1 token"'));
  assert.ok(html.includes('<span class="plan-tokens" title="1 token">1 token used</span>'));
});

test('head reads "N tokens used" with the short form and a grouped title', () => {
  const html = renderPlan({ total: 1, byColumn: {}, tokens: { total: 48213 }, roots: [] });
  assert.ok(html.includes('<span class="plan-tokens" title="48,213 tokens">48.2k tokens used</span>'));
});

test('billions pass through the unit formatter', () => {
  const html = renderPlan({
    total: 1,
    byColumn: {},
    tokens: { total: 2.5e9 },
    roots: [{ id: 'a', goal: 'g', agent: 'x', column: 'working', tokens: { total: 2.5e9 } }],
  });
  assert.ok(html.includes('<span class="plan-tokens" title="2,500,000,000 tokens">2.5B tokens used</span>'));
  assert.ok(html.includes('<span class="tokens" title="2,500,000,000 tokens">2.5B tokens</span>'));
  assert.ok(html.includes('aria-label="g, x, Working, 2.5B tokens"'));
});

test('zero tokens hide both the head and the row token text', () => {
  const html = renderPlan({
    total: 1,
    byColumn: {},
    tokens: { total: 0 },
    roots: [{ id: 'a', goal: 'g', agent: 'x', column: 'working', tokens: { total: 0 } }],
  });
  assert.ok(!html.includes('plan-tokens'));
  assert.ok(!html.includes('class="tokens"'));
  assert.ok(!html.includes('tokens'));
});

test('root aria-label skips empty parts', () => {
  const html = renderPlan({ total: 1, byColumn: {}, roots: [{ id: 'a', goal: '', agent: 'x', role: '', column: 'working' }] });
  assert.ok(html.includes('aria-label="x, Working"'));
  assert.ok(!html.includes('aria-label=", '));
});

test('goal, agent, role, id and column are escaped', () => {
  const html = renderPlan({
    total: 1,
    byColumn: { working: 1 },
    roots: [{
      id: `t"1'<&>`,
      goal: `<script>alert("x")</script> & 'q'`,
      agent: `<b>'a'&</b>`,
      role: `"r"<img src=x onerror=alert(1)>`,
      column: `"working"<i>`,
      children: { total: 1, byColumn: { done: 0 } },
    }],
  });
  const escGoal = '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;';
  assert.ok(html.includes(`<span class="plan-goal" title="${escGoal}">${escGoal}</span>`));
  assert.ok(html.includes('<span class="agent">&lt;b&gt;&#39;a&#39;&amp;&lt;/b&gt;</span>'));
  assert.ok(html.includes('<span class="role">&quot;r&quot;&lt;img src=x onerror=alert(1)&gt;</span>'));
  assert.ok(html.includes('data-open="t&quot;1&#39;&lt;&amp;&gt;"'));
  assert.ok(html.includes('<li data-column="&quot;working&quot;&lt;i&gt;" data-role="&quot;r&quot;&lt;img src=x onerror=alert(1)&gt;">'));
  // The unknown column gets no status span, and the aria-label is escaped as a whole.
  assert.ok(!html.includes('plan-status'));
  assert.ok(html.includes(
    'aria-label="&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;, '
    + '&lt;b&gt;&#39;a&#39;&amp;&lt;/b&gt;, &quot;r&quot;&lt;img src=x onerror=alert(1)&gt;, 0/1 subtasks done"',
  ));

  // Only the tags the renderer writes appear, so no injected element or attribute survives.
  const tags = [...html.matchAll(/<\/?([a-zA-Z0-9]+)/g)].map((m) => m[1].toLowerCase());
  const allowed = new Set(['div', 'h2', 'span', 'ul', 'li', 'progress', 'p', 'button']);
  assert.ok(tags.every((t) => allowed.has(t)), `unexpected tags: ${tags.join(',')}`);
  assert.ok(!html.includes('<script') && !html.includes('<img') && !html.includes('<b>'));
});

test('goal with markup is escaped in the root aria-label', () => {
  const html = renderPlan({
    total: 1,
    byColumn: {},
    roots: [{ id: 'a', goal: `<script>"'&`, agent: 'x', column: 'assigned' }],
  });
  assert.ok(html.includes('aria-label="&lt;script&gt;&quot;&#39;&amp;, x, Assigned"'));
  assert.ok(!html.includes('<script>'));
});
