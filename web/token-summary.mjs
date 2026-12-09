// Pure token summary of board state: totals and a per-agent breakdown. No imports: runs in the browser and in Node.

const TOKEN_KEYS = ['input', 'cacheWrite', 'cacheRead', 'output'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const isPlainObject = (v) => {
  if (!isObject(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const zeroTokens = () => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0 });

const emptySummary = () => ({
  total: { tasks: 0, ...zeroTokens() },
  agents: [],
});

// A usage field counts only when it is a non-negative safe integer; anything else counts as 0.
const countOf = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);

// Counted tokens for one task. usage.total is never read: it is recomputed from the four fields.
function tokensOf(usage) {
  const out = zeroTokens();
  if (!isPlainObject(usage)) return out;
  for (const key of TOKEN_KEYS) out[key] = countOf(usage[key]);
  out.total = TOKEN_KEYS.reduce((sum, key) => sum + out[key], 0);
  return out;
}

// Valid tasks: plain objects with a non-empty string id and a non-empty string agent, keyed by id in a Map
// so ids such as '__proto__' need no special handling. A repeated id keeps its first entry.
function validTasks(tasks) {
  const byId = new Map();
  for (const task of Object.values(tasks)) {
    if (!isPlainObject(task)) continue;
    const { id, agent } = task;
    if (typeof id !== 'string' || id === '') continue;
    if (typeof agent !== 'string' || agent === '') continue;
    if (byId.has(id)) continue;
    byId.set(id, task);
  }
  return byId;
}

const newRow = (agent) => ({ agent, role: '', busy: false, tasks: 0, ...zeroTokens() });

const ownEntry = (obj, key) => (Object.hasOwn(obj, key) ? obj[key] : undefined);

export function summarizeTokens(state) {
  try {
    if (!isPlainObject(state)) return emptySummary();
    const tasks = isPlainObject(state.tasks) ? state.tasks : {};
    const agents = isPlainObject(state.agents) ? state.agents : {};
    const byId = validTasks(tasks);

    // One row per agent name: every key of state.agents plus every valid task's agent.
    const rows = new Map();
    const rowFor = (name) => {
      if (!rows.has(name)) rows.set(name, newRow(name));
      return rows.get(name);
    };
    for (const name of Object.keys(agents)) if (name !== '') rowFor(name);

    for (const task of byId.values()) {
      const row = rowFor(task.agent);
      const tokens = tokensOf(task.usage);
      for (const key of [...TOKEN_KEYS, 'total']) row[key] += tokens[key];
      if (tokens.total > 0) row.tasks += 1;
    }

    // Busy: the agent's taskId names a valid task. The row takes that task's role.
    for (const row of rows.values()) {
      const entry = ownEntry(agents, row.agent);
      const taskId = isPlainObject(entry) ? entry.taskId : undefined;
      if (typeof taskId !== 'string' || !byId.has(taskId)) continue;
      row.busy = true;
      const role = byId.get(taskId).role;
      row.role = typeof role === 'string' ? role : '';
    }

    const sorted = [...rows.values()].sort((a, b) => {
      if (a.total !== b.total) return b.total - a.total;
      return a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0;
    });

    const total = { tasks: 0, ...zeroTokens() };
    for (const row of sorted) {
      total.tasks += row.tasks;
      for (const key of [...TOKEN_KEYS, 'total']) total[key] += row[key];
    }

    return { total, agents: sorted };
  } catch {
    return emptySummary();
  }
}
