// Pure summary of board state for the plan panel. No imports: runs in the browser and in Node.

const COLUMNS = ['assigned', 'working', 'done', 'blocked', 'cancelled'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const isPlainObject = (v) => {
  if (!isObject(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const zeroCounts = () => ({ assigned: 0, working: 0, done: 0, blocked: 0, cancelled: 0 });

const emptySummary = () => ({ total: 0, byColumn: zeroCounts(), roots: [] });

const str = (v) => (typeof v === 'string' ? v : '');

// Tasks that have a non-empty string id and one of the five columns, keyed by id in a Map
// so ids such as '__proto__' or 'constructor' need no special handling. A repeated id keeps its first entry.
function validTasks(tasks) {
  const byId = new Map();
  for (const task of Object.values(tasks)) {
    if (!isObject(task)) continue;
    const { id, column } = task;
    if (typeof id !== 'string' || id === '') continue;
    if (!COLUMNS.includes(column)) continue;
    if (byId.has(id)) continue;
    byId.set(id, task);
  }
  return byId;
}

function tally(tasks) {
  const out = { total: 0, byColumn: zeroCounts() };
  for (const task of tasks) {
    out.total += 1;
    out.byColumn[task.column] += 1;
  }
  return out;
}

// Milliseconds for createdAt, or NaN when missing or not a parseable date string.
const timeOf = (task) => (typeof task.createdAt === 'string' ? Date.parse(task.createdAt) : NaN);

// Order: createdAt ascending, unparseable dates last, then id.
function compareRoots(a, b) {
  const aBad = Number.isNaN(a.time);
  const bBad = Number.isNaN(b.time);
  if (aBad !== bBad) return aBad ? 1 : -1;
  if (!aBad && a.time !== b.time) return a.time - b.time;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * Summarise board state for the plan panel.
 * Roots are valid tasks with no fromTask, or whose fromTask names no valid task.
 * Each root carries counts for its direct children only (one level).
 * Never throws: anything that is not a usable state gives an empty summary.
 * @param {unknown} state board state ({ tasks: { [id]: task } })
 * @returns {{total: number, byColumn: Record<string, number>, roots: Array<{id: string, goal: string, agent: string, role: string, column: string, children: {total: number, byColumn: Record<string, number>}}>}}
 */
export function summarizePlan(state) {
  try {
    if (!isPlainObject(state) || !isPlainObject(state.tasks)) return emptySummary();

    const byId = validTasks(state.tasks);
    const valid = [...byId.values()];

    const childrenOf = new Map();
    const rootTasks = [];
    for (const task of valid) {
      const parent = task.fromTask;
      if (typeof parent === 'string' && parent !== '' && byId.has(parent)) {
        if (!childrenOf.has(parent)) childrenOf.set(parent, []);
        childrenOf.get(parent).push(task);
      } else {
        rootTasks.push(task);
      }
    }

    const keyed = rootTasks.map((task) => ({ task, id: task.id, time: timeOf(task) }));
    keyed.sort((a, b) => compareRoots(a, b));

    const all = tally(valid);
    return {
      total: all.total,
      byColumn: all.byColumn,
      roots: keyed.map(({ task }) => ({
        id: task.id,
        goal: str(task.goal),
        agent: str(task.agent),
        role: str(task.role),
        column: task.column,
        children: tally(childrenOf.get(task.id) ?? []),
      })),
    };
  } catch {
    return emptySummary();
  }
}
