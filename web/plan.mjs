// Pure renderer for the plan panel: overall progress, a count per column and one row per root task.
// Every interpolated value goes through escapeHtml. Task text is untrusted.
import { escapeHtml } from './render.mjs';

export const COLUMNS = ['assigned', 'working', 'done', 'blocked', 'cancelled'];
const LABELS = { assigned: 'Assigned', working: 'Working', done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' };

// Missing, null or non-numeric counts read as 0.
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const count = (byColumn, col) => num(byColumn?.[col]);

function renderRoot(root) {
  const kids = root.children ?? {};
  const n = num(kids.total);
  const d = count(kids.byColumn, 'done');
  const role = root.role ? `<span class="role">${escapeHtml(root.role)}</span>` : '';
  const frac = n > 0 ? `<span class="plan-frac">${d}/${n}</span>` : '';
  const childProgress = n > 0
    ? `<progress class="plan-child-progress" max="${n}" value="${d}" aria-label="${d} of ${n} subtasks done"></progress>`
    : '';
  return `<li data-column="${escapeHtml(root.column)}"><button type="button" class="plan-root" data-open="${escapeHtml(root.id)}">`
    + `<span class="plan-goal" title="${escapeHtml(root.goal)}">${escapeHtml(root.goal)}</span>`
    + `<span class="agent">${escapeHtml(root.agent)}</span>${role}${frac}</button>${childProgress}</li>`;
}

export function renderPlan(summary) {
  const s = summary ?? {};
  const by = s.byColumn ?? {};
  const done = count(by, 'done');
  // Cancelled tasks are left out of the denominator. Never negative.
  const D = Math.max(0, num(s.total) - count(by, 'cancelled'));
  const pct = D > 0 ? Math.round((done / D) * 100) : 0;

  const head = `<div class="plan-head"><h2 id="plan-title">Plan</h2>`
    + `<span class="plan-pct">${done} of ${D} done · ${pct}%</span></div>`;
  const progress = `<progress class="plan-progress" max="${Math.max(D, 1)}" value="${done}" `
    + `aria-label="${done} of ${D} tasks done"></progress>`;
  const columns = `<ul class="plan-columns">${COLUMNS.map((c) =>
    `<li data-column="${c}"><span class="plan-count">${count(by, c)}</span> <span class="plan-label">${LABELS[c]}</span></li>`
  ).join('')}</ul>`;

  const roots = (Array.isArray(s.roots) ? s.roots : []).filter((r) => r && typeof r === 'object');
  const list = roots.length === 0
    ? '<p class="plan-empty">No tasks yet</p>'
    : `<ul class="plan-roots">${roots.map(renderRoot).join('')}</ul>`;

  return [head, progress, columns, list].join('\n');
}
