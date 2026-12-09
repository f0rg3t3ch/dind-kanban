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

export function renderCard(task, nowMs) {
  const t = task ?? {};
  const resultText = t.result ?? t.error ?? '';
  const classes = t.fromTask ? 'card sub' : 'card';
  const files = Array.isArray(t.files) && t.files.length > 0
    ? `<ul class="files">${t.files.map((f) => `<li>${text(f)}</li>`).join('')}</ul>`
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
    `<time class="age" datetime="${text(t.updatedAt)}">${text(formatAge(t.updatedAt, nowMs))}</time>`,
    '</div>',
    `<p class="result">${text(resultText)}</p>`,
    '</article>',
  ].join('');
}

const empty = (v) => v == null || v === '';

// One <dt>/<dd> row, or '' when the value is null or empty.
const row = (label, valueHtml, value) => (empty(value) ? '' : `<dt>${label}</dt><dd>${valueHtml}</dd>`);

// Details dialog body for one task. nowMs is used only for history ages.
export function renderDetail(task, nowMs) {
  const t = task ?? {};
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
    + `<span class="agent-name">${text(name)}</span>`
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
