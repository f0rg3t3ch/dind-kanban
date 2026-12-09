// Browser client: loads the board over SSE, renders it, and animates cards live.
// All markup comes from render.mjs, which escapes every value. Task text is never assigned raw.
import { renderCard, renderAgent, renderDetail, columnOf, formatAge } from './render.mjs';
import { renderNetwork } from './network.mjs';
import { summarizePlan } from './plan-summary.mjs';
import { renderPlan } from './plan.mjs';
import { initTabs } from './tabs.mjs';
import { summarizeTokens } from './token-summary.mjs';
import { renderTokens } from './tokens.mjs';

const MOVE_MS = 400;
const FLASH_MS = 1000;
const RETRY_MS = 3000;
const AGE_MS = 15000;
const STREAM_URL = '/api/stream';
const HASH_PREFIX = '#task=';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// In-memory board state, replaced on every 'board' event.
let state = { tasks: {}, agents: {} };

const conn = document.getElementById('conn');
const agentsEl = document.getElementById('agents');
const planEl = document.getElementById('plan');
const tokensBody = document.querySelector('#tokens .tokens-body');
let storage = null; // localStorage, or null when the browser blocks it
try {
  storage = window.localStorage ?? null;
} catch {
  storage = null;
}
const tabs = initTabs(document.querySelector('[role="tablist"]'), { storage });
const netWrap = document.querySelector('#network .net-wrap');
const boardEl = document.getElementById('board');
const detailEl = document.getElementById('detail');
const detailBody = detailEl.querySelector('.detail-body');
let openId = null; // id of the task shown in the details dialog, or null
let detailHtml = null; // markup last rendered into the dialog body, to skip identical re-renders
let planHtml = null; // markup last rendered into the plan view, so unchanged plans keep focus and scroll
let tokensHtml = null; // markup last rendered into the tokens view, so unchanged tokens keep scroll position
let opener = null; // element that had focus when the dialog opened, to return focus to on close
let openerKey = null; // data-open of opener when it was a plan row: the plan re-renders, so it is looked up again on close
let firstBoard = true;
const cols = new Map();
for (const colEl of document.querySelectorAll('#board section.column[data-column]')) {
  cols.set(colEl.dataset.column, colEl);
}

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function setConn(name) {
  conn.dataset.state = name;
  conn.textContent = name;
}

function parse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function refreshCounts() {
  for (const [name, colEl] of cols) {
    colEl.querySelector('.count').textContent = String(columnOf(state, name).length);
  }
}

function renderAgents() {
  agentsEl.innerHTML = Object.keys(state.agents)
    .sort()
    .map((name) => {
      const taskId = state.agents[name]?.taskId;
      const task = taskId ? state.tasks[taskId] ?? null : null;
      return renderAgent(name, task);
    })
    .join('');
}

function renderNetworkView() {
  netWrap.innerHTML = renderNetwork(state, Date.now());
}

function renderPlanView() {
  if (!planEl) return;
  const html = renderPlan(summarizePlan(state));
  if (html === planHtml) return;
  planHtml = html;
  planEl.innerHTML = html;
}

function renderTokensView() {
  if (!tokensBody) return;
  const html = renderTokens(summarizeTokens(state));
  if (html === tokensHtml) return;
  tokensHtml = html;
  tokensBody.innerHTML = html;
}

function updateTitle() {
  document.title = `Mesh Kanban (${columnOf(state, 'working').length} working)`;
}

// Full render: every column's cards, counts, agents and title.
function renderAll() {
  const now = Date.now();
  for (const [name, colEl] of cols) {
    colEl.querySelector('.cards').innerHTML = columnOf(state, name)
      .map((t) => renderCard(t, now))
      .join('');
  }
  refreshCounts();
  renderAgents();
  updateTitle();
  renderNetworkView();
  renderPlanView();
  renderTokensView();
}

function findCard(id) {
  for (const el of document.querySelectorAll('#board .card')) {
    if (el.dataset.id === id) return el;
  }
  return null;
}

// Build a card element from renderCard's markup via a <template>.
function buildCard(task) {
  const tpl = document.createElement('template');
  tpl.innerHTML = renderCard(task, Date.now());
  return tpl.content.firstElementChild;
}

// Insert a card at its sorted position (columnOf order) in its column.
function insertCard(task) {
  const colEl = cols.get(task.column);
  if (!colEl) return null;
  const container = colEl.querySelector('.cards');
  const list = columnOf(state, task.column);
  const idx = list.findIndex((t) => t.id === task.id);
  const nextId = idx >= 0 && idx < list.length - 1 ? list[idx + 1].id : null;
  const next = nextId === null
    ? null
    : [...container.children].find((c) => c.dataset.id === nextId) ?? null;
  const el = buildCard(task);
  container.insertBefore(el, next);
  return el;
}

// FLIP: el is already in its new place; slide it from oldRect to there.
function animateMove(el, oldRect) {
  if (reduceMotion()) return;
  const newRect = el.getBoundingClientRect();
  const dx = oldRect.left - newRect.left;
  const dy = oldRect.top - newRect.top;
  if (dx === 0 && dy === 0) return;

  el.classList.add('moving');
  el.style.transition = 'none';
  el.style.transform = `translate(${dx}px, ${dy}px)`;
  void el.getBoundingClientRect(); // force reflow at the old spot
  el.style.transition = `transform ${MOVE_MS}ms ease`;
  el.style.transform = '';

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    el.classList.remove('moving');
    el.style.transition = '';
    el.style.transform = '';
    el.removeEventListener('transitionend', finish);
  };
  el.addEventListener('transitionend', finish);
  setTimeout(finish, MOVE_MS + 100);
}

function flash(el) {
  el.classList.add('flash');
  const off = () => el.classList.remove('flash');
  el.addEventListener('animationend', off, { once: true });
  setTimeout(off, FLASH_MS + 100); // fallback when animations are disabled
}

// The task id in the URL hash (#task=<id>), or null.
function hashTaskId() {
  const h = window.location.hash ?? '';
  if (!h.startsWith(HASH_PREFIX)) return null;
  try {
    return decodeURIComponent(h.slice(HASH_PREFIX.length));
  } catch {
    return null;
  }
}

// Show a task in the details dialog and point the URL hash at it. Unknown ids are ignored.
function openTask(id) {
  const task = state.tasks[id];
  if (!task) return;
  if (!detailEl.open) {
    opener = document.activeElement ?? null;
    openerKey = opener?.classList?.contains('plan-root') ? opener.dataset.open ?? null : null;
  }
  openId = id;
  paintDetail(task);
  if (!detailEl.open) detailEl.showModal();
  window.location.hash = HASH_PREFIX + encodeURIComponent(id);
}

// Render the task into the dialog body. Identical markup is not written again. When the markup
// changes, the focused control inside the body is replaced: focus goes back to the control with
// the same class and data-open, or to the close button when there is no match.
function paintDetail(task) {
  const html = renderDetail(task, Date.now());
  if (html === detailHtml) return;
  const active = document.activeElement;
  const inBody = active && active !== detailEl && detailBody.contains(active);
  const cls = inBody ? active.getAttribute('class') : null;
  const open = inBody ? active.dataset.open : undefined;
  detailBody.innerHTML = html;
  detailHtml = html;
  if (!inBody) return;
  const same = [...detailBody.querySelectorAll('*')].find((el) => el.getAttribute('class') === cls
    && el.dataset.open === open);
  (same ?? detailEl.querySelector('.detail-close'))?.focus();
}

// Keep an open dialog in step with its task: re-render it, or close it if the task is gone.
function refreshDetail() {
  if (openId === null || !detailEl.open) return;
  const task = state.tasks[openId];
  if (task) paintDetail(task);
  else detailEl.close();
}

function applyBoard(data) {
  state = {
    tasks: isObject(data.tasks) ? data.tasks : {},
    agents: isObject(data.agents) ? data.agents : {},
  };
  renderAll();
  refreshDetail();
  if (firstBoard) {
    firstBoard = false;
    const id = hashTaskId();
    if (id !== null) openTask(id);
  }
}

// One task changed: update state, then move or patch only that card.
function applyTask(data) {
  if (isObject(data.agents)) state.agents = data.agents;

  const task = data.task;
  if (!isObject(task) || typeof task.id !== 'string') {
    renderAgents();
    renderNetworkView();
    renderPlanView();
    renderTokensView();
    return;
  }

  if (data.event?.type === 'usage' && patchCardInPlace(task)) {
    renderPlanView();
    renderTokensView();
    refreshDetail();
    return;
  }

  const id = task.id;
  const oldEl = findCard(id);
  const oldRect = oldEl ? oldEl.getBoundingClientRect() : null;
  const oldCol = oldEl ? oldEl.dataset.column : null;

  state.tasks[id] = task;
  oldEl?.remove();

  const el = insertCard(task);
  if (el) {
    flash(el);
    if (oldRect && oldCol !== task.column) animateMove(el, oldRect);
  }

  refreshCounts();
  renderAgents();
  updateTitle();
  renderNetworkView();
  renderPlanView();
  renderTokensView();
  refreshDetail();
}

// A usage event changes only the token count: swap the card's markup where it sits, with no
// flash or move, and keep focus on it. Returns false when the card is not in the task's column,
// so the caller takes the full path.
function patchCardInPlace(task) {
  const oldEl = findCard(task.id);
  if (!oldEl || oldEl.dataset.column !== task.column) return false;

  const hadFocus = oldEl.contains(document.activeElement);
  state.tasks[task.id] = task;
  const el = buildCard(task);
  oldEl.replaceWith(el);
  if (hadFocus) el.focus();
  return true;
}

function updateAges() {
  const now = Date.now();
  for (const el of document.querySelectorAll('#board .card .age')) {
    el.textContent = formatAge(el.getAttribute('datetime'), now);
  }
  // Only the times are rewritten: re-rendering the dialog would steal focus from its controls.
  for (const el of document.querySelectorAll('#detail .detail-history time')) {
    el.textContent = formatAge(el.getAttribute('datetime'), now);
  }
  renderNetworkView();
}

let es = null;
let retryTimer = null;

function scheduleReconnect() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, RETRY_MS);
}

function connect() {
  es = new EventSource(STREAM_URL);

  es.addEventListener('open', () => setConn('live'));

  es.addEventListener('board', (e) => {
    setConn('live');
    const data = parse(e.data);
    if (isObject(data)) applyBoard(data);
  });

  es.addEventListener('task', (e) => {
    const data = parse(e.data);
    if (isObject(data)) applyTask(data);
  });

  es.addEventListener('error', () => {
    if (es.readyState === EventSource.CLOSED) {
      setConn('offline');
      es.close();
      scheduleReconnect();
    } else if (es.readyState === EventSource.CONNECTING) {
      setConn('connecting');
    }
  });
}

// Opening: clicks and Enter/Space on a card, and links inside the dialog (parent task).
boardEl.addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (card) openTask(card.dataset.id);
});

boardEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest('.card');
  if (!card) return;
  e.preventDefault();
  openTask(card.dataset.id);
});

// Plan panel: a root row's button opens that task. Enter/Space work natively on <button>.
planEl?.addEventListener('click', (e) => {
  const b = e.target.closest('.plan-root');
  if (b) openTask(b.dataset.open);
});

// Closing: the × button or a click on the backdrop (the dialog itself). Esc closes natively.
detailEl.addEventListener('click', (e) => {
  const link = e.target.closest('[data-open]');
  if (link) {
    openTask(link.dataset.open);
  } else if (e.target === detailEl || e.target.closest('.detail-close')) {
    detailEl.close();
  }
});

// The plan row with this data-open, as it is now: a re-render replaces the row element.
function findPlanRow(key) {
  if (!planEl || key === null) return null;
  for (const el of planEl.querySelectorAll('.plan-root')) {
    if (el.dataset.open === key) return el;
  }
  return null;
}

// However the dialog closed, drop the task hash and return focus to the element that opened it.
// A plan row that was re-rendered is found again by its task id; if it is gone, the task's card.
detailEl.addEventListener('close', () => {
  const id = openId;
  const from = opener;
  const key = openerKey;
  openId = null;
  opener = null;
  openerKey = null;
  detailHtml = null;
  if ((window.location.hash ?? '').startsWith(HASH_PREFIX)) window.location.hash = '';
  const target = from?.isConnected ? from : (findPlanRow(key) ?? (id !== null ? findCard(id) : null));
  // A target inside a hidden view (the tab was switched while the dialog was open) is unreachable:
  // select its tab first, so the panel shows and the focus lands.
  const panel = target?.closest('[role="tabpanel"]');
  if (panel?.hidden) tabs?.select(panel.getAttribute('aria-labelledby'));
  target?.focus();
});

window.addEventListener('hashchange', () => {
  const h = window.location.hash ?? '';
  if (h === '' || h === '#') {
    if (detailEl.open) detailEl.close(); // an empty hash (Back) closes the dialog
    return;
  }
  const id = hashTaskId();
  if (id !== null && id !== openId) openTask(id);
});

setConn('connecting');
renderAll();
connect();
setInterval(updateAges, AGE_MS);
