import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { emptyBoard, applyEvent } from '../src/board.mjs';
import { runDemo, parseArgs } from '../scripts/demo.mjs';

const instant = () => Promise.resolve();
const OPEN = new Set(['assigned', 'working']);

test('runDemo writes events that replay into a closed board with one open task per agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-test-'));
  try {
    const out = join(dir, 'events.jsonl');
    await runDemo({ out, speed: 1, count: 8, sleep: instant });

    const lines = readFileSync(out, 'utf8').split('\n').filter((l) => l !== '');
    let state = emptyBoard();
    for (const line of lines) {
      const ev = JSON.parse(line);
      assert.equal(typeof ev.ts, 'string', 'every line has ts');
      assert.equal(typeof ev.type, 'string', 'every line has type');
      state = applyEvent(state, ev).state;

      // Never two open tasks for one agent, at any point in the replay.
      const openPerAgent = {};
      for (const t of Object.values(state.tasks)) {
        if (!OPEN.has(t.column)) continue;
        openPerAgent[t.agent] = (openPerAgent[t.agent] ?? 0) + 1;
        assert.ok(openPerAgent[t.agent] <= 1, `agent ${t.agent} has two open tasks`);
      }
    }

    const tasks = Object.values(state.tasks);
    assert.equal(tasks.length, 8);
    for (const t of tasks) {
      assert.ok(['done', 'blocked', 'cancelled'].includes(t.column), `task ${t.id} ends in ${t.column}`);
      assert.match(t.id, /^[0-9a-f]{8}$/);
      assert.equal(t.from, 'lead');
      assert.equal(t.repo, 'dind-kanban');
      assert.ok(['backend-agent', 'frontend-agent'].includes(t.role));
      assert.ok(t.files.length >= 1 && t.files.length <= 2);
    }

    const htmlGoal = tasks.find((t) => t.goal.includes('<b>html</b>'));
    assert.ok(htmlGoal, 'one goal contains <b>html</b>');

    const subtasks = tasks.filter((t) => t.fromTask !== null);
    assert.equal(subtasks.length, 1, 'exactly one planner subtask');
    assert.ok(state.tasks[subtasks[0].fromTask], 'subtask points at a task on the board');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runDemo creates the output directory and appends on each call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-test-'));
  try {
    const out = join(dir, 'nested', 'events.jsonl');
    await runDemo({ out, count: 2, sleep: instant });
    const first = readFileSync(out, 'utf8').split('\n').filter(Boolean).length;
    await runDemo({ out, count: 2, sleep: instant });
    const second = readFileSync(out, 'utf8').split('\n').filter(Boolean).length;
    assert.ok(first > 0);
    assert.ok(second > first, 'second run appends');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseArgs reads flags and rejects bad values', () => {
  const opts = parseArgs(['--out', '/x/e.jsonl', '--speed=4', '--count', '3']);
  assert.equal(opts.out, '/x/e.jsonl');
  assert.equal(opts.speed, 4);
  assert.equal(opts.count, 3);
  assert.equal(parseArgs([]).count, 12);
  assert.throws(() => parseArgs(['--speed', '0']), /speed/);
  assert.throws(() => parseArgs(['--count', '2.5']), /count/);
  assert.throws(() => parseArgs(['--bogus', '1']), /unknown/);
});

test('parseArgs rejects a flag with no value, a stray positional and an empty --out', () => {
  assert.throws(() => parseArgs(['--out']), /--out needs a value/);
  assert.throws(() => parseArgs(['--speed']), /--speed needs a value/);
  assert.throws(() => parseArgs(['--count']), /--count needs a value/);
  assert.throws(() => parseArgs(['stray']), /unknown argument: stray/);
  assert.throws(() => parseArgs(['--speed=abc']), /speed/);
  assert.throws(() => parseArgs(['--speed', '-1']), /speed/);
  assert.throws(() => parseArgs(['--count', '0']), /count/);
  assert.throws(() => parseArgs(['--count=abc']), /count/);
  assert.throws(() => parseArgs(['--count', '1e3x']), /count/);
  assert.equal(parseArgs(['--count', '1']).count, 1);
  assert.equal(parseArgs(['--speed', '0.5']).speed, 0.5);
});

test('parseArgs rejects an empty --out path', () => {
  assert.throws(() => parseArgs(['--out=']), /--out needs a value/);
  assert.throws(() => parseArgs(['--out', '']), /--out needs a value/);
});

test('demo.mjs imports without crashing when process.argv[1] is missing', () => {
  const script = fileURLToPath(new URL('../scripts/demo.mjs', import.meta.url));
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(script).href)})`], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
});

test('runDemo with count 0 writes nothing and reports 0 tasks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-test-'));
  try {
    const out = join(dir, 'events.jsonl');
    const result = await runDemo({ out, count: 0, sleep: instant });
    assert.deepEqual(result, { out, count: 0 });
    assert.equal(existsSync(out), false, 'no events file is created');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runDemo with count 1 emits one task that replays to a single closed task, with no subtask link', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-test-'));
  try {
    const out = join(dir, 'events.jsonl');
    const result = await runDemo({ out, count: 1, sleep: instant });
    assert.equal(result.count, 1);

    const events = readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(events[0].type, 'assigned');
    assert.equal(events.filter((e) => e.type === 'assigned').length, 1);

    let state = emptyBoard();
    for (const ev of events) state = applyEvent(state, ev).state;
    const tasks = Object.values(state.tasks);
    assert.equal(tasks.length, 1);
    assert.ok(['done', 'blocked', 'cancelled'].includes(tasks[0].column), `ends in ${tasks[0].column}`);
    assert.equal(tasks[0].fromTask, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every line runDemo emits has a type the board accepts, and each one changes the board', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-test-'));
  try {
    const out = join(dir, 'events.jsonl');
    await runDemo({ out, count: 12, sleep: instant });
    const accepted = new Set(['assigned', 'started', 'assign_failed', 'finished', 'cancelled']);
    let state = emptyBoard();
    const seen = new Set();
    for (const line of readFileSync(out, 'utf8').split('\n').filter(Boolean)) {
      const ev = JSON.parse(line);
      assert.ok(accepted.has(ev.type), `type ${ev.type} is one the board accepts`);
      assert.ok(!Number.isNaN(Date.parse(ev.ts)), `ts ${ev.ts} is an ISO date`);
      seen.add(ev.type);
      const next = applyEvent(state, ev);
      assert.notEqual(next.task, null, `${ev.type} for ${ev.id ?? ev.task?.id} was applied`);
      state = next.state;
    }
    assert.ok(seen.has('assigned') && seen.has('finished'), 'run covers assigned and finished');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
