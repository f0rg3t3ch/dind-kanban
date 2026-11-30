import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
