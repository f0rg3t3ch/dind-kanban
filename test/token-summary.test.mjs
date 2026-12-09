import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeTokens } from '../web/token-summary.mjs';

const ZTOT = { tasks: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0 };
const EMPTY = { total: ZTOT, agents: [] };

const usage = (input, cacheWrite, cacheRead, output) => ({
  input,
  cacheWrite,
  cacheRead,
  output,
  total: input + cacheWrite + cacheRead + output,
});

const task = (id, over = {}) => ({
  id,
  agent: 'alpha',
  role: 'backend-agent',
  repo: 'dind-kanban',
  goal: 'secret goal text',
  column: 'working',
  usage: usage(1, 2, 3, 4),
  ...over,
});

const state = (tasks, agents = {}) => ({
  tasks: Object.fromEntries(tasks.map((t) => [t.id, t])),
  agents,
});

const row = (rows, agent) => rows.find((r) => r.agent === agent);

test('sums totals and gives the per-agent breakdown', () => {
  const s = summarizeTokens(
    state([
      task('t1', { agent: 'alpha', usage: usage(1, 2, 3, 4) }),
      task('t2', { agent: 'alpha', usage: usage(10, 0, 0, 5) }),
      task('t3', { agent: 'beta', usage: usage(0, 0, 100, 0) }),
    ]),
  );
  assert.deepEqual(s.total, { tasks: 3, input: 11, cacheWrite: 2, cacheRead: 103, output: 9, total: 125 });
  assert.deepEqual(s.agents, [
    { agent: 'beta', role: '', busy: false, tasks: 1, input: 0, cacheWrite: 0, cacheRead: 100, output: 0, total: 100 },
    { agent: 'alpha', role: '', busy: false, tasks: 2, input: 11, cacheWrite: 2, cacheRead: 3, output: 9, total: 25 },
  ]);
});

test('bad usage fields count as 0', () => {
  const s = summarizeTokens(
    state([
      task('t1', {
        usage: { input: -1, cacheWrite: 1.5, cacheRead: '7', output: Number.MAX_SAFE_INTEGER + 2 },
      }),
      task('t2', { usage: { input: 4, cacheWrite: NaN, cacheRead: Infinity, output: null } }),
      task('t3', { usage: null }),
      task('t4', { usage: 'many' }),
      task('t5', { usage: { input: 2, cacheWrite: 0, cacheRead: 0, output: 0 } }),
    ]),
  );
  assert.deepEqual(s.total, { tasks: 2, input: 6, cacheWrite: 0, cacheRead: 0, output: 0, total: 6 });
  assert.equal(row(s.agents, 'alpha').tasks, 2);
});

test('inconsistent usage.total is ignored', () => {
  const s = summarizeTokens(
    state([task('t1', { usage: { input: 1, cacheWrite: 1, cacheRead: 1, output: 1, total: 999 } })]),
  );
  assert.equal(s.total.total, 4);
  assert.equal(s.agents[0].total, 4);

  const zeroed = summarizeTokens(state([task('t2', { usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 50 } })]));
  assert.equal(zeroed.total.total, 0);
  assert.equal(zeroed.total.tasks, 0);
});

test('tasks with zero total do not count as tasks', () => {
  const s = summarizeTokens(state([task('t1', { usage: null }), task('t2', { usage: usage(0, 0, 0, 0) })]));
  assert.equal(s.total.tasks, 0);
  assert.equal(row(s.agents, 'alpha').tasks, 0);
  assert.equal(row(s.agents, 'alpha').total, 0);
});

test('idle agents from state.agents get a zero row', () => {
  const s = summarizeTokens(
    state([task('t1', { agent: 'alpha' })], { alpha: { taskId: null }, idle: { taskId: null } }),
  );
  assert.deepEqual(row(s.agents, 'idle'), {
    agent: 'idle',
    role: '',
    busy: false,
    tasks: 0,
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: 0,
    total: 0,
  });
  assert.equal(s.agents.length, 2);
  assert.equal(s.agents[1].agent, 'idle');
});

test('busy agent takes the role of its current task', () => {
  const s = summarizeTokens(
    state(
      [
        task('t1', { agent: 'alpha', role: 'frontend-agent', column: 'working' }),
        task('t2', { agent: 'beta', role: 'backend-agent', column: 'done' }),
      ],
      {
        alpha: { taskId: 't1' },
        beta: { taskId: 'missing' },
        gamma: { taskId: 't2' },
        delta: 'not an object',
      },
    ),
  );
  const alpha = row(s.agents, 'alpha');
  assert.equal(alpha.busy, true);
  assert.equal(alpha.role, 'frontend-agent');
  const beta = row(s.agents, 'beta');
  assert.equal(beta.busy, false);
  assert.equal(beta.role, '');
  const gamma = row(s.agents, 'gamma');
  assert.equal(gamma.busy, true);
  assert.equal(gamma.role, 'backend-agent');
  assert.equal(row(s.agents, 'delta').busy, false);
});

test('busy and role are unaffected by an invalid task', () => {
  const s = summarizeTokens(
    state([task('t1', { agent: '' })], { alpha: { taskId: 't1' } }),
  );
  assert.equal(row(s.agents, 'alpha').busy, false);
  assert.equal(row(s.agents, 'alpha').role, '');
});

test('rows sort by total descending, then agent name ascending', () => {
  const s = summarizeTokens(
    state([
      task('t1', { agent: 'carol', usage: usage(5, 0, 0, 0) }),
      task('t2', { agent: 'bob', usage: usage(5, 0, 0, 0) }),
      task('t3', { agent: 'alice', usage: usage(5, 0, 0, 0) }),
      task('t4', { agent: 'dave', usage: usage(50, 0, 0, 0) }),
      task('t5', { agent: 'erin', usage: usage(0, 0, 0, 0) }),
    ], { aaron: { taskId: null } }),
  );
  assert.deepEqual(s.agents.map((r) => r.agent), ['dave', 'alice', 'bob', 'carol', 'aaron', 'erin']);
});

test('__proto__ works as an agent name', () => {
  const tasks = JSON.parse(
    '{"t1":{"id":"t1","agent":"__proto__","role":"backend-agent","column":"working","usage":{"input":3,"cacheWrite":0,"cacheRead":0,"output":1}}}',
  );
  const agents = JSON.parse('{"__proto__":{"taskId":"t1"}}');
  const s = summarizeTokens({ tasks, agents });
  assert.equal(s.total.tasks, 1);
  assert.equal(s.total.total, 4);
  const r = row(s.agents, '__proto__');
  assert.ok(r);
  assert.equal(r.busy, true);
  assert.equal(r.role, 'backend-agent');
  assert.equal(r.total, 4);
  assert.equal(s.agents.length, 1);
});

test('names that look like Object.prototype members are plain agents', () => {
  const s = summarizeTokens(
    state([task('t1', { agent: 'constructor', usage: usage(2, 0, 0, 0) })]),
  );
  const r = row(s.agents, 'constructor');
  assert.equal(r.busy, false);
  assert.equal(r.role, '');
  assert.equal(r.total, 2);
  assert.equal(s.agents.length, 1);
});

test('invalid tasks are skipped', () => {
  const s = summarizeTokens({
    tasks: {
      a: null,
      b: 'text',
      c: ['array'],
      d: { id: '', agent: 'x', usage: usage(1, 0, 0, 0) },
      e: { id: 7, agent: 'x', usage: usage(1, 0, 0, 0) },
      f: { id: 'f', agent: '', usage: usage(1, 0, 0, 0) },
      g: { id: 'g', agent: 42, usage: usage(1, 0, 0, 0) },
      h: { id: 'h', agent: 'ok', usage: usage(8, 0, 0, 0) },
      i: { id: 'h', agent: 'dup', usage: usage(100, 0, 0, 0) },
    },
    agents: {},
  });
  assert.equal(s.total.tasks, 1);
  assert.equal(s.total.total, 8);
  assert.deepEqual(s.agents.map((r) => r.agent), ['ok']);
});

test('non-object state, tasks and agents are treated as empty', () => {
  for (const bad of [null, undefined, 3, 'state', [], [state([task('t1')])], () => {}]) {
    assert.deepEqual(summarizeTokens(bad), EMPTY);
  }
  assert.deepEqual(summarizeTokens({}), EMPTY);
  assert.deepEqual(summarizeTokens({ tasks: null, agents: 'x' }), EMPTY);
  assert.deepEqual(summarizeTokens({ tasks: [task('t1')], agents: [] }), EMPTY);
  assert.deepEqual(summarizeTokens({ tasks: 'nope', agents: { alpha: { taskId: null } } }), {
    total: ZTOT,
    agents: [{ agent: 'alpha', role: '', busy: false, tasks: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0 }],
  });
});

test('a throwing getter does not throw out of summarizeTokens', () => {
  const hostile = {
    get tasks() {
      throw new Error('boom');
    },
    agents: {},
  };
  assert.deepEqual(summarizeTokens(hostile), EMPTY);
});

test('output carries only the listed keys', () => {
  const s = summarizeTokens(
    state([task('t1', { goal: 'g', token: 'secret', files: ['a'], result: 'r' })], { alpha: { taskId: 't1', token: 'x' } }),
  );
  assert.deepEqual(Object.keys(s).sort(), ['agents', 'total']);
  assert.deepEqual(Object.keys(s.total).sort(), ['cacheRead', 'cacheWrite', 'input', 'output', 'tasks', 'total']);
  assert.deepEqual(Object.keys(s.agents[0]).sort(), [
    'agent', 'busy', 'cacheRead', 'cacheWrite', 'input', 'output', 'role', 'tasks', 'total',
  ]);
  const text = JSON.stringify(s);
  assert.ok(!text.includes('secret'));
  assert.ok(!text.includes('goal'));
  assert.ok(!text.includes('"token"'));
});
