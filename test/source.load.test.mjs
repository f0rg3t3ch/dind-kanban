// Load test: a large events log written in random byte-sized chunks (lines and
// multi-byte UTF-8 characters split across writes) while createSource polls.
// Everything is deterministic: the PRNG is seeded.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSource, readEvents } from '../src/source.mjs';
import { applyEvent, emptyBoard } from '../src/board.mjs';

// Seeded PRNG (Park-Miller). Returns integers in [1, 2^31 - 2].
let seed = 275;
const next = () => (seed = (seed * 16807) % 2147483647);
const rnd = (n) => next() % n;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const AGENTS = ['alpha', 'beta', 'gamma', 'delta'];
const GOALS = [
  'plain goal',
  'café au lait ☕ à la française',
  'naïve résumé 🚀 with ünïcode',
  'emoji run 🎉🧪🛠️ end',
  '日本語のゴール: 文字列',
  'quotes " and \\ backslash',
  'paragraph sep  inside',
];
const JUNK = [
  '',
  '   ',
  '\t',
  '{"type":"assigned","task":{"id":"x"',
  'not json at all',
  '[1,2,3]',
  'null',
  '42',
  '"just a string"',
  '{"type":"mystery","ts":"2026-11-30T00:00:00.000Z"}',
  '{"type":"finished","id":"no-such-task","agent":"alpha","status":"done","ts":"2026-11-30T00:00:00.000Z"}',
  '{"type":"started","id":"__proto__","ts":"2026-11-30T00:00:00.000Z"}',
  '﻿{"type":"cancelled","id":"t0999"}',
];

const TOTAL_LINES = 5000;
const N_TASKS = 1000;

const stamp = (i) => new Date(Date.UTC(2026, 10, 30) + i * 1000).toISOString();

// Build TOTAL_LINES lines: the lifecycle of ~1000 tasks over 4 agents, duplicate
// assigned events for known tasks (valid, ignored by the reducer), blank and
// invalid lines. Returned as strings, one per line, without newlines.
function buildLines() {
  const lines = [];
  for (let i = 0; i < N_TASKS; i++) {
    const id = `t${String(i).padStart(4, '0')}`;
    const agent = AGENTS[i % AGENTS.length];
    const goal = `${GOALS[i % GOALS.length]} #${i}`;
    const task = { id, agent, role: 'backend-agent', repo: 'dind-kanban', goal, files: ['src/a.mjs'], from: 'lead', fromTask: null, token: 'SECRET-TOKEN-' + i };
    lines.push(JSON.stringify({ ts: stamp(i), type: 'assigned', task }));
    lines.push(JSON.stringify({ ts: stamp(i), type: 'started', id, agent }));
    const fate = rnd(10);
    if (fate < 5) {
      lines.push(JSON.stringify({ ts: stamp(i), type: 'finished', id, agent, status: 'done', result: 'ok é 🎉', open: null }));
    } else if (fate < 7) {
      lines.push(JSON.stringify({ ts: stamp(i), type: 'finished', id, agent, status: 'blocked', result: null, open: 'needs ü' }));
    } else if (fate < 8) {
      lines.push(JSON.stringify({ ts: stamp(i), type: 'cancelled', id, agent }));
    } // else: left working
  }
  // Fill up to TOTAL_LINES with duplicates, blanks and invalid lines, at random places.
  while (lines.length < TOTAL_LINES) {
    const pos = rnd(lines.length + 1);
    let text;
    if (rnd(4) === 0) {
      text = JUNK[rnd(JUNK.length)];
    } else {
      const i = rnd(N_TASKS);
      const id = `t${String(i).padStart(4, '0')}`;
      text = JSON.stringify({ ts: stamp(i), type: 'assigned', task: { id, agent: AGENTS[i % AGENTS.length] } });
    }
    lines.splice(pos, 0, text);
  }
  return lines;
}

function reduce(events) {
  let board = emptyBoard();
  for (const ev of events) board = applyEvent(board, ev).state;
  return board;
}

let dir;
let eventsPath;
let source;
let collected = [];
let live = emptyBoard();
let splitInsideChar = 0;
let fileLines = 0;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-source-load-'));
  eventsPath = join(dir, 'events.jsonl');
  writeFileSync(eventsPath, '');

  const lines = buildLines();
  fileLines = lines.length;
  const buf = Buffer.from(lines.join('\n') + '\n', 'utf8');

  source = createSource({
    eventsPath,
    assignDir: join(dir, 'assign'),
    intervalMs: 5,
    onEvent(ev) {
      collected.push(ev);
      live = applyEvent(live, ev).state;
    },
  });
  source.start();

  // Append in random byte-sized chunks, yielding now and then so polls interleave.
  let pos = 0;
  let writes = 0;
  while (pos < buf.length) {
    const size = 1 + rnd(200);
    const end = Math.min(buf.length, pos + size);
    // A chunk boundary inside a multi-byte character: the next byte is a continuation byte.
    if ((buf[end] & 0xc0) === 0x80) splitInsideChar++;
    appendFileSync(eventsPath, buf.subarray(pos, end));
    pos = end;
    if (++writes % 16 === 0) await sleep(1);
  }

  // Wait for the poller to catch up with the final file.
  const expected = readEvents(eventsPath).length;
  const end = Date.now() + 5000;
  while (collected.length < expected && Date.now() < end) await sleep(5);
  await sleep(30); // let a few more polls run: nothing extra may appear
});

after(() => {
  source?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('chunked writes yield exactly the whole-file events, in order, no loss or duplicates', () => {
  assert.ok(splitInsideChar > 0, 'the chunking must split some multi-byte characters');
  assert.equal(fileLines, TOTAL_LINES);
  const whole = readEvents(eventsPath);
  assert.ok(whole.length > 3000, `expected thousands of valid events, got ${whole.length}`);
  assert.deepEqual(collected, whole);
});

test('a fresh reduction of readEvents equals the live board (restart replay)', () => {
  const restarted = reduce(readEvents(eventsPath));
  assert.deepEqual(restarted, live);
  assert.equal(Object.keys(live.tasks).length, N_TASKS);
  const columns = new Set(Object.values(live.tasks).map((t) => t.column));
  for (const c of ['working', 'done', 'blocked', 'cancelled']) {
    assert.ok(columns.has(c), `board should contain tasks in ${c}`);
  }
});

test('a restarted source replays the same events and the same board', async () => {
  const replayed = [];
  const again = createSource({
    eventsPath,
    assignDir: join(dir, 'assign'),
    intervalMs: 5,
    onEvent: (ev) => replayed.push(ev),
  });
  try {
    again.start();
    assert.deepEqual(replayed, collected);
    assert.deepEqual(reduce(replayed), live);
  } finally {
    again.stop();
  }
  const serialized = JSON.stringify(live);
  assert.ok(!serialized.includes('SECRET-TOKEN'), 'the token must never reach board state');
});

test('readEvents on the 5000-line file takes under 500ms', () => {
  let best = Infinity;
  for (let run = 0; run < 3; run++) {
    const t0 = performance.now();
    readEvents(eventsPath);
    best = Math.min(best, performance.now() - t0);
  }
  assert.ok(best < 500, `readEvents took ${best.toFixed(1)}ms`);
});
