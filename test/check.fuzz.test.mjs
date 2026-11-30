// Seeded fuzz of the task `check` field: the board reducer (applyEvent) and the
// open-task reader (readOpenTasks). Every failure prints its seed and step so it reproduces.
//
// Decision for readOpenTasks: `check` is copied only when it is a string, the same
// rule board.mjs applies with str(). Any other value (number, null, object, array,
// boolean) is left out of the record, so the reader never hands on a non-string check.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEvent, emptyBoard, COLUMNS } from '../src/board.mjs';
import { readOpenTasks } from '../src/source.mjs';

const EVENTS_PER_SEQUENCE = 40;
const SEQUENCES = 100; // 4000 seeded events in total
const TASK_IDS = Array.from({ length: 6 }, (_, i) => `t${i + 1}`);
const AGENTS = ['a1', 'a2', 'a3'];
const TERMINAL = new Set(['done', 'blocked', 'cancelled']);
const BASE = Date.UTC(2026, 10, 30);
const TOKEN_MARK = 'SECRET-TOK-MARK';
const CTX_MARK = 'CTX-MARK-VALUE';
// Field names the reader may copy (src/source.mjs TASK_FIELDS).
const TASK_FIELDS = ['id', 'agent', 'role', 'repo', 'goal', 'files', 'check', 'from', 'fromTask'];

// Park-Miller LCG: s = s * 16807 % 2147483647. Same seed, same sequence.
function prng(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

const pick = (r, a) => a[Math.floor(r() * a.length)];

// Random check value of any JSON-ish type. Strings never contain the markers.
function randomCheck(r) {
  const roll = r();
  if (roll < 0.4) return pick(r, ['npm test', 'node --check', '', 'lint ✓', 'a'.repeat(50)]);
  if (roll < 0.5) return pick(r, [0, 42, -1.5, 1e21]); // JSON-safe numbers only
  if (roll < 0.6) return null;
  if (roll < 0.7) return pick(r, [true, false]);
  if (roll < 0.8) return { cmd: 'x', nested: { deep: 1 } };
  if (roll < 0.9) return ['a', 'b'];
  return undefined; // key missing
}

function makeEvent(r, clock) {
  const id = pick(r, TASK_IDS);
  const agent = pick(r, AGENTS);
  const ts = r() < 0.05 ? undefined : new Date(clock).toISOString();
  const roll = r();
  if (roll < 0.05) return pick(r, [null, 7, 'x', []]);
  if (roll < 0.35) {
    // assigned, sometimes a duplicate with another check, sometimes carrying a token/context.
    const task = {
      id, agent, role: 'qa', repo: 'r', goal: 'g', files: ['a.js'],
      from: null, fromTask: null, token: TOKEN_MARK, context: CTX_MARK,
    };
    const c = randomCheck(r);
    if (c !== undefined) task.check = c;
    if (r() < 0.1) task.check = { token: TOKEN_MARK, note: CTX_MARK };
    return { type: 'assigned', ts, task };
  }
  if (roll < 0.5) return { type: 'started', ts, id, agent, check: randomCheck(r) };
  if (roll < 0.7) {
    return {
      type: 'finished', ts, id, agent, check: randomCheck(r),
      status: pick(r, ['done', 'blocked', 'other', undefined]),
      result: 'r', open: pick(r, [null, 'o']),
    };
  }
  if (roll < 0.8) return { type: 'assign_failed', ts, id, agent, error: 'boom', check: randomCheck(r) };
  if (roll < 0.9) return { type: 'cancelled', ts, id, agent, check: randomCheck(r) };
  return { type: 'bogus', ts, id, check: randomCheck(r) };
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

// Expected stored value of a check given the assigned event's value.
const expectedCheck = (v) => (typeof v === 'string' ? v : null);

test('fuzz: task.check stays a string or null and never changes after assigned', () => {
  let total = 0;
  for (let i = 0; i < SEQUENCES; i++) {
    const seed = 4242 + i * 613;
    const r = prng(seed);
    let clock = BASE;
    let state = deepFreeze(emptyBoard());
    const firstCheck = new Map(); // task id -> check stored when it was assigned
    for (let step = 0; step < EVENTS_PER_SEQUENCE; step++) {
      clock += 1000;
      total++;
      const event = deepFreeze(makeEvent(r, clock));
      const where = `seed=${seed} step=${step} event=${JSON.stringify(event)}`;
      const before = JSON.stringify(event);
      let result;
      try {
        result = applyEvent(state, event);
      } catch (err) {
        assert.fail(`${where} applyEvent threw: ${err.message}`);
      }
      assert.equal(JSON.stringify(event), before, `${where} input event was mutated`);
      const prev = state;
      state = deepFreeze(result.state);

      // The task created by this event (if any) takes the assigned value.
      if (event?.type === 'assigned' && result.task && !prev.tasks[result.task.id]) {
        const want = expectedCheck(event.task.check);
        assert.equal(result.task.check, want, `${where} new task check`);
        firstCheck.set(result.task.id, want);
      }

      for (const [id, t] of Object.entries(state.tasks)) {
        assert.ok(t.check === null || typeof t.check === 'string', `${where} ${id} check type ${typeof t.check}`);
        assert.ok(firstCheck.has(id), `${where} ${id} present without an assigned event`);
        assert.equal(t.check, firstCheck.get(id), `${where} ${id} check changed after assigned`);
        assert.ok(COLUMNS.includes(t.column), `${where} ${id} bad column`);
      }
      // Terminal tasks stay identical, check included.
      for (const [id, before2] of Object.entries(prev.tasks)) {
        if (TERMINAL.has(before2.column)) assert.deepEqual(state.tasks[id], before2, `${where} ${id} terminal changed`);
      }
      // Token and context values never reach state, in any form.
      const json = JSON.stringify(state);
      assert.ok(!json.includes(TOKEN_MARK), `${where} token value leaked into state`);
      assert.ok(!json.includes(CTX_MARK), `${where} context value leaked into state`);
      assert.deepEqual(tokenPaths(state), [], `${where} token key leaked into state`);
    }
  }
  assert.equal(total, SEQUENCES * EVENTS_PER_SEQUENCE);
});

// --- readOpenTasks ----------------------------------------------------------

const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// Write 200 seeded open-task records. Each record is a raw JSON string, so the
// `__proto__` key can be written as an own key (JSON.parse keeps it as own).
// Returns the expected input per record id.
function writeRecords(seed, count = 200) {
  const r = prng(seed);
  const dir = mkdtempSync(join(tmpdir(), 'check-fuzz-'));
  dirs.push(dir);
  const expected = new Map();
  for (let i = 0; i < count; i++) {
    const id = `r${i}`;
    const check = randomCheck(r);
    const parts = [`"id":${JSON.stringify(id)}`, `"agent":"a1"`, `"token":${JSON.stringify(TOKEN_MARK)}`];
    if (check !== undefined) parts.push(`"check":${JSON.stringify(check) ?? 'null'}`);
    if (r() < 0.3) parts.push(`"__proto__":{"check":"PROTO-CHECK","token":"${TOKEN_MARK}"}`);
    if (r() < 0.2) parts.push(`"constructor":{"prototype":{"check":"CTOR-CHECK"}}`);
    if (r() < 0.2) parts.push(`"context":"${CTX_MARK}"`);
    writeFileSync(join(dir, `${id}.json`), `{${parts.join(',')}}`);
    expected.set(id, { check, has: check !== undefined });
  }
  return { dir, expected };
}

test('fuzz: readOpenTasks copies only whitelisted fields and never token, context or prototype keys', () => {
  const seed = 9001;
  const { dir, expected } = writeRecords(seed);
  const out = readOpenTasks(dir);
  assert.equal(out.length, expected.size, `seed=${seed} record count`);
  for (const ev of out) {
    const t = ev.task;
    const where = `seed=${seed} id=${t.id}`;
    assert.equal(ev.type, 'assigned', where);
    assert.equal(Object.getPrototypeOf(t), Object.prototype, `${where} prototype replaced`);
    for (const k of Object.keys(t)) assert.ok(TASK_FIELDS.includes(k), `${where} unexpected key ${k}`);
    assert.ok(!Object.hasOwn(t, '__proto__'), `${where} own __proto__ key`);
    const json = JSON.stringify(t);
    assert.ok(!json.includes(TOKEN_MARK), `${where} token value leaked`);
    assert.ok(!json.includes(CTX_MARK), `${where} context value leaked`);
    assert.ok(!json.includes('PROTO-CHECK') && !json.includes('CTOR-CHECK'), `${where} prototype payload copied`);
  }
  // Prototype pollution must not have happened.
  assert.equal({}.check, undefined);
  assert.equal(Object.prototype.check, undefined);
});

test('fuzz: readOpenTasks keeps the check value unchanged when it copies one, and board state agrees', () => {
  for (let i = 0; i < 3; i++) {
    const seed = 777 + i * 31;
    const { dir, expected } = writeRecords(seed);
    for (const ev of readOpenTasks(dir)) {
      const want = expected.get(ev.task.id);
      const where = `seed=${seed} id=${ev.task.id}`;
      // A check that is copied is the record's own value, not a transformed one.
      if (Object.hasOwn(ev.task, 'check')) {
        assert.deepEqual(ev.task.check, want.check, `${where} copied check differs from record`);
      }
      // End to end: whatever the reader gives, the board stores a string or null.
      const { state } = applyEvent(emptyBoard(), ev);
      const stored = state.tasks[ev.task.id].check;
      assert.equal(stored, expectedCheck(want.check), `${where} board check`);
    }
  }
});

test('readOpenTasks drops a non-string check, so only strings reach the event',
  { todo: 'BUG: src/source.mjs:70-71 copies a non-string check (number, null, object, array, boolean) into the record' },
  () => {
    const { dir, expected } = writeRecords(31337);
    for (const ev of readOpenTasks(dir)) {
      const want = expected.get(ev.task.id);
      if (Object.hasOwn(ev.task, 'check')) {
        assert.equal(typeof ev.task.check, 'string', `id=${ev.task.id} check is ${JSON.stringify(ev.task.check)}`);
        assert.equal(ev.task.check, want.check, `id=${ev.task.id} check differs`);
      }
    }
  });

test('readOpenTasks never returns a token, even one nested inside check',
  { todo: 'BUG: src/source.mjs:70-71 copies an object check whole, so a token inside it leaves readOpenTasks' },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'check-fuzz-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'n1.json'), JSON.stringify({
      id: 'n1', agent: 'a1', check: { cmd: 'x', token: TOKEN_MARK },
    }));
    const json = JSON.stringify(readOpenTasks(dir));
    assert.ok(!json.includes(TOKEN_MARK), 'token nested in check was returned by readOpenTasks');
  });
