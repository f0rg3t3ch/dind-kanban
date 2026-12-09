// Pure reducer: broker task events -> Kanban board state.
// No I/O. applyEvent never mutates its input and never throws on malformed input.

export const COLUMNS = ['assigned', 'working', 'done', 'blocked', 'cancelled'];

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function emptyBoard() {
  return { tasks: {}, agents: {} };
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isKey = (v) => typeof v === 'string' && v.length > 0 && !FORBIDDEN_KEYS.has(v);
const str = (v) => (typeof v === 'string' ? v : null); // text fields keep strings only

function sanitizeBoard(state) {
  if (isObject(state) && isObject(state.tasks) && isObject(state.agents)) return state;
  return emptyBoard();
}

// Whitelisted copy of a broker task. token, context and unknown fields are dropped.
// usage is not a broker field: it starts null and only a 'usage' event fills it.
function taskFromBroker(t, ts) {
  return {
    id: t.id,
    agent: t.agent,
    role: str(t.role),
    repo: str(t.repo),
    goal: str(t.goal),
    files: Array.isArray(t.files) ? t.files.filter((f) => typeof f === 'string') : [],
    from: str(t.from),
    fromTask: str(t.fromTask),
    check: str(t.check),
    usage: null,
    column: 'assigned',
    status: null,
    result: null,
    open: null,
    error: null,
    createdAt: ts,
    updatedAt: ts,
    history: [{ column: 'assigned', ts }],
  };
}

// Move a task to a column (history and updatedAt) and free its agent if asked.
function transition(state, task, patch, ts, freeAgent) {
  const moved = task.column !== patch.column;
  const next = {
    ...task,
    ...patch,
    updatedAt: ts,
    history: moved ? [...task.history, { column: patch.column, ts }] : task.history,
  };
  const tasks = { ...state.tasks, [task.id]: next };
  let agents = state.agents;
  if (freeAgent && isKey(task.agent) && hasOwn(state.agents, task.agent)
      && state.agents[task.agent].taskId === task.id) {
    agents = { ...state.agents, [task.agent]: { taskId: null } };
  }
  return { state: { tasks, agents }, task: next };
}

const NOOP = (state) => ({ state, task: null });
const TERMINAL = new Set(['done', 'blocked', 'cancelled']);

// Token counts: the four sent fields, each a safe non-negative integer, plus their total.
const USAGE_SENT = ['input', 'cacheWrite', 'cacheRead', 'output'];
const USAGE_KEYS = [...USAGE_SENT, 'total'];
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

// Returns a fresh {input,cacheWrite,cacheRead,output,total}, or null. Extra keys are never copied.
function sanitizeUsage(u) {
  if (!isObject(u)) return null;
  const out = {};
  for (const k of USAGE_SENT) {
    if (!isCount(u[k])) return null;
    out[k] = u[k];
  }
  const total = out.input + out.cacheWrite + out.cacheRead + out.output;
  if (!Number.isSafeInteger(total)) return null;
  out.total = total;
  return out;
}

export function applyEvent(state, event) {
  const board = sanitizeBoard(state);
  if (!isObject(event) || typeof event.type !== 'string') return NOOP(board);
  const ts = typeof event.ts === 'string' ? event.ts : null;

  // Terminal tasks (done, blocked, cancelled) take no further events.
  // Exception: usage, since the final token count can arrive after 'finished'.
  if (event.type !== 'assigned' && event.type !== 'usage' && isKey(event.id) && hasOwn(board.tasks, event.id)
      && TERMINAL.has(board.tasks[event.id].column)) {
    return NOOP(board);
  }

  switch (event.type) {
    case 'assigned': {
      const data = event.task;
      if (!isObject(data) || !isKey(data.id) || !isKey(data.agent)) return NOOP(board);
      if (hasOwn(board.tasks, data.id)) return NOOP(board); // duplicate assigned: ignore
      const task = taskFromBroker(data, ts);
      return {
        state: {
          tasks: { ...board.tasks, [task.id]: task },
          agents: { ...board.agents, [task.agent]: { taskId: task.id } },
        },
        task,
      };
    }

    case 'started': {
      if (!isKey(event.id) || !hasOwn(board.tasks, event.id)) return NOOP(board);
      return transition(board, board.tasks[event.id], { column: 'working' }, ts, false);
    }

    case 'finished': {
      if (!isKey(event.id) || !hasOwn(board.tasks, event.id)) return NOOP(board);
      if (event.status !== 'done' && event.status !== 'blocked') return NOOP(board);
      return transition(board, board.tasks[event.id], {
        column: event.status,
        status: event.status,
        result: str(event.result),
        open: str(event.open),
      }, ts, true);
    }

    case 'assign_failed': {
      if (!isKey(event.id) || !hasOwn(board.tasks, event.id)) return NOOP(board);
      return transition(board, board.tasks[event.id], {
        column: 'cancelled',
        error: str(event.error),
      }, ts, true);
    }

    case 'cancelled': {
      if (!isKey(event.id) || !hasOwn(board.tasks, event.id)) return NOOP(board);
      return transition(board, board.tasks[event.id], { column: 'cancelled' }, ts, true);
    }

    case 'usage': {
      // Sets only usage on a known task. column, history, updatedAt and agents stay as they are.
      if (!isKey(event.id) || !hasOwn(board.tasks, event.id)) return NOOP(board);
      const usage = sanitizeUsage(event.usage);
      if (!usage) return NOOP(board);
      const task = board.tasks[event.id];
      const prev = task.usage;
      if (prev && USAGE_KEYS.every((k) => prev[k] === usage[k])) return NOOP(board);
      const next = { ...task, usage };
      return {
        state: { tasks: { ...board.tasks, [task.id]: next }, agents: board.agents },
        task: next,
      };
    }

    default:
      return NOOP(board);
  }
}
