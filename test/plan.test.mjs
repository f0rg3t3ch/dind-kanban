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
  '<div class="plan-head"><h2 id="plan-title">Plan</h2><span class="plan-pct">0 of 0 done · 0%</span></div>',
  '<progress class="plan-progress" max="1" value="0" aria-label="0 of 0 tasks done"></progress>',
  '<ul class="plan-columns"><li data-column="assigned"><span class="plan-count">0</span> <span class="plan-label">Assigned</span></li>'
    + '<li data-column="working"><span class="plan-count">0</span> <span class="plan-label">Working</span></li>'
    + '<li data-column="done"><span class="plan-count">0</span> <span class="plan-label">Done</span></li>'
    + '<li data-column="blocked"><span class="plan-count">0</span> <span class="plan-label">Blocked</span></li>'
    + '<li data-column="cancelled"><span class="plan-count">0</span> <span class="plan-label">Cancelled</span></li></ul>',
  '<p class="plan-empty">No tasks yet</p>',
].join('\n');

test('renderPlan produces the exact structure', () => {
  const expected = [
    '<div class="plan-head"><h2 id="plan-title">Plan</h2><span class="plan-pct">1 of 3 done · 33%</span></div>',
    '<progress class="plan-progress" max="3" value="1" aria-label="1 of 3 tasks done"></progress>',
    '<ul class="plan-columns">'
      + '<li data-column="assigned"><span class="plan-count">1</span> <span class="plan-label">Assigned</span></li>'
      + '<li data-column="working"><span class="plan-count">1</span> <span class="plan-label">Working</span></li>'
      + '<li data-column="done"><span class="plan-count">1</span> <span class="plan-label">Done</span></li>'
      + '<li data-column="blocked"><span class="plan-count">0</span> <span class="plan-label">Blocked</span></li>'
      + '<li data-column="cancelled"><span class="plan-count">1</span> <span class="plan-label">Cancelled</span></li>'
      + '</ul>',
    '<ul class="plan-roots"><li data-column="working">'
      + '<button type="button" class="plan-root" data-open="t1">'
      + '<span class="plan-goal" title="Ship it">Ship it</span><span class="agent">a1</span>'
      + '<span class="role">backend-agent</span><span class="plan-frac">1/2</span></button>'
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

test('percent rounds and is 0 when the denominator is 0', () => {
  const two = renderPlan({ total: 3, byColumn: { done: 2 }, roots: [] });
  assert.ok(two.includes('2 of 3 done · 67%'));
  const one = renderPlan({ total: 8, byColumn: { done: 1 }, roots: [] });
  assert.ok(one.includes('1 of 8 done · 13%'));

  const zero = renderPlan({ total: 0, byColumn: {}, roots: [] });
  assert.ok(zero.includes('0 of 0 done · 0%'));
  assert.ok(zero.includes('max="1" value="0"'));
  assert.ok(!zero.includes('NaN'));
  assert.ok(renderPlan({ total: 3, byColumn: { cancelled: 3 }, roots: [] }).includes('0 of 0 done · 0%'));
});

test('cancelled tasks are excluded from the denominator', () => {
  const html = renderPlan({ total: 5, byColumn: { done: 3, cancelled: 2 }, roots: [] });
  assert.ok(html.includes('3 of 3 done · 100%'));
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
  assert.ok(html.includes('0 of 2 done · 0%'));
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

test('role span is omitted when the role is empty', () => {
  const html = renderPlan({ total: 1, byColumn: {}, roots: [{ id: 'a', goal: 'g', agent: 'x', role: '', column: 'working' }] });
  assert.ok(!html.includes('class="role"'));
  assert.ok(html.includes('<span class="agent">x</span></button>'));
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
  assert.ok(html.includes('<li data-column="&quot;working&quot;&lt;i&gt;">'));

  // Only the tags the renderer writes appear, so no injected element or attribute survives.
  const tags = [...html.matchAll(/<\/?([a-zA-Z0-9]+)/g)].map((m) => m[1].toLowerCase());
  const allowed = new Set(['div', 'h2', 'span', 'ul', 'li', 'progress', 'p', 'button']);
  assert.ok(tags.every((t) => allowed.has(t)), `unexpected tags: ${tags.join(',')}`);
  assert.ok(!html.includes('<script') && !html.includes('<img') && !html.includes('<b>'));
});
