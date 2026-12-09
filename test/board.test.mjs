import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COLUMNS, emptyBoard, applyEvent } from '../src/board.mjs';

const T0 = '2026-11-30T10:00:00.000Z';
const T1 = '2026-11-30T10:01:00.000Z';
const T2 = '2026-11-30T10:02:00.000Z';

const brokerTask = (over = {}) => ({
  id: 't1',
  agent: 'alpha',
  role: 'backend-agent',
  repo: 'dind-kanban',
  goal: 'Write the reducer',
  files: ['src/board.mjs'],
  check: 'npm test',
  context: 'SECRET-CONTEXT',
  out_of_scope: 'nothing else',
  from: 'lead',
  fromTask: 'parent-1',
  token: 'SECRET-TOKEN',
  ...over,
});

const assigned = (ts = T0, over = {}) => ({ ts, type: 'assigned', task: brokerTask(over) });

function run(events) {
  let state = emptyBoard();
  let last = null;
  for (const ev of events) {
    const r = applyEvent(state, ev);
    state = r.state;
    last = r.task;
  }
  return { state, task: last };
}

test('COLUMNS lists the five columns in order', () => {
  assert.deepEqual(COLUMNS, ['assigned', 'working', 'done', 'blocked', 'cancelled']);
});

test('emptyBoard returns a fresh empty board each call', () => {
  const a = emptyBoard();
  const b = emptyBoard();
  assert.deepEqual(a, { tasks: {}, agents: {} });
  assert.notEqual(a, b);
});

test('assigned creates a task in column assigned and reserves the agent', () => {
  const { state, task } = applyEvent(emptyBoard(), assigned());
  assert.equal(task.id, 't1');
  assert.equal(task.column, 'assigned');
  assert.equal(task.createdAt, T0);
  assert.equal(task.updatedAt, T0);
  assert.deepEqual(task.history, [{ column: 'assigned', ts: T0 }]);
  assert.deepEqual(state.agents, { alpha: { taskId: 't1' } });
  assert.equal(state.tasks.t1, task);
});

test('full lifecycle to done frees the agent and records history', () => {
  const events = [
    assigned(T0),
    { ts: T1, type: 'started', id: 't1', agent: 'alpha' },
    { ts: T2, type: 'finished', id: 't1', agent: 'alpha', status: 'done', result: 'ok', open: 'none' },
  ];
  const { state, task } = run(events);
  assert.equal(task.column, 'done');
  assert.equal(task.status, 'done');
  assert.equal(task.result, 'ok');
  assert.equal(task.open, 'none');
  assert.equal(task.createdAt, T0);
  assert.equal(task.updatedAt, T2);
  assert.deepEqual(task.history, [
    { column: 'assigned', ts: T0 },
    { column: 'working', ts: T1 },
    { column: 'done', ts: T2 },
  ]);
  assert.deepEqual(state.agents, { alpha: { taskId: null } });
});

test('started moves the task to working and returns the changed task', () => {
  const { state } = applyEvent(emptyBoard(), assigned());
  const r = applyEvent(state, { ts: T1, type: 'started', id: 't1', agent: 'alpha' });
  assert.equal(r.task.column, 'working');
  assert.equal(r.state.tasks.t1.column, 'working');
  assert.equal(r.task.updatedAt, T1);
});

test('blocked: finished with status blocked lands in blocked and frees the agent', () => {
  const { state, task } = run([
    assigned(T0),
    { ts: T1, type: 'started', id: 't1', agent: 'alpha' },
    { ts: T2, type: 'finished', id: 't1', agent: 'alpha', status: 'blocked', result: 'need API key', open: 'key' },
  ]);
  assert.equal(task.column, 'blocked');
  assert.equal(task.status, 'blocked');
  assert.equal(task.result, 'need API key');
  assert.equal(task.open, 'key');
  assert.equal(state.agents.alpha.taskId, null);
});

test('finished with an invalid status is ignored', () => {
  const { state } = applyEvent(emptyBoard(), assigned());
  const r = applyEvent(state, { ts: T1, type: 'finished', id: 't1', agent: 'alpha', status: 'working' });
  assert.equal(r.task, null);
  assert.equal(r.state, state);
});

test('assign_failed moves to cancelled, stores the error and frees the agent', () => {
  const { state, task } = run([
    assigned(T0),
    { ts: T1, type: 'assign_failed', id: 't1', agent: 'alpha', error: 'no slot' },
  ]);
  assert.equal(task.column, 'cancelled');
  assert.equal(task.error, 'no slot');
  assert.deepEqual(task.history, [
    { column: 'assigned', ts: T0 },
    { column: 'cancelled', ts: T1 },
  ]);
  assert.equal(state.agents.alpha.taskId, null);
});

test('cancelled moves to cancelled and frees the agent', () => {
  const { state, task } = run([
    assigned(T0),
    { ts: T1, type: 'started', id: 't1', agent: 'alpha' },
    { ts: T2, type: 'cancelled', id: 't1', agent: 'alpha' },
  ]);
  assert.equal(task.column, 'cancelled');
  assert.equal(task.updatedAt, T2);
  assert.equal(state.agents.alpha.taskId, null);
});

test('a freed agent can take a new task', () => {
  const { state } = run([
    assigned(T0),
    { ts: T1, type: 'cancelled', id: 't1', agent: 'alpha' },
    assigned(T2, { id: 't2' }),
  ]);
  assert.deepEqual(state.agents.alpha, { taskId: 't2' });
});

test('token, context and unknown fields never reach state', () => {
  const { state } = applyEvent(emptyBoard(), assigned(T0, { unknownField: 'XYZ' }));
  const json = JSON.stringify(state);
  assert.ok(!json.includes('SECRET-TOKEN'));
  assert.ok(!json.includes('SECRET-CONTEXT'));
  assert.ok(!json.includes('XYZ'));
  assert.ok(!json.includes('out_of_scope'));
  assert.ok(!json.includes('"token"'));
  assert.equal(state.tasks.t1.check, 'npm test');
  const allowed = new Set(['id', 'agent', 'role', 'repo', 'goal', 'files', 'from', 'fromTask',
    'check', 'column', 'status', 'result', 'open', 'error', 'createdAt', 'updatedAt', 'history', 'usage']);
  for (const key of Object.keys(state.tasks.t1)) assert.ok(allowed.has(key), key);
});

test('a non-string check becomes null', () => {
  const { state } = applyEvent(emptyBoard(), assigned(T0, { check: 42 }));
  assert.equal(state.tasks.t1.check, null);
});

test('input state and events are not mutated', () => {
  const before = emptyBoard();
  const r1 = applyEvent(before, assigned());
  const snapshot = JSON.stringify(r1.state);
  const frozenInput = JSON.parse(snapshot);
  const ev = { ts: T1, type: 'finished', id: 't1', agent: 'alpha', status: 'done', result: 'ok', open: null };
  const evSnap = JSON.stringify(ev);

  const r2 = applyEvent(r1.state, ev);
  assert.equal(JSON.stringify(r1.state), snapshot);
  assert.deepEqual(JSON.parse(snapshot), frozenInput);
  assert.equal(JSON.stringify(ev), evSnap);
  assert.notEqual(r2.state, r1.state);
  assert.notEqual(r2.state.tasks, r1.state.tasks);
  assert.notEqual(r2.state.agents, r1.state.agents);
  assert.equal(r2.state.tasks.t1.column, 'done');

  const agentsBefore = JSON.stringify(r1.state.agents);
  applyEvent(r1.state, { ts: T2, type: 'cancelled', id: 't1', agent: 'alpha' });
  assert.equal(JSON.stringify(r1.state.agents), agentsBefore);
});

test('duplicate assigned for the same id is ignored', () => {
  const { state } = applyEvent(emptyBoard(), assigned(T0));
  const r = applyEvent(state, assigned(T1, { goal: 'different' }));
  assert.equal(r.task, null);
  assert.equal(r.state, state);
  assert.equal(r.state.tasks.t1.goal, 'Write the reducer');
});

test('events for an unknown task id are ignored', () => {
  const { state } = applyEvent(emptyBoard(), assigned());
  for (const type of ['started', 'finished', 'assign_failed', 'cancelled']) {
    const r = applyEvent(state, { ts: T1, type, id: 'nope', agent: 'alpha', status: 'done' });
    assert.equal(r.task, null, type);
    assert.equal(r.state, state, type);
  }
});

test('unknown event types are ignored', () => {
  const { state } = applyEvent(emptyBoard(), assigned());
  const r = applyEvent(state, { ts: T1, type: 'exploded', id: 't1' });
  assert.equal(r.task, null);
  assert.equal(r.state, state);
});

test('garbage events are ignored and never throw', () => {
  const { state } = applyEvent(emptyBoard(), assigned());
  const garbage = [
    null,
    undefined,
    42,
    'started',
    [],
    {},
    { type: 42 },
    { type: 'started' },
    { type: 'started', id: null },
    { type: 'started', id: '' },
    { type: 'started', id: '__proto__' },
    { type: 'assigned' },
    { type: 'assigned', task: null },
    { type: 'assigned', task: 'x' },
    { type: 'assigned', task: { agent: 'beta' } },
    { type: 'assigned', task: { id: 'n1' } },
    { type: 'assigned', task: { id: '__proto__', agent: 'beta' } },
    { type: 'finished', id: 't1' },
    { type: 'finished', id: 't1', status: 'bogus' },
    { type: 'toString' },
    { type: '__proto__' },
  ];
  for (const ev of garbage) {
    let r;
    assert.doesNotThrow(() => { r = applyEvent(state, ev); });
    assert.equal(r.task, null, JSON.stringify(ev));
    assert.equal(r.state, state, JSON.stringify(ev));
  }
  assert.equal(Object.getPrototypeOf(state.tasks), Object.prototype);
  assert.equal(({}).polluted, undefined);
});

test('malformed state is treated as an empty board and never throws', () => {
  for (const bad of [null, undefined, 7, 'x', [], {}, { tasks: null, agents: {} }]) {
    let r;
    assert.doesNotThrow(() => { r = applyEvent(bad, assigned()); });
    assert.deepEqual(Object.keys(r.state.tasks), ['t1']);
    assert.deepEqual(r.state.agents, { alpha: { taskId: 't1' } });
  }
});

test('a non-array files value becomes an empty array', () => {
  const { task } = applyEvent(emptyBoard(), assigned(T0, { files: 'a.js' }));
  assert.deepEqual(task.files, []);
});

test('finished before started lands in done with history assigned -> done', () => {
  const { state, task } = run([
    assigned(T0),
    { ts: T1, type: 'finished', id: 't1', agent: 'alpha', status: 'done', result: 'early', open: null },
  ]);
  assert.equal(task.column, 'done');
  assert.deepEqual(task.history, [
    { column: 'assigned', ts: T0 },
    { column: 'done', ts: T1 },
  ]);
  assert.equal(state.agents.alpha.taskId, null);
});

test('a repeated started does not add a second working entry to history', () => {
  const { task } = run([
    assigned(T0),
    { ts: T1, type: 'started', id: 't1', agent: 'alpha' },
    { ts: T2, type: 'started', id: 't1', agent: 'alpha' },
  ]);
  assert.equal(task.column, 'working');
  assert.equal(task.updatedAt, T2);
  assert.deepEqual(task.history, [
    { column: 'assigned', ts: T0 },
    { column: 'working', ts: T1 },
  ]);
});

test('a new assigned for a busy agent does not free the old task when it finishes', () => {
  let { state } = run([assigned(T0)]);
  state = applyEvent(state, assigned(T1, { id: 't2' })).state;
  assert.deepEqual(state.agents.alpha, { taskId: 't2' });
  const fin = applyEvent(state, { ts: T2, type: 'finished', id: 't1', agent: 'alpha', status: 'done' });
  assert.equal(fin.task.column, 'done');
  assert.deepEqual(fin.state.agents.alpha, { taskId: 't2' }, 'alpha must stay on t2');
  const fin2 = applyEvent(fin.state, { ts: T2, type: 'finished', id: 't2', agent: 'alpha', status: 'done' });
  assert.deepEqual(fin2.state.agents.alpha, { taskId: null });
});

test('cancelling or failing an old task leaves the agent on its new task', () => {
  let { state } = run([assigned(T0)]);
  state = applyEvent(state, assigned(T1, { id: 't2' })).state;
  const c = applyEvent(state, { ts: T2, type: 'cancelled', id: 't1', agent: 'alpha' });
  assert.deepEqual(c.state.agents.alpha, { taskId: 't2' });
  const f = applyEvent(c.state, { ts: T2, type: 'assign_failed', id: 't1', agent: 'alpha', error: 'x' });
  assert.deepEqual(f.state.agents.alpha, { taskId: 't2' });
});

test('a duplicate assigned for another agent does not reserve that agent', () => {
  const { state } = run([
    assigned(T0),
    assigned(T1, { agent: 'beta' }),
  ]);
  assert.equal(state.tasks.t1.agent, 'alpha');
  assert.deepEqual(state.agents, { alpha: { taskId: 't1' } });
});

test('Object prototype names are ordinary ids and agents, not lookups', () => {
  const empty = emptyBoard();
  for (const id of ['toString', 'constructor', 'hasOwnProperty']) {
    const r = applyEvent(empty, { ts: T1, type: 'started', id, agent: 'x' });
    assert.equal(r.task, null, id);
  }
  const { state, task } = run([assigned(T0, { id: 'hasOwnProperty', agent: 'toString' })]);
  assert.equal(task.id, 'hasOwnProperty');
  assert.deepEqual(state.agents.toString, { taskId: 'hasOwnProperty' });
  assert.equal(Object.getPrototypeOf(state.tasks), Object.prototype);
});

test('token and unknown fields on lifecycle events never reach state', () => {
  const { state } = run([
    assigned(T0),
    { ts: T1, type: 'started', id: 't1', agent: 'alpha', token: 'SECRET-TOKEN', extra: 'XYZ' },
    { ts: T2, type: 'finished', id: 't1', agent: 'alpha', status: 'done', result: 'ok', token: 'SECRET-TOKEN', extra: 'XYZ' },
  ]);
  const json = JSON.stringify(state);
  assert.ok(!json.includes('SECRET-TOKEN'));
  assert.ok(!json.includes('XYZ'));
});

test('an event without ts still creates the task and reserves the agent', () => {
  const { state, task } = applyEvent(emptyBoard(), { type: 'assigned', task: brokerTask() });
  assert.equal(task.id, 't1');
  assert.deepEqual(state.agents, { alpha: { taskId: 't1' } });
});

test('a new task starts with null status, result, open, error', () => {
  const { task } = applyEvent(emptyBoard(), assigned());
  for (const key of ['status', 'result', 'open', 'error']) assert.equal(task[key], null, key);
});

test('an assigned event with no task object is ignored', () => {
  const r = applyEvent(emptyBoard(), { ts: T0, type: 'assigned', id: 'flat', agent: 'alpha' });
  assert.equal(r.task, null);
  assert.deepEqual(r.state.tasks, {});
});

test('a late started does not move a done task back to working', () => {
  const { state } = run([
    assigned(T0),
    { ts: T1, type: 'finished', id: 't1', agent: 'alpha', status: 'done' },
    { ts: T2, type: 'started', id: 't1', agent: 'alpha' },
  ]);
  assert.equal(state.tasks.t1.column, 'done');
});

test('a late cancelled does not overwrite a done task', () => {
  const { state } = run([
    assigned(T0),
    { ts: T1, type: 'finished', id: 't1', agent: 'alpha', status: 'done' },
    { ts: T2, type: 'cancelled', id: 't1', agent: 'alpha' },
  ]);
  assert.equal(state.tasks.t1.column, 'done');
});

// ---- usage events ----

const usage = (over = {}) => ({ input: 10, cacheWrite: 2, cacheRead: 30, output: 5, ...over });
const usageEv = (id, u, ts = T2) => ({ ts, type: 'usage', id, usage: u });

test('a fresh assigned task has usage null', () => {
  const { task } = applyEvent(emptyBoard(), assigned());
  assert.equal(task.usage, null);
});

test('usage sets the four counts and their total on the task', () => {
  const { state } = run([assigned()]);
  const r = applyEvent(state, usageEv('t1', usage()));
  assert.deepEqual(r.task.usage, { input: 10, cacheWrite: 2, cacheRead: 30, output: 5, total: 47 });
  assert.deepEqual(r.state.tasks.t1.usage, r.task.usage);
});

test('usage applies to done, blocked and cancelled tasks', () => {
  const finals = [
    [{ ts: T1, type: 'finished', id: 't1', agent: 'alpha', status: 'done' }, 'done'],
    [{ ts: T1, type: 'finished', id: 't1', agent: 'alpha', status: 'blocked' }, 'blocked'],
    [{ ts: T1, type: 'cancelled', id: 't1', agent: 'alpha' }, 'cancelled'],
  ];
  for (const [ev, column] of finals) {
    const { state } = run([assigned(), ev]);
    assert.equal(state.tasks.t1.column, column);
    const r = applyEvent(state, usageEv('t1', usage({ output: 9 })));
    assert.equal(r.task.usage.output, 9, column);
    assert.equal(r.task.usage.total, 10 + 2 + 30 + 9, column);
    assert.equal(r.task.column, column, column);
  }
});

test('usage on an unknown task id is ignored', () => {
  const { state } = run([assigned()]);
  const r = applyEvent(state, usageEv('nope', usage()));
  assert.equal(r.task, null);
  assert.equal(r.state, state);
});

test('usage with a missing, negative, float, NaN, Infinity, string or unsafe count is ignored', () => {
  const { state } = run([assigned()]);
  const bad = [
    null,
    'usage',
    [],
    { input: 1, cacheWrite: 1, cacheRead: 1 },
    usage({ input: undefined }),
    usage({ output: -1 }),
    usage({ cacheRead: 1.5 }),
    usage({ input: NaN }),
    usage({ cacheWrite: Infinity }),
    usage({ output: '5' }),
    usage({ input: null }),
    usage({ input: Number.MAX_SAFE_INTEGER + 1 }),
    usage({ input: Number.MAX_SAFE_INTEGER, output: 1 }), // total would be unsafe
  ];
  for (const u of bad) {
    const r = applyEvent(state, usageEv('t1', u));
    assert.equal(r.task, null, JSON.stringify(u));
    assert.equal(r.state, state, JSON.stringify(u));
  }
  const noField = applyEvent(state, { ts: T2, type: 'usage', id: 't1' });
  assert.equal(noField.task, null);
  assert.equal(noField.state, state);
});

test('extra keys on usage, such as token, are never copied into state', () => {
  const { state } = run([assigned()]);
  const r = applyEvent(state, usageEv('t1', usage({ token: 'SECRET-TOKEN', model: 'x' })));
  assert.deepEqual(Object.keys(r.task.usage).sort(), ['cacheRead', 'cacheWrite', 'input', 'output', 'total']);
  assert.ok(!JSON.stringify(r.state).includes('SECRET-TOKEN'));
});

test('identical usage is a no-op and returns the same state object', () => {
  const first = applyEvent(run([assigned()]).state, usageEv('t1', usage()));
  const again = applyEvent(first.state, usageEv('t1', usage()));
  assert.equal(again.task, null);
  assert.equal(again.state, first.state);
});

test('changed usage replaces the previous counts', () => {
  const first = applyEvent(run([assigned()]).state, usageEv('t1', usage()));
  const second = applyEvent(first.state, usageEv('t1', usage({ output: 50 })));
  assert.equal(second.task.usage.output, 50);
  assert.equal(second.task.usage.total, 10 + 2 + 30 + 50);
  assert.equal(first.state.tasks.t1.usage.output, 5, 'previous state is not mutated');
});

test('usage leaves column, history, updatedAt and agents unchanged', () => {
  const { state } = run([assigned(), { ts: T1, type: 'started', id: 't1', agent: 'alpha' }]);
  const before = state.tasks.t1;
  const r = applyEvent(state, usageEv('t1', usage(), T2));
  const after = r.state.tasks.t1;
  assert.equal(after.column, before.column);
  assert.deepEqual(after.history, before.history);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(r.state.agents, state.agents);
});
