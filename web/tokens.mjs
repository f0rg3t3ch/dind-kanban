// Pure rendering of the token usage summary -> HTML string: stat cards and a per-agent table.
// No DOM APIs, so it runs in node:test and the browser. Every value goes through escapeHtml.
// Missing or non-finite numbers count as 0; negative numbers are clamped to 0.

import { escapeHtml, formatTokens, groupDigits, tokenLabel } from './render.mjs';

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
const obj = (v) => (v && typeof v === 'object' ? v : {});

// Usage with every count a finite, non-negative number.
const usage = (u) => {
  const x = obj(u);
  return {
    tasks: num(x.tasks),
    input: num(x.input),
    cacheWrite: num(x.cacheWrite),
    cacheRead: num(x.cacheRead),
    output: num(x.output),
    total: num(x.total),
  };
};

// Input-side tokens: everything that was fed to the model.
const inputSide = (x) => x.input + x.cacheWrite + x.cacheRead;

// Share of input-side tokens that came from the cache, as a whole percent; '—' when there is no input.
const fromCacheText = (x) => {
  const d = inputSide(x);
  return d === 0 ? '—' : `${Math.round((x.cacheRead / d) * 100)}%`;
};

const card = (kind, label, n) =>
  `<div class="tok-card" data-kind="${escapeHtml(kind)}" role="group" aria-label="${escapeHtml(`${label}: ${tokenLabel(n)}`)}">`
  + `<span class="tok-label">${escapeHtml(label)}</span>`
  + `<span class="tok-value" title="${escapeHtml(tokenLabel(n))}">${escapeHtml(formatTokens(n))}</span>`
  + '</div>';

const fromCacheCard = (x) => {
  const d = inputSide(x);
  const hasInput = d > 0;
  const title = hasInput ? ` title="${escapeHtml(`${groupDigits(x.cacheRead)} of ${groupDigits(d)} tokens sent to the model`)}"` : '';
  const note = hasInput
    ? `${formatTokens(x.cacheRead)} of ${formatTokens(d)} tokens sent to the model came from cache`
    : 'No input yet';
  const aria = hasInput
    ? `From cache: ${fromCacheText(x)} (${groupDigits(x.cacheRead)} of ${groupDigits(d)} tokens sent to the model)`
    : 'From cache: no input yet';
  return `<div class="tok-card" data-kind="fromCache" role="group" aria-label="${escapeHtml(aria)}">`
    + '<span class="tok-label">From cache</span>'
    + `<span class="tok-value"${title}>${escapeHtml(fromCacheText(x))}</span>`
    + `<span class="tok-note">${escapeHtml(note)}</span>`
    + '</div>';
};

const numCells = (x) =>
  [groupDigits(x.tasks), groupDigits(x.input), groupDigits(x.cacheWrite),
    groupDigits(x.cacheRead), groupDigits(x.output), groupDigits(x.total), fromCacheText(x)]
    .map((c) => `<td class="num">${escapeHtml(c)}</td>`)
    .join('');

const HEADERS = ['Tasks', 'Input', 'Cache write', 'Cache read', 'Output', 'Total', 'From cache'];
const HEADER_TITLES = { 'From cache': 'Cache read ÷ (input + cache write + cache read)' };

const table = (agents, total) => {
  const head = '<thead><tr><th scope="col">Agent</th><th scope="col">Role</th>'
    + HEADERS.map((h) => {
      const title = HEADER_TITLES[h] ? ` title="${escapeHtml(HEADER_TITLES[h])}"` : '';
      return `<th scope="col" class="num"${title}>${escapeHtml(h)}</th>`;
    }).join('')
    + '</tr></thead>';
  const rows = agents.map(({ name, role, x }) =>
    `<tr data-agent="${escapeHtml(name)}">`
    + `<th scope="row">${escapeHtml(name)}</th>`
    + `<td>${role ? `<span class="role">${escapeHtml(role)}</span>` : ''}</td>`
    + numCells(x)
    + '</tr>').join('');
  const foot = '<tfoot><tr><th scope="row">All agents</th><td></td>' + numCells(total) + '</tr></tfoot>';
  return '<table class="tok-table"><caption>Tokens per agent</caption>'
    + head + `<tbody>${rows}</tbody>` + foot + '</table>';
};

// summary: { total: usage, agents: [{ agent, role, busy, ...usage }] }. Agents with no tokens are left out of the table.
export function renderTokens(summary) {
  const s = obj(summary);
  const total = usage(s.total);
  const agents = (Array.isArray(s.agents) ? s.agents : [])
    .map((a) => ({ name: obj(a).agent ?? '', role: obj(a).role ?? '', x: usage(a) }))
    .filter(({ x }) => x.total > 0);

  const cards = '<div class="tok-cards">'
    + card('total', 'Total', total.total)
    + card('input', 'Input', total.input)
    + card('cacheWrite', 'Cache write', total.cacheWrite)
    + card('cacheRead', 'Cache read', total.cacheRead)
    + card('output', 'Output', total.output)
    + fromCacheCard(total)
    + '</div>';

  return cards + (agents.length === 0
    ? '<p class="tok-empty">No token usage yet</p>'
    : table(agents, total));
}
