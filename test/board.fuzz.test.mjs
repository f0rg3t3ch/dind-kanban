// Seeded fuzz of the board reducer. Every failure prints its seed and step so it reproduces.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, emptyBoard, COLUMNS } from '../src/board.mjs';

const SEQUENCES = 300;
const EVENTS = 60;
const TASK_IDS = Array.from({ length: 8 }, (_, i) => `t${i + 1}`);
const AGENTS = ['a1', 'a2', 'a3', 'a4'];
const TERMINAL = new Set(['done', 'blocked', 'cancelled']);
const BASE = Date.UTC(2026, 10, 30);

// Park-Miller LCG: s = s * 16807 % 2147483647. Same seed, same sequence.
function prng(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

function makeEvent(r, clock) {
  const pick = (a) => a[Math.floor(r() * a.length)];
  const ts = r() < 0.05 ? undefined : new Date(clock).toISOString();
  const id = pick(TASK_IDS);
  const agent = pick(AGENTS);
  const roll = r();
  if (roll < 0.06) return pick([null, 42, 'x', [], undefined, true]);
  if (roll < 0.10) return { type: 'bogus', ts, id };
  if (roll < 0.12) return { id, ts, agent };
  if (roll < 0.14) return { type: 5, ts, id };
  if (roll < 0.36) {
    const kind = r();
    if (kind < 0.1) return { type: 'assigned', ts };
    if (kind < 0.2) return { type: 'assigned', ts, task: { id, role: 'x' } };
    const task = {
      id, agent, role: pick(['qa', 'fe', null]), repo: 'r', goal: 'g',
      files: ['a.js'], from: null, fromTask: null,
      token: 'SECRET', check: 'c', context: 'ctx', extra: 1,
    };
    return { type: 'assigned', ts, task };
  }
  if (roll < 0.52) return { type: 'started', ts, id, agent };
  if (roll < 0.70) {
    const status = pick(['done', 'blocked', 'other', undefined]);
    return { type: 'finished', ts, id, agent, status, result: 'r', open: pick([null, 'o']) };
  }
  if (roll < 0.80) return { type: 'assign_failed', ts, id, agent, error: 'boom' };
  return { type: 'cancelled', ts, id, agent };
}

function deepFreeze(v, seen = new Set()) {
  if (v === null || typeof v !== 'object' || seen.has(v)) return v;
  seen.add(v);
  for (const k of Object.keys(v)) deepFreeze(v[k], seen);
  return Object.freeze(v);
}

// Paths of every key named "token" anywhere in the value.
function tokenPaths(v, path = '$', out = []) {
  if (v === null || typeof v !== 'object') return out;
  for (const k of Object.keys(v)) {
    if (k === 'token') out.push(`${path}.token`);
    tokenPaths(v[k], `${path}.${k}`, out);
  }
  return out;
}

function checkInvariants(prev, next, where) {
  // Shape.
  assert.ok(next && typeof next.tasks === 'object' && typeof next.agents === 'object', where);
  for (const [key, t] of Object.entries(next.tasks)) {
    assert.equal(t.id, key, `${where} task key/id mismatch`);
    assert.ok(COLUMNS.includes(t.column), `${where} ${key} bad column ${t.column}`);
    assert.ok(t.history.length >= 1, `${where} ${key} empty history`);
    assert.equal(t.history.at(-1).column, t.column, `${where} ${key} history tail != column`);
    let lastTs = -Infinity;
    for (const h of t.history) {
      assert.ok(COLUMNS.includes(h.column), `${where} ${key} bad history column`);
      if (h.ts === null) continue; // events without ts carry null; ordered inputs have ts
      const ms = Date.parse(h.ts);
      assert.ok(ms >= lastTs, `${where} ${key} history ts decreased`);
      lastTs = ms;
    }
  }
  // Agent pointers: null, or a non-terminal task owned by that agent.
  for (const [name, slot] of Object.entries(next.agents)) {
    if (slot.taskId === null) continue;
    const t = next.tasks[slot.taskId];
    assert.ok(t, `${where} agent ${name} points at missing task ${slot.taskId}`);
    assert.equal(t.agent, name, `${where} agent ${name} points at task owned by ${t.agent}`);
    assert.ok(!TERMINAL.has(t.column), `${where} agent ${name} points at terminal task ${t.id}`);
  }
  // Terminal tasks never change; history only grows.
  for (const [key, before] of Object.entries(prev.tasks)) {
    const after = next.tasks[key];
    assert.ok(after, `${where} task ${key} disappeared`);
    assert.ok(after.history.length >= before.history.length, `${where} ${key} history shrank`);
    if (TERMINAL.has(before.column)) {
      assert.deepEqual(after, before, `${where} terminal task ${key} changed`);
    }
  }
  // Token must never reach state.
  assert.deepEqual(tokenPaths(next), [], `${where} token leaked into state`);
}

test('fuzz: applyEvent keeps board invariants over seeded random sequences', () => {
  for (let i = 0; i < SEQUENCES; i++) {
    const seed = 12345 + i * 977;
    const r = prng(seed);
    let clock = BASE;
    let state = deepFreeze(emptyBoard());
    for (let step = 0; step < EVENTS; step++) {
      clock += 1000;
      const event = deepFreeze(makeEvent(r, clock));
      const where = `seed=${seed} step=${step} event=${JSON.stringify(event)}`;
      const before = state;
      let result;
      try {
        result = applyEvent(state, event);
      } catch (err) {
        assert.fail(`${where} applyEvent threw: ${err.message}`);
      }
      assert.ok(result && typeof result === 'object' && 'state' in result, `${where} no result.state`);
      state = deepFreeze(result.state);
      checkInvariants(before, state, where);
    }
  }
});

test('applyEvent never mutates a frozen input, even for malformed events', () => {
  const frozen = deepFreeze({ tasks: {}, agents: {} });
  const samples = [
    null, undefined, 1, 'x', [], {}, { type: 'assigned' }, { type: 'started', id: 't1' },
    { type: 'finished', id: 't1', status: 'done' }, { type: 'cancelled', id: 't1' },
  ];
  for (const ev of samples) {
    assert.doesNotThrow(() => applyEvent(frozen, deepFreeze(ev)), `event ${JSON.stringify(ev)}`);
  }
});

test('nested token inside goal or result must not reach state', () => {
  let s = applyEvent(emptyBoard(), {
    type: 'assigned', ts: '2026-11-30T00:00:00.000Z',
    task: { id: 't1', agent: 'a1', goal: { token: 'SECRET' } },
  }).state;
  s = applyEvent(s, {
    type: 'finished', ts: '2026-11-30T00:00:01.000Z', id: 't1', agent: 'a1',
    status: 'done', result: { token: 'SECRET' },
  }).state;
  assert.deepEqual(tokenPaths(s), []);
});

test('files keeps only string entries', () => {
  const s = applyEvent(emptyBoard(), {
    type: 'assigned', ts: '2026-11-30T00:00:00.000Z',
    task: { id: 't1', agent: 'a1', files: ['a.js', 7, { token: 'SECRET' }, null, 'b.js'] },
  }).state;
  assert.deepEqual(s.tasks.t1.files, ['a.js', 'b.js']);
  assert.deepEqual(tokenPaths(s), []);
});
