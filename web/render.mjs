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
  if (Number.isNaN(from) || typeof nowMs !== 'number' || Number.isNaN(nowMs)) return '';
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
    `<article class="${escapeHtml(classes)}" data-id="${text(t.id)}" data-role="${text(t.role)}" data-column="${text(t.column)}">`,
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

export function renderAgent(name, task) {
  const busy = task != null;
  return `<div class="agent" data-busy="${busy ? 'true' : 'false'}">`
    + `<span class="agent-name">${text(name)}</span>`
    + `<span class="agent-task">${busy ? text(task.goal) : 'idle'}</span>`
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
