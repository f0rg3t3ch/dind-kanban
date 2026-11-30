// Pure network view: board state -> SVG string of the lead, the agents and the communication edges.
// No DOM APIs, so it runs in node:test and the browser. Every interpolated value goes through escapeHtml.
// Never throws: malformed tasks or agents are skipped, and a bad nowMs makes no edge "recent".

import { escapeHtml } from './render.mjs';

const LEAD = 'lead';
const LEAD_POS = { x: 360, y: 60 };
const DOWN_ACTIVE = new Set(['assigned', 'working']);
const UP_ACTIVE = new Set(['done', 'blocked', 'cancelled']);
const AGENT_STATES = new Set(['assigned', 'working', 'blocked']);
const RECENT_MS = 60_000;
const BOW = 40; // distance of the quadratic control point from the chord

const esc = escapeHtml;
const isName = (v) => typeof v === 'string' && v.length > 0;
const normFrom = (v) => (isName(v) && v !== LEAD ? v : LEAD);
const timeOf = (iso) => {
  if (typeof iso !== 'string') return NaN;
  return Date.parse(iso);
};
const num = (n) => String(Math.round(n * 10) / 10);

// Agent positions on a shallow arc under the lead, sorted by name.
function agentPos(i, n) {
  if (n === 1) return { x: 360, y: 220 };
  const t = i / (n - 1);
  return { x: 90 + 540 * t, y: 215 + 15 * Math.sin(Math.PI * t) };
}

// Quadratic path from a to b, bowed to the left of its own direction by sign*BOW.
function curve(a, b, sign) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const cx = mx - (dy / len) * BOW * sign;
  const cy = my + (dx / len) * BOW * sign;
  return {
    d: `M${num(a.x)} ${num(a.y)} Q${num(cx)} ${num(cy)} ${num(b.x)} ${num(b.y)}`,
    mid: { x: 0.25 * a.x + 0.5 * cx + 0.25 * b.x, y: 0.25 * a.y + 0.5 * cy + 0.25 * b.y },
  };
}

// Only the fields the view needs are copied out of the state; anything malformed is dropped.
function readTasks(state) {
  const raw = state?.tasks && typeof state.tasks === 'object' ? state.tasks : {};
  const out = [];
  for (const [id, t] of Object.entries(raw)) {
    if (!t || typeof t !== 'object' || !isName(t.agent) || t.agent === LEAD) continue;
    out.push({
      id,
      agent: t.agent,
      from: normFrom(t.from),
      column: typeof t.column === 'string' ? t.column : '',
      updatedAt: timeOf(t.updatedAt),
    });
  }
  return out;
}

function readAgents(state) {
  const raw = state?.agents && typeof state.agents === 'object' ? state.agents : {};
  return Object.entries(raw)
    .filter(([name]) => isName(name) && name !== LEAD)
    .map(([name, a]) => [name, a && typeof a === 'object' && isName(a.taskId) ? a.taskId : null]);
}

function edgeGroup(from, agent, tasks, nowMs) {
  const pairTasks = tasks.filter((t) => t.from === from && t.agent === agent);
  const down = pairTasks.some((t) => DOWN_ACTIVE.has(t.column));
  const up = pairTasks.some((t) => UP_ACTIVE.has(t.column)
    && Math.abs(nowMs - t.updatedAt) <= RECENT_MS);
  return { pairTasks, down, up };
}

export function renderNetwork(state, nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : NaN;
  const tasks = readTasks(state);
  const agentEntries = readAgents(state);

  // Agent names: keys of agents, task agents, and non-lead task.from.
  const names = new Set(agentEntries.map(([n]) => n));
  for (const t of tasks) {
    names.add(t.agent);
    if (t.from !== LEAD) names.add(t.from);
  }
  const agents = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const taskIdOf = new Map(agentEntries);

  // Pairs: every (from, agent) with tasks, plus lead -> agent for every agent. Self-pairs are skipped.
  const pairKeys = new Set();
  const pairs = [];
  const addPair = (from, agent) => {
    if (from === agent) return;
    const key = JSON.stringify([from, agent]);
    if (pairKeys.has(key)) return;
    pairKeys.add(key);
    pairs.push({ from, agent });
  };
  for (const t of tasks) addPair(t.from, t.agent);
  for (const a of agents) addPair(LEAD, a);
  pairs.sort((p, q) => {
    const a = JSON.stringify([p.from, p.agent]);
    const b = JSON.stringify([q.from, q.agent]);
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const pos = new Map([[LEAD, LEAD_POS]]);
  agents.forEach((a, i) => pos.set(a, agentPos(i, agents.length)));

  const edges = [];
  for (const { from, agent } of pairs) {
    const a = pos.get(from);
    const b = pos.get(agent);
    if (!a || !b) continue;
    const g = edgeGroup(from, agent, tasks, now);
    const down = curve(a, b, 1);
    const up = curve(b, a, 1);
    const flags = (on) => (on ? ' data-active="true"' : ' data-active="false"');
    edges.push(
      `<path class="edge" data-dir="down" data-from="${esc(from)}" data-to="${esc(agent)}"${flags(g.down)} fill="none" stroke="url(#net-grad-down)" d="${down.d}"/>`,
      `<path class="edge" data-dir="up" data-from="${esc(agent)}" data-to="${esc(from)}"${flags(g.up)} fill="none" stroke="url(#net-grad-up)" d="${up.d}"/>`,
    );
    if (g.pairTasks.length > 0) {
      edges.push(`<text class="edge-count" x="${num(down.mid.x)}" y="${num(down.mid.y)}" text-anchor="middle">${esc(g.pairTasks.length)}</text>`);
    }
  }

  // Agent state: the current task's column when it is assigned, working or blocked; otherwise idle.
  const agentCurrent = (name) => {
    const id = taskIdOf.get(name);
    const own = id && taskById.get(id);
    if (own && own.agent === name) return own;
    let best = null;
    for (const t of tasks) {
      if (t.agent !== name || !AGENT_STATES.has(t.column)) continue;
      if (!best || (t.updatedAt || 0) > (best.updatedAt || 0)) best = t;
    }
    return best;
  };

  const nodes = [];
  const activeCount = tasks.filter((t) => DOWN_ACTIVE.has(t.column)).length;
  const leadState = activeCount > 0 ? 'working' : 'idle';
  nodes.push(renderNode(LEAD, 'lead', leadState, `${activeCount} active`, LEAD_POS));
  for (const name of agents) {
    const cur = agentCurrent(name);
    const st = cur && AGENT_STATES.has(cur.column) ? cur.column : 'idle';
    nodes.push(renderNode(name, 'agent', st, st, pos.get(name)));
  }

  const label = `Network: lead, ${agents.length} agents, ${activeCount} active tasks`;
  return `<svg class="net" viewBox="0 0 720 300" role="img" aria-label="${esc(label)}">`
    + '<defs>'
    + '<linearGradient id="net-grad-down" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="720" y2="0">'
    + '<stop class="stop-a" offset="0"/><stop class="stop-b" offset="1"/></linearGradient>'
    + '<linearGradient id="net-grad-up" gradientUnits="userSpaceOnUse" x1="720" y1="0" x2="0" y2="0">'
    + '<stop class="stop-a" offset="0"/><stop class="stop-b" offset="1"/></linearGradient>'
    + '</defs>'
    + edges.join('')
    + nodes.join('')
    + '</svg>';
}

function renderNode(name, kind, state, sub, p) {
  return `<g class="node" data-node="${esc(name)}" data-kind="${kind}" data-state="${esc(state)}" transform="translate(${num(p.x)},${num(p.y)})">`
    + '<circle class="node-halo" r="34"/>'
    + '<circle class="node-core" r="26"/>'
    + `<text class="node-label" y="5" text-anchor="middle">${esc(name)}</text>`
    + `<text class="node-sub" y="48" text-anchor="middle">${esc(sub)}</text>`
    + '</g>';
}
