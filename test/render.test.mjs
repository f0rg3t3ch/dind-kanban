import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, formatAge, formatTokens, groupDigits, tokenLabel, renderCard, renderDetail, renderAgent, columnOf } from '../web/render.mjs';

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
    '<article class="card" tabindex="0" role="button" aria-haspopup="dialog" data-id="t1" data-role="backend-agent" data-column="working">'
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
    '<div class="agent" data-busy="false"><span class="agent-name" title="a1">a1</span><span class="agent-task">idle</span></div>',
  );
  assert.equal(
    renderAgent('a1', { goal: '<b>go</b>' }),
    '<div class="agent" data-busy="true"><span class="agent-name" title="a1">a1</span><span class="agent-task" title="&lt;b&gt;go&lt;/b&gt;">&lt;b&gt;go&lt;/b&gt;</span></div>',
  );
  assert.match(renderAgent('<x>', null), /<span class="agent-name" title="&lt;x&gt;">&lt;x&gt;<\/span>/);
});

test('renderAgent: full name is in the title for busy and idle; <script>"\'& escaped', () => {
  const name = `<script>"'&`;
  const escaped = '&lt;script&gt;&quot;&#39;&amp;';
  for (const task of [null, { goal: 'g' }]) {
    const html = renderAgent(name, task);
    assert.ok(html.includes(`<span class="agent-name" title="${escaped}">${escaped}</span>`), html);
    assert.ok(!html.includes('<script'));
    assert.ok(!html.includes('"\''));
  }
});

test('renderAgent: role badge sits between name and goal, with data-role', () => {
  assert.equal(
    renderAgent('a1', { role: 'backend-agent', goal: 'build it' }),
    '<div class="agent" data-busy="true" data-role="backend-agent"><span class="agent-name" title="a1">a1</span>'
      + '<span class="role" title="backend-agent">backend-agent</span>'
      + '<span class="agent-task" title="build it">build it</span></div>',
  );
});

test('renderAgent: busy without role has no data-role and no .role span; goal kept', () => {
  assert.equal(
    renderAgent('a1', { goal: 'build it' }),
    '<div class="agent" data-busy="true"><span class="agent-name" title="a1">a1</span>'
      + '<span class="agent-task" title="build it">build it</span></div>',
  );
  assert.equal(renderAgent('a1', { role: '', goal: 'g' }).includes('role'), false);
});

test('renderAgent: idle has no role even if one is given elsewhere', () => {
  assert.equal(
    renderAgent('a1', undefined),
    '<div class="agent" data-busy="false"><span class="agent-name" title="a1">a1</span><span class="agent-task">idle</span></div>',
  );
  assert.ok(!renderAgent('a1', null).includes('role'));
});

test('renderAgent: role and goal with <script>, quotes and & are escaped in text and attributes', () => {
  const html = renderAgent('a1', { role: '<script>"\'&', goal: '<script>"\'&' });
  assert.ok(!html.includes('<script'));
  assert.ok(html.includes('data-role="&lt;script&gt;&quot;&#39;&amp;"'));
  assert.ok(html.includes('<span class="role" title="&lt;script&gt;&quot;&#39;&amp;">&lt;script&gt;&quot;&#39;&amp;</span>'));
  assert.ok(html.includes('<span class="agent-task" title="&lt;script&gt;&quot;&#39;&amp;">&lt;script&gt;&quot;&#39;&amp;</span>'));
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

test('formatAge with nowMs Infinity or -Infinity is empty, never "Infinityd"', () => {
  assert.equal(formatAge('2026-11-30T11:55:00.000Z', Infinity), '');
  assert.equal(formatAge('2026-11-30T11:55:00.000Z', -Infinity), '');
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
  assert.match(html, /^<article class="card" tabindex="0" role="button" aria-haspopup="dialog" data-id="" data-role="42" data-column="">/);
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
    '<div class="agent" data-busy="true"><span class="agent-name" title="a1">a1</span><span class="agent-task" title=""></span></div>',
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

test('renderCard is keyboard-focusable and announces a dialog', () => {
  const html = renderCard(base, NOW);
  assert.match(html, /^<article class="card" tabindex="0" role="button" aria-haspopup="dialog" /);
});

test('renderDetail full output for a complete task', () => {
  const task = {
    ...base, id: 't2', fromTask: 't1', from: 'overlord', check: 'npm test',
    files: ['web/render.mjs'], result: 'all good', open: 'review pending',
    history: [{ column: 'assigned', ts: '2026-11-30T11:50:00.000Z' }, { column: 'working', ts: '2026-11-30T11:55:00.000Z' }],
  };
  assert.equal(
    renderDetail(task, NOW),
    '<div class="detail" data-column="working">'
    + '<h2 id="detail-title" class="detail-goal">Fix it</h2>'
    + '<dl class="detail-meta">'
    + '<dt>ID</dt><dd>t2</dd>'
    + '<dt>Agent</dt><dd>a1</dd>'
    + '<dt>Role</dt><dd>backend-agent</dd>'
    + '<dt>Repo</dt><dd>dind-kanban</dd>'
    + '<dt>Column</dt><dd>working</dd>'
    + '<dt>From</dt><dd>overlord</dd>'
    + '<dt>Check</dt><dd><code>npm test</code></dd>'
    + '<dt>Parent</dt><dd><button type="button" class="detail-parent" data-open="t1">t1</button></dd>'
    + '</dl>'
    + '<ul class="files"><li>web/render.mjs</li></ul>'
    + '<section class="detail-result"><h3>Result</h3><p>all good</p></section>'
    + '<section class="detail-open"><h3>Open</h3><p>review pending</p></section>'
    + '<ol class="detail-history">'
    + '<li data-column="assigned">assigned <time datetime="2026-11-30T11:50:00.000Z">10m</time></li>'
    + '<li data-column="working">working <time datetime="2026-11-30T11:55:00.000Z">5m</time></li>'
    + '</ol>'
    + '</div>',
  );
});

test('renderDetail omits rows, sections and lists whose value is null or empty', () => {
  const html = renderDetail({
    id: 't1', goal: 'g', column: 'done', agent: '', role: null, repo: undefined,
    from: null, check: '', fromTask: null, files: [], result: null, error: null,
    open: '', history: [],
  }, NOW);
  assert.equal(
    html,
    '<div class="detail" data-column="done"><h2 id="detail-title" class="detail-goal">g</h2>'
    + '<dl class="detail-meta"><dt>ID</dt><dd>t1</dd><dt>Column</dt><dd>done</dd></dl></div>',
  );
});

test('renderDetail shows error in the result section when there is no result', () => {
  const html = renderDetail({ ...base, result: null, error: 'boom' }, NOW);
  assert.match(html, /<section class="detail-result"><h3>Error<\/h3><p>boom<\/p><\/section>/);
  assert.ok(!renderDetail({ ...base, result: 'ok', error: 'boom' }, NOW).includes('boom'));
});

test('renderDetail escapes script, quotes and attribute payloads in every field', () => {
  const p = '"><script>alert(1)</script>\' onfocus=\'x & <img src=x onerror=alert(1)>';
  const html = renderDetail({
    id: p, agent: p, role: p, repo: p, goal: p, column: p, from: p, check: p,
    fromTask: p, files: [p], result: p, open: p,
    history: [{ column: p, ts: p }],
  }, NOW);
  assert.ok(!html.includes('<script'), 'no script tag');
  assert.ok(!html.includes('<img'), 'no img tag');
  assert.deepEqual(eventAttrs(html), [], 'no event-handler attribute');
  assert.ok(html.includes('data-open="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&#39; onfocus=&#39;x &amp; &lt;img src=x onerror=alert(1)&gt;"'));
  assert.ok(html.includes('<button type="button" class="detail-parent" data-open='));
});

test('renderDetail tolerates a missing task, missing fields and bad history entries', () => {
  assert.equal(renderDetail(undefined, NOW), '<div class="detail" data-column=""><h2 id="detail-title" class="detail-goal"></h2></div>');
  assert.equal(renderDetail(null, NOW), renderDetail({}, NOW));
  const html = renderDetail({ id: 't', history: [null, 'x', { column: 'done', ts: 'bad' }] }, NOW);
  assert.ok(!html.includes('<li data-column="">'));
  assert.ok(html.includes('<li data-column="done">done <time datetime="bad"></time></li>'));
  assert.ok(!html.includes('undefined') && !html.includes('null'));
});

test('renderDetail files: non-array ignored and items escaped', () => {
  assert.ok(!renderDetail({ ...base, files: 'a.mjs' }, NOW).includes('class="files"'));
  assert.ok(renderDetail({ ...base, files: ['<b>x</b>'] }, NOW).includes('<ul class="files"><li>&lt;b&gt;x&lt;/b&gt;</li></ul>'));
});

test('formatTokens table', () => {
  const cases = [
    [0, '0'], [999, '999'], [1000, '1k'], [1500, '1.5k'], [12000, '12k'],
    [999999, '1M'], [999950, '1M'], [1e6, '1M'], [2.5e6, '2.5M'],
    [999949999, '999.9M'], [999950000, '1B'], [999999999, '1B'], [1e9, '1B'], [1.2e9, '1.2B'],
    [1e12, '1000B'],
    [-1, ''], [NaN, ''], [Infinity, ''],
  ];
  for (const [n, want] of cases) assert.equal(formatTokens(n), want, `formatTokens(${n})`);
});

test('groupDigits inserts commas and rejects invalid input', () => {
  assert.equal(groupDigits(0), '0');
  assert.equal(groupDigits(999), '999');
  assert.equal(groupDigits(1000), '1,000');
  assert.equal(groupDigits(1234567), '1,234,567');
  assert.equal(groupDigits(-5), '');
  assert.equal(groupDigits(NaN), '');
});

test('groupDigits never uses exponent notation for huge or fractional values', () => {
  assert.equal(groupDigits(Number.MAX_SAFE_INTEGER), '9,007,199,254,740,991');
  assert.equal(groupDigits(1e21), '1,000,000,000,000,000,000,000');
  assert.equal(groupDigits(2.9), '2');
});

test('tokenLabel singular, plural and grouped', () => {
  assert.equal(tokenLabel(0), '0 tokens');
  assert.equal(tokenLabel(1), '1 token');
  assert.equal(tokenLabel(2), '2 tokens');
  assert.equal(tokenLabel(1234), '1,234 tokens');
});

const withUsage = { input: 1000, cacheWrite: 200, cacheRead: 30000, output: 500, total: 31700 };

test('renderCard shows the token span with a grouped title when usage is set', () => {
  const html = renderCard({ ...base, usage: withUsage }, NOW);
  assert.ok(html.includes('<span class="tokens" title="31,700 tokens">31.7k tokens</span>'));
  assert.ok(html.indexOf('class="repo"') < html.indexOf('class="tokens"'));
  assert.ok(html.indexOf('class="tokens"') < html.indexOf('class="age"'));
});

test('renderCard has no token span when usage is null, missing or invalid', () => {
  for (const usage of [null, undefined, 'x', 5, { total: '12' }, { total: NaN }, { total: -1 }]) {
    assert.ok(!renderCard({ ...base, usage }, NOW).includes('class="tokens"'), `usage=${JSON.stringify(usage)}`);
  }
  assert.equal(renderCard({ ...base, usage: null }, NOW), renderCard(base, NOW));
});

test('renderCard escapes token output', () => {
  const html = renderCard({ ...base, usage: { total: 12000 } }, NOW);
  assert.ok(html.includes('<span class="tokens" title="12,000 tokens">12k tokens</span>'));
});

test('renderCard shows "1 token" for a total of 1', () => {
  const html = renderCard({ ...base, usage: { total: 1 } }, NOW);
  assert.ok(html.includes('<span class="tokens" title="1 token">1 token</span>'));
});

test('renderCard shows a short count with a grouped title', () => {
  const html = renderCard({ ...base, usage: { total: 48200 } }, NOW);
  assert.ok(html.includes('<span class="tokens" title="48,200 tokens">48.2k tokens</span>'));
});

test('renderCard hides the token span when the total is 0', () => {
  const html = renderCard({ ...base, usage: { total: 0 } }, NOW);
  assert.ok(!html.includes('class="tokens"'));
  assert.equal(html, renderCard(base, NOW));
});

test('renderDetail adds a Tokens row after Check with grouped breakdown', () => {
  const html = renderDetail({ ...base, check: 'npm test', usage: withUsage }, NOW);
  assert.ok(html.includes(
    '<dt>Tokens</dt><dd>31,700 tokens <span class="tokens-breakdown">(input 1,000 · cache write 200 · cache read 30,000 · output 500)</span></dd>',
  ));
  assert.ok(html.indexOf('<dt>Check</dt>') < html.indexOf('<dt>Tokens</dt>'));
});

test('renderDetail omits the Tokens row when usage is null or has no finite total', () => {
  assert.ok(!renderDetail({ ...base, usage: null }, NOW).includes('Tokens'));
  assert.ok(!renderDetail({ ...base, usage: { total: 'x', input: 1 } }, NOW).includes('Tokens'));
  assert.ok(!renderDetail(base, NOW).includes('Tokens'));
});

test('renderDetail omits the Tokens row when the total is 0', () => {
  assert.ok(!renderDetail({ ...base, usage: { ...withUsage, total: 0 } }, NOW).includes('Tokens'));
});

test('renderDetail says "1 token" for a total of 1', () => {
  const html = renderDetail({ ...base, usage: { input: 1, cacheWrite: 0, cacheRead: 0, output: 0, total: 1 } }, NOW);
  assert.ok(html.includes('<dd>1 token <span class="tokens-breakdown">'));
});
