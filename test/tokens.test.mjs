import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderTokens } from '../web/tokens.mjs';

const usage = (o = {}) => ({ tasks: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0, ...o });

const summary = {
  total: usage({ tasks: 3, input: 1000, cacheWrite: 500, cacheRead: 1500, output: 250, total: 3250 }),
  agents: [
    { agent: 'alpha', role: 'backend-agent', busy: true, ...usage({ tasks: 2, input: 1000, cacheWrite: 500, cacheRead: 1500, output: 250, total: 3250 }) },
    { agent: 'idle', role: '', busy: false, ...usage({ tasks: 1 }) },
  ],
};

// The cards block ends where the table or the empty-state paragraph begins.
const cardsOf = (html) => {
  const at = [html.indexOf('<table'), html.indexOf('<p class="tok-empty">')].filter((i) => i >= 0);
  return html.slice(0, Math.min(...at));
};

test('stat cards: exact structure, order and values', () => {
  const html = renderTokens(summary);
  assert.equal(cardsOf(html), '<div class="tok-cards">'
    + '<div class="tok-card" data-kind="total" role="group" aria-label="Total: 3,250 tokens"><span class="tok-label">Total</span><span class="tok-value" title="3,250 tokens">3.3k</span></div>'
    + '<div class="tok-card" data-kind="input" role="group" aria-label="Input: 1,000 tokens"><span class="tok-label">Input</span><span class="tok-value" title="1,000 tokens">1k</span></div>'
    + '<div class="tok-card" data-kind="cacheWrite" role="group" aria-label="Cache write: 500 tokens"><span class="tok-label">Cache write</span><span class="tok-value" title="500 tokens">500</span></div>'
    + '<div class="tok-card" data-kind="cacheRead" role="group" aria-label="Cache read: 1,500 tokens"><span class="tok-label">Cache read</span><span class="tok-value" title="1,500 tokens">1.5k</span></div>'
    + '<div class="tok-card" data-kind="output" role="group" aria-label="Output: 250 tokens"><span class="tok-label">Output</span><span class="tok-value" title="250 tokens">250</span></div>'
    + '<div class="tok-card" data-kind="fromCache" role="group" aria-label="From cache: 50% (1,500 of 3,000 tokens sent to the model)"><span class="tok-label">From cache</span><span class="tok-value" title="1,500 of 3,000 tokens sent to the model">50%</span><span class="tok-note">1.5k of 3k tokens sent to the model came from cache</span></div>'
    + '</div>');
  assert.equal((html.match(/data-kind="/g) || []).length, 6);
});

test('per-agent table: exact structure with only agents that have tokens', () => {
  const html = renderTokens(summary);
  const table = html.slice(cardsOf(html).length);
  assert.equal(table, '<table class="tok-table"><caption>Tokens per agent</caption>'
    + '<thead><tr><th scope="col">Agent</th><th scope="col">Role</th>'
    + '<th scope="col" class="num">Tasks</th><th scope="col" class="num">Input</th><th scope="col" class="num">Cache write</th>'
    + '<th scope="col" class="num">Cache read</th><th scope="col" class="num">Output</th><th scope="col" class="num">Total</th>'
    + '<th scope="col" class="num" title="Cache read ÷ (input + cache write + cache read)">From cache</th></tr></thead>'
    + '<tbody><tr data-agent="alpha"><th scope="row">alpha</th><td><span class="role">backend-agent</span></td>'
    + '<td class="num">2</td><td class="num">1,000</td><td class="num">500</td><td class="num">1,500</td>'
    + '<td class="num">250</td><td class="num">3,250</td><td class="num">50%</td></tr></tbody>'
    + '<tfoot><tr><th scope="row">All agents</th><td></td>'
    + '<td class="num">3</td><td class="num">1,000</td><td class="num">500</td><td class="num">1,500</td>'
    + '<td class="num">250</td><td class="num">3,250</td><td class="num">50%</td></tr></tfoot></table>');
  assert.ok(!html.includes('data-agent="idle"'));
  assert.ok(!html.includes('style='));
});

test('agent with no role renders an empty role cell', () => {
  const html = renderTokens({ total: usage({ input: 5, total: 5 }), agents: [{ agent: 'a', role: null, ...usage({ input: 5, total: 5 }) }] });
  assert.ok(html.includes('<th scope="row">a</th><td></td><td class="num">0</td>'));
  assert.ok(!html.includes('class="role"'));
});

test('from cache rounds to a whole percent (half rounds up)', () => {
  const pct = (cacheRead, input) => {
    const html = renderTokens({ total: usage({ input, cacheRead, total: input + cacheRead }), agents: [] });
    return html.match(/data-kind="fromCache"[^>]*><span class="tok-label">From cache<\/span><span class="tok-value"[^>]*>([^<]*)<\/span>/)[1];
  };
  assert.equal(pct(1, 2), '33%');
  assert.equal(pct(2, 1), '67%');
  assert.equal(pct(1, 199), '1%');
  assert.equal(pct(0, 100), '0%');
  assert.equal(pct(100, 0), '100%');
});

test('from cache uses input + cacheWrite + cacheRead as the denominator', () => {
  const html = renderTokens({ total: usage({ input: 100, cacheWrite: 100, cacheRead: 200, total: 400 }), agents: [] });
  assert.ok(html.includes('<span class="tok-value" title="200 of 400 tokens sent to the model">50%</span><span class="tok-note">200 of 400 tokens sent to the model came from cache</span>'));
});

test('from cache note and value title say "tokens sent to the model", not jargon', () => {
  const html = renderTokens({ total: usage({ input: 1000, cacheWrite: 500, cacheRead: 1500, total: 3250 }), agents: [] });
  assert.ok(html.includes('<span class="tok-value" title="1,500 of 3,000 tokens sent to the model">50%</span>'));
  assert.ok(html.includes('<span class="tok-note">1.5k of 3k tokens sent to the model came from cache</span>'));
  assert.ok(!html.includes('input-side'));
  assert.ok(!html.includes('were cache reads'));
});

test('every stat card is a labelled group carrying the exact count', () => {
  const html = renderTokens(summary);
  const labels = [...html.matchAll(/<div class="tok-card" data-kind="\w+" role="group" aria-label="([^"]*)">/g)].map((m) => m[1]);
  assert.deepEqual(labels, [
    'Total: 3,250 tokens',
    'Input: 1,000 tokens',
    'Cache write: 500 tokens',
    'Cache read: 1,500 tokens',
    'Output: 250 tokens',
    'From cache: 50% (1,500 of 3,000 tokens sent to the model)',
  ]);
  assert.equal((html.match(/role="group"/g) || []).length, 6);
});

test('from cache aria-label says "no input yet" when there is no input', () => {
  const html = renderTokens({ total: usage({ output: 40, total: 40 }), agents: [] });
  assert.ok(html.includes('<div class="tok-card" data-kind="fromCache" role="group" aria-label="From cache: no input yet">'));
  assert.ok(!html.includes('sent to the model'));
});

test('aria-label values are escaped: no raw quotes, angle brackets or ampersands', () => {
  const html = renderTokens({ total: usage({ input: 1234567, total: 1234567 }), agents: [] });
  assert.ok(html.includes('aria-label="Input: 1,234,567 tokens"'));
  for (const [, value] of html.matchAll(/aria-label="([^"]*)"/g)) {
    assert.ok(!/[<>"&]/.test(value), `raw markup in aria-label: ${value}`);
  }
});

test('from cache with no input says "No input yet" and has no value title', () => {
  const html = renderTokens({ total: usage({ output: 40, total: 40 }), agents: [{ agent: 'a', role: 'r', ...usage({ output: 40, total: 40 }) }] });
  assert.ok(html.includes('<span class="tok-value">—</span><span class="tok-note">No input yet</span>'));
  assert.ok(!html.includes('input-side tokens'));
  assert.ok(!/<span class="tok-value" title="[^"]*">—</.test(html));
  assert.ok(html.includes('<td class="num">—</td>'));
  assert.equal((html.match(/—/g) || []).length, 3); // card, agent row, footer
});

test('From cache table header carries the formula as its title', () => {
  const html = renderTokens(summary);
  assert.ok(html.includes('<th scope="col" class="num" title="Cache read ÷ (input + cache write + cache read)">From cache</th>'));
  assert.equal((html.match(/<th scope="col" class="num" title=/g) || []).length, 1);
});

test('empty state: no agents, or no agent with tokens, shows the message instead of the table', () => {
  for (const s of [
    { total: usage(), agents: [] },
    { total: usage(), agents: [{ agent: 'a', role: 'r', ...usage({ tasks: 4 }) }] },
  ]) {
    const html = renderTokens(s);
    assert.equal(html.slice(cardsOf(html).length), '<p class="tok-empty">No token usage yet</p>');
    assert.ok(!html.includes('<table'));
  }
});

test('missing, null and non-finite input is treated as zero', () => {
  const html = renderTokens({ total: { input: NaN, output: Infinity, total: null }, agents: [null, { agent: 'x', input: '5', total: -3 }] });
  assert.equal(html.slice(cardsOf(html).length), '<p class="tok-empty">No token usage yet</p>');
  assert.ok(html.includes('data-kind="input" role="group" aria-label="Input: 0 tokens"><span class="tok-label">Input</span><span class="tok-value" title="0 tokens">0</span>'));
  assert.equal(renderTokens(null), renderTokens({}));
  assert.equal(renderTokens(undefined), renderTokens({}));
  assert.equal(renderTokens({ total: usage({ total: 0 }), agents: 'nope' }), renderTokens({}));
});

test('counts are grouped with commas in the table and full-precision in titles', () => {
  const big = usage({ tasks: 1234, input: 1234567, cacheWrite: 0, cacheRead: 0, output: 9, total: 1234576 });
  const html = renderTokens({ total: big, agents: [{ agent: 'a', role: 'r', ...big }] });
  assert.ok(html.includes('<td class="num">1,234</td><td class="num">1,234,567</td><td class="num">0</td>'));
  assert.ok(html.includes('<td class="num">1,234,576</td>'));
  assert.ok(html.includes('title="1,234,576 tokens">1.2M</span>'));
});

test('agent name and role are escaped, including quotes and ampersands', () => {
  const evil = `<script>alert("x")</script>&'`;
  const html = renderTokens({
    total: usage({ input: 1, total: 1 }),
    agents: [{ agent: evil, role: evil, ...usage({ input: 1, total: 1 }) }],
  });
  const escaped = '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;';
  assert.ok(!html.includes('<script'));
  assert.ok(html.includes(`<tr data-agent="${escaped}"><th scope="row">${escaped}</th>`));
  assert.ok(html.includes(`<span class="role">${escaped}</span>`));
  assert.ok(!html.includes('style='));
});

test('attribute values in the stat cards are escaped as well', () => {
  const html = renderTokens({ total: usage({ input: 7, total: 7 }), agents: [] });
  assert.ok(html.includes('title="7 tokens">7</span>'));
  assert.ok(!/<script|on[a-z]+=/i.test(html));
});
