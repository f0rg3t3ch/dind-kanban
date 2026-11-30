#!/usr/bin/env node
// Fake broker: appends realistic task events to events.jsonl so the board
// can be watched without the mesh.
//
//   node scripts/demo.mjs [--out PATH] [--speed N] [--count N]
//
// --speed N   time runs N times faster (default 1)
// --count N   number of tasks to create (default 12)

import { appendFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const AGENTS = ['agent-a', 'agent-b', 'agent-c', 'agent-d'];
const REPO = 'dind-kanban';
const FROM = 'lead';

// Index 1 holds the HTML goal on purpose: it exercises escaping in the page.
// Index 2 is a planner subtask (fromTask set), see runDemo.
const GOALS = [
  'Add SSE heartbeat comment every 15s',
  'Render <b>html</b> in goal text as plain text',
  'Split the SSE stream into board and task events',
  'Tail events.jsonl without crashing on partial lines',
  'Whitelist task fields when copying broker events into state',
  'Show per-column counts in the board header',
  'Reject path traversal in the static file server',
  'Fix dark-mode contrast on blocked cards',
  'Debounce board re-render on a burst of events',
  'Add readOpenTasks test for a missing assign dir',
  'Document the KANBAN_* environment variables',
];

const FILES = [
  'src/board.mjs',
  'src/server.mjs',
  'src/source.mjs',
  'bin/kanban.mjs',
  'web/app.js',
  'web/index.html',
  'web/styles.css',
  'test/board.test.mjs',
  'scripts/demo.mjs',
];

const BLOCKERS = [
  'a lead decision on the cache policy',
  'a failing check on main that is not ours',
  'a missing file in the assign dir',
];

const OPEN_NOTES = [
  'add a test for the empty-file case',
  'follow-up: document the new env var',
  'the reviewer asked for a smaller diff',
];

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const hex = (bytes) => randomBytes(bytes).toString('hex');

function pickFiles() {
  const pool = [...FILES];
  const n = randInt(1, 2);
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  }
  return out;
}

function emit(out, type, fields) {
  appendFileSync(out, JSON.stringify({ ts: new Date().toISOString(), type, ...fields }) + '\n');
}

// Unique 8-hex-char task ids, generated up front so subtasks can point at a parent.
function makeIds(count) {
  const ids = new Set();
  while (ids.size < count) ids.add(hex(4));
  return [...ids];
}

// One task from assignment to close. Each agent runs one task at a time.
async function runTask(ctx, agent, role, idx) {
  const { out, sleep, ids } = ctx;
  const id = ids[idx];
  emit(out, 'assigned', {
    task: {
      id,
      agent,
      role,
      repo: REPO,
      goal: GOALS[idx % GOALS.length],
      files: pickFiles(),
      from: FROM,
      fromTask: idx === 2 ? ids[0] : null,
    },
  });

  if (Math.random() < 0.05) {
    emit(out, 'assign_failed', { id, agent, error: 'agent did not accept the assignment' });
    return;
  }

  await sleep(randInt(1000, 3000));
  emit(out, 'started', { id, agent });

  await sleep(randInt(4000, 12000));
  const r = Math.random();
  if (r < 0.10) {
    emit(out, 'cancelled', { id, agent });
  } else if (r < 0.25) {
    emit(out, 'finished', {
      id,
      agent,
      status: 'blocked',
      result: `Blocked on ${pick(BLOCKERS)}`,
      open: 'waiting for the lead to answer a question',
    });
  } else {
    emit(out, 'finished', {
      id,
      agent,
      status: 'done',
      result: `Branch kb/${id}, SHA ${hex(4).slice(0, 7)}`,
      open: Math.random() < 0.7 ? 'none' : pick(OPEN_NOTES),
    });
  }
}

// Workers are one per agent: an agent takes its next task only after its
// last one closed, so no agent ever holds two open tasks. Up to four run at once.
async function worker(ctx, agent, role) {
  while (ctx.created < ctx.count) {
    const idx = ctx.created++;
    await ctx.sleep(randInt(200, 1500));
    await runTask(ctx, agent, role, idx);
  }
}

export async function runDemo({
  out = join(tmpdir(), 'kanban-demo', 'events.jsonl'),
  speed = 1,
  count = 12,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / speed)),
} = {}) {
  mkdirSync(dirname(out), { recursive: true });
  const ctx = { out, sleep, count, created: 0, ids: makeIds(count) };
  await Promise.all(
    AGENTS.map((agent, i) => worker(ctx, agent, i % 2 === 0 ? 'backend-agent' : 'frontend-agent')),
  );
  return { out, count };
}

export function parseArgs(argv) {
  const opts = { out: join(tmpdir(), 'kanban-demo', 'events.jsonl'), speed: 1, count: 12 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const name = arg.startsWith('--') ? (eq === -1 ? arg : arg.slice(0, eq)) : arg;
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (!['--out', '--speed', '--count'].includes(name)) throw new Error(`unknown argument: ${arg}`);
    if (value === undefined) value = argv[++i];
    if (value === undefined || (name === '--out' && value === '')) throw new Error(`${name} needs a value`);
    if (name === '--out') opts.out = value;
    if (name === '--speed') {
      opts.speed = Number(value);
      if (!(opts.speed > 0)) throw new Error('--speed must be a number above 0');
    }
    if (name === '--count') {
      opts.count = Number(value);
      if (!Number.isInteger(opts.count) || opts.count < 1) throw new Error('--count must be a whole number, 1 or more');
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    mkdirSync(dirname(opts.out), { recursive: true });
    console.log(`demo events -> ${opts.out}`);
    const { count } = await runDemo(opts);
    console.log(`demo done: ${count} tasks`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
