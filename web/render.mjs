// Pure rendering: board state -> HTML strings. No DOM APIs, so it runs in node:test and the browser.
// Every interpolated value goes through escapeHtml, attributes included. Task text is untrusted.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
}

const UNITS = [
  ['d', 86400],
  ['h', 3600],
  ['m', 60],
  ['s', 1],
];

// Age since fromIso relative to nowMs: '12s', '5m', '3h', '2d'. '' if the date is invalid.
// A timestamp in the future counts as 0s.
export function formatAge(fromIso, nowMs) {
  const from = Date.parse(fromIso);
  if (!Number.isFinite(from) || !Number.isFinite(nowMs)) return '';
  const secs = Math.max(0, Math.floor((nowMs - from) / 1000));
  for (const [unit, size] of UNITS) {
    if (secs >= size) return `${Math.floor(secs / size)}${unit}`;
  }
  return '0s';
}

const text = (v) => escapeHtml(v ?? '');

// Token count as a short string: '999', '1.5k', '12k', '2.5M', '1.2B'. '' for non-finite or negative input.
// Each unit is tried after rounding, so 999950 becomes '1M' rather than '1000k' and 999950000 becomes '1B'.
export function formatTokens(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  const fmt = (v) => v.toFixed(1).replace(/\.0$/, '');
  if (n < 1000) return String(n);
  if (n < 1e6) {
    const k = Number((n / 1e3).toFixed(1));
    if (k < 1000) return `${fmt(k)}k`;
  }
  if (n < 1e9) {
    const m = Number((n / 1e6).toFixed(1));
    if (m < 1000) return `${fmt(m)}M`;
  }
  return `${fmt(n / 1e9)}B`;
}

// Thousands-grouped integer, e.g. 1234567 -> '1,234,567'. '' for non-finite or negative input.
// Beyond MAX_SAFE_INTEGER, String() would give exponent notation, so BigInt prints every digit.
export function groupDigits(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  const digits = n > Number.MAX_SAFE_INTEGER || !Number.isInteger(n)
    ? BigInt(Math.floor(n)).toString()
    : String(n);
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// Long form for titles and the details dialog: '1 token', '0 tokens', '31,700 tokens'.
export function tokenLabel(n) {
  return `${n === 1 ? '1 token' : groupDigits(n) + ' tokens'}`;
}

// Short form for the card: '1 token', '48.2k tokens'.
const shortTokenLabel = (n) => (n === 1 ? '1 token' : `${formatTokens(n)} tokens`);

// The usage object when it has a finite, non-negative total; null otherwise.
const validUsage = (u) => (u && typeof u === 'object' && Number.isFinite(u.total) && u.total >= 0 ? u : null);

export function renderCard(task, nowMs) {
  const t = task ?? {};
  const resultText = t.result ?? t.error ?? '';
  const classes = t.fromTask ? 'card sub' : 'card';
  const files = Array.isArray(t.files) && t.files.length > 0
    ? `<ul class="files">${t.files.map((f) => `<li>${text(f)}</li>`).join('')}</ul>`
    : '';
  const usage = validUsage(t.usage);
  const tokens = usage && usage.total > 0
    ? `<span class="tokens" title="${text(tokenLabel(usage.total))}">${text(shortTokenLabel(usage.total))}</span>`
    : '';
  return [
    `<article class="${escapeHtml(classes)}" tabindex="0" role="button" aria-haspopup="dialog" data-id="${text(t.id)}" data-role="${text(t.role)}" data-column="${text(t.column)}">`,
    '<div class="card-top">',
    `<span class="agent">${text(t.agent)}</span>`,
    `<span class="role">${text(t.role)}</span>`,
    '</div>',
    `<p class="goal" title="${text(t.goal)}">${text(t.goal)}</p>`,
    files,
    '<div class="meta">',
    `<span class="repo">${text(t.repo)}</span>`,
    tokens,
    `<time class="age" datetime="${text(t.updatedAt)}">${text(formatAge(t.updatedAt, nowMs))}</time>`,
    '</div>',
    `<p class="result">${text(resultText)}</p>`,
    '</article>',
  ].join('');
}

const empty = (v) => v == null || v === '';

// One <dt>/<dd> row, or '' when the value is null or empty.
const row = (label, valueHtml, value) => (empty(value) ? '' : `<dt>${label}</dt><dd>${valueHtml}</dd>`);

// Total plus per-kind breakdown for the details dialog, e.g. '1,500 (input 1,000 · ...)'.
const tokensHtml = (u) => (u
  ? `${text(tokenLabel(u.total))} <span class="tokens-breakdown">(input ${text(groupDigits(u.input))}`
    + ` · cache write ${text(groupDigits(u.cacheWrite))} · cache read ${text(groupDigits(u.cacheRead))}`
    + ` · output ${text(groupDigits(u.output))})</span>`
  : '');

// Details dialog body for one task. nowMs is used only for history ages.
export function renderDetail(task, nowMs) {
  const t = task ?? {};
  const usage = validUsage(t.usage);
  const isError = !empty(t.error) && empty(t.result);
  const resultText = isError ? t.error : t.result;
  const fileItems = Array.isArray(t.files) ? t.files.filter((f) => typeof f === 'string') : [];
  const files = fileItems.length > 0
    ? `<ul class="files">${fileItems.map((f) => `<li>${text(f)}</li>`).join('')}</ul>`
    : '';
  const meta = [
    row('ID', text(t.id), t.id),
    row('Agent', text(t.agent), t.agent),
    row('Role', text(t.role), t.role),
    row('Repo', text(t.repo), t.repo),
    row('Column', text(t.column), t.column),
    row('From', text(t.from), t.from),
    row('Check', `<code>${text(t.check)}</code>`, t.check),
    row('Tokens', tokensHtml(usage), usage && usage.total > 0 ? usage.total : null),
    row('Parent', `<button type="button" class="detail-parent" data-open="${text(t.fromTask)}">${text(t.fromTask)}</button>`, t.fromTask),
  ].join('');
  const result = empty(resultText) ? '' : [
    `<section class="detail-result"><h3>${isError ? 'Error' : 'Result'}</h3>`,
    `<p>${text(resultText)}</p></section>`,
  ].join('');
  const open = empty(t.open) || t.open === false ? '' : [
    '<section class="detail-open"><h3>Open</h3>',
    `<p>${text(t.open)}</p></section>`,
  ].join('');
  const entries = Array.isArray(t.history)
    ? t.history.filter((h) => h && typeof h === 'object' && typeof h.column === 'string' && h.column !== '')
    : [];
  const history = entries.length > 0
    ? `<ol class="detail-history">${entries.map((e) => `<li data-column="${text(e.column)}">${text(e.column)} `
      + `<time datetime="${text(e.ts)}">${text(formatAge(e.ts, nowMs))}</time></li>`).join('')}</ol>`
    : '';
  return [
    `<div class="detail" data-column="${text(t.column)}">`,
    `<h2 id="detail-title" class="detail-goal">${text(t.goal)}</h2>`,
    meta ? `<dl class="detail-meta">${meta}</dl>` : '',
    files,
    result,
    open,
    history,
    '</div>',
  ].join('');
}

export function renderAgent(name, task) {
  const busy = task != null;
  const role = busy && task.role ? text(task.role) : '';
  const roleAttr = role ? ` data-role="${role}"` : '';
  const roleSpan = role ? `<span class="role" title="${role}">${role}</span>` : '';
  const goal = busy ? text(task.goal) : '';
  const taskSpan = busy
    ? `<span class="agent-task" title="${goal}">${goal}</span>`
    : '<span class="agent-task">idle</span>';
  return `<div class="agent" data-busy="${busy ? 'true' : 'false'}"${roleAttr}>`
    + `<span class="agent-name" title="${text(name)}">${text(name)}</span>`
    + roleSpan
    + taskSpan
    + '</div>';
}

const time = (iso) => {
  const n = Date.parse(iso);
  return Number.isNaN(n) ? 0 : n;
};

// Tasks in one column, newest updatedAt first.
export function columnOf(state, col) {
  const tasks = state && state.tasks && typeof state.tasks === 'object' ? Object.values(state.tasks) : [];
  return tasks
    .filter((t) => t && t.column === col)
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
}
