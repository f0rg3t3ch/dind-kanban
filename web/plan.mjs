// Pure renderer for the plan panel: overall progress, a count per column and one row per root task.
// Every interpolated value goes through escapeHtml. Task text is untrusted.
import { escapeHtml, formatTokens, tokenLabel } from './render.mjs';

export const COLUMNS = ['assigned', 'working', 'done', 'blocked', 'cancelled'];
const LABELS = { assigned: 'Assigned', working: 'Working', done: 'Done', blocked: 'Blocked', cancelled: 'Cancelled' };

// Missing, null or non-numeric counts read as 0.
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const count = (byColumn, col) => num(byColumn?.[col]);

// Token total for a usage object; missing or non-numeric reads as 0.
const tokenTotal = (usage) => num(usage?.total);

// The short visible form, matching the visible text: '1 token', '48.2k tokens'.
const tokenShort = (tok) => (tok === 1 ? '1 token' : `${formatTokens(tok)} tokens`);

function renderRoot(root) {
  const kids = root.children ?? {};
  const n = num(kids.total);
  const d = count(kids.byColumn, 'done');
  const tok = tokenTotal(root.tokens);
  const role = root.role ? String(root.role) : '';
  const status = Object.hasOwn(LABELS, root.column) ? LABELS[root.column] : '';

  const roleAttr = role ? ` data-role="${escapeHtml(role)}"` : '';
  const roleSpan = role ? `<span class="role">${escapeHtml(role)}</span>` : '';
  const statusSpan = status ? `<span class="plan-status">${escapeHtml(status)}</span>` : '';
  const frac = n > 0 ? `<span class="plan-frac">${d}/${n}</span>` : '';
  const tokSpan = tok > 0
    ? `<span class="tokens" title="${escapeHtml(tokenLabel(tok))}">${escapeHtml(tokenShort(tok))}</span>`
    : '';
  const childProgress = n > 0
    ? `<progress class="plan-child-progress" max="${n}" value="${d}" aria-label="${d} of ${n} subtasks done"></progress>`
    : '';

  // Accessible name: goal, agent, role, status, subtask count, tokens. Empty parts are skipped.
  // The subtask and token wording match the visible text (WCAG 2.5.3 label in name).
  const label = [
    root.goal,
    root.agent,
    role,
    status,
    n > 0 ? `${d}/${n} subtasks done` : '',
    tok > 0 ? tokenShort(tok) : '',
  ].filter(Boolean).map(String).join(', ');

  const inner = [
    `<span class="plan-goal" title="${escapeHtml(root.goal)}">${escapeHtml(root.goal)}</span>`,
    `<span class="agent">${escapeHtml(root.agent)}</span>`,
    roleSpan,
    statusSpan,
    frac,
    tokSpan,
  ].filter(Boolean).join(' ');

  return `<li data-column="${escapeHtml(root.column)}"${roleAttr}>`
    + `<button type="button" class="plan-root" data-open="${escapeHtml(root.id)}" aria-haspopup="dialog" `
    + `aria-label="${escapeHtml(label)}">${inner}</button>${childProgress}</li>`;
}

export function renderPlan(summary) {
  const s = summary ?? {};
  const by = s.byColumn ?? {};
  const done = count(by, 'done');
  // Cancelled tasks are left out of the denominator. Never negative.
  const D = Math.max(0, num(s.total) - count(by, 'cancelled'));
  const pct = D > 0 ? Math.round((done / D) * 100) : 0;
  const tok = tokenTotal(s.tokens);

  const pctText = D > 0 ? `${pct}% done` : 'No active tasks';
  const tokSpan = tok > 0
    ? `<span class="plan-tokens" title="${escapeHtml(tokenLabel(tok))}">${escapeHtml(tokenShort(tok))} used</span>`
    : '';
  const head = `<div class="plan-head"><h2 id="plan-title">Plan</h2>`
    + `<span class="plan-pct">${escapeHtml(pctText)}</span>${tokSpan}</div>`;
  const progressLabel = D > 0 ? `${done} of ${D} tasks done` : 'No active tasks';
  const progress = `<progress class="plan-progress" max="${Math.max(D, 1)}" value="${done}" `
    + `aria-label="${escapeHtml(progressLabel)}"></progress>`;
  const columns = `<ul class="plan-columns">${COLUMNS.map((c) =>
    `<li data-column="${c}"><span class="plan-count">${count(by, c)}</span> <span class="plan-label">${LABELS[c]}</span></li>`
  ).join('')}</ul>`;

  const roots = (Array.isArray(s.roots) ? s.roots : []).filter((r) => r && typeof r === 'object');
  const list = roots.length === 0
    ? '<p class="plan-empty">No tasks yet</p>'
    : `<ul class="plan-roots">${roots.map(renderRoot).join('')}</ul>`;

  return [head, progress, columns, list].join('\n');
}
