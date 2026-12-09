import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizePlan } from '../web/plan-summary.mjs';

const ZERO = { assigned: 0, working: 0, done: 0, blocked: 0, cancelled: 0 };
const ZTOK = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0 };
const EMPTY = { total: 0, byColumn: ZERO, roots: [], tokens: ZTOK };

const task = (id, over = {}) => ({
  id,
  agent: `agent-${id}`,
  role: 'backend-agent',
  goal: `goal ${id}`,
  column: 'working',
  fromTask: '',
  createdAt: '2026-11-30T10:00:00.000Z',
  ...over,
});

const stateOf = (...list) => ({ tasks: Object.fromEntries(list.map((t) => [t.id, t])) });

const counts = (over) => ({ ...ZERO, ...over });

test('non-object state gives the empty summary', () => {
  for (const state of [null, undefined, 'tasks', [], 5, true]) {
    assert.deepEqual(summarizePlan(state), EMPTY);
  }
});

test('state with non-object tasks gives the empty summary', () => {
  for (const tasks of [null, undefined, [], 'x', 3, [task('a')]]) {
    assert.deepEqual(summarizePlan({ tasks }), EMPTY);
  }
  assert.deepEqual(summarizePlan({}), EMPTY);
});

test('empty tasks give zeros and no roots', () => {
  assert.deepEqual(summarizePlan({ tasks: {} }), EMPTY);
});

test('malformed entries are skipped', () => {
  const state = {
    tasks: {
      a: null,
      b: 'text',
      c: 42,
      d: [task('d')],
      e: { column: 'done' },
      f: { id: '', column: 'done' },
      g: { id: 7, column: 'done' },
      h: { id: 'h' },
      ok: task('ok', { column: 'done' }),
    },
  };
  const s = summarizePlan(state);
  assert.equal(s.total, 1);
  assert.deepEqual(s.byColumn, counts({ done: 1 }));
  assert.deepEqual(s.roots.map((r) => r.id), ['ok']);
});

test('unknown or missing column is skipped', () => {
  const state = stateOf(
    task('bad1', { column: 'archived' }),
    task('bad2', { column: 'Done' }),
    task('bad3', { column: undefined }),
    task('good', { column: 'blocked' }),
  );
  delete state.tasks.bad3.column;
  const s = summarizePlan(state);
  assert.equal(s.total, 1);
  assert.deepEqual(s.byColumn, counts({ blocked: 1 }));
  assert.deepEqual(s.roots.map((r) => r.id), ['good']);
});

test('total and byColumn count every valid task across all five columns', () => {
  const state = stateOf(
    task('a', { column: 'assigned' }),
    task('b', { column: 'working' }),
    task('c', { column: 'working' }),
    task('d', { column: 'done' }),
    task('e', { column: 'blocked' }),
    task('f', { column: 'cancelled' }),
    { id: 'x', column: 'nope' },
  );
  const s = summarizePlan(state);
  assert.equal(s.total, 6);
  assert.deepEqual(s.byColumn, { assigned: 1, working: 2, done: 1, blocked: 1, cancelled: 1 });
});

test('children are grouped under their root with their own counts', () => {
  const state = stateOf(
    task('root', { goal: 'Plan it' }),
    task('c1', { fromTask: 'root', column: 'working' }),
    task('c2', { fromTask: 'root', column: 'done' }),
    task('c3', { fromTask: 'root', column: 'done' }),
  );
  const s = summarizePlan(state);
  assert.equal(s.total, 4);
  assert.equal(s.roots.length, 1);
  assert.deepEqual(s.roots[0].children, {
    total: 3,
    byColumn: counts({ working: 1, done: 2 }),
  });
});

test('root without children has an empty children summary', () => {
  const s = summarizePlan(stateOf(task('solo', { column: 'assigned' })));
  assert.deepEqual(s.roots[0].children, { total: 0, byColumn: ZERO });
});

test('orphan whose fromTask names no valid task becomes a root', () => {
  const state = stateOf(
    task('o1', { fromTask: 'missing-parent', column: 'done' }),
    task('o2', { fromTask: 'bad-col' }),
  );
  state.tasks['bad-col'] = { id: 'bad-col', column: 'weird' };
  const s = summarizePlan(state);
  assert.deepEqual(s.roots.map((r) => r.id), ['o1', 'o2']);
  assert.equal(s.total, 2);
});

test('a fromTask naming a skipped entry still makes the task a root', () => {
  const state = stateOf(task('kid', { fromTask: 'ghost' }));
  state.tasks.ghost = null;
  const s = summarizePlan(state);
  assert.deepEqual(s.roots.map((r) => r.id), ['kid']);
});

test('grandchildren count under their own parent, not the root', () => {
  const state = stateOf(
    task('R'),
    task('C1', { fromTask: 'R', column: 'working' }),
    task('G1', { fromTask: 'C1', column: 'done' }),
    task('G2', { fromTask: 'C1', column: 'done' }),
  );
  const s = summarizePlan(state);
  assert.equal(s.total, 4);
  assert.deepEqual(s.roots.map((r) => r.id), ['R']);
  assert.deepEqual(s.roots[0].children, { total: 1, byColumn: counts({ working: 1 }) });
});

test('a child whose parent is a root is not also listed as a root', () => {
  const s = summarizePlan(stateOf(task('P'), task('K', { fromTask: 'P' })));
  assert.deepEqual(s.roots.map((r) => r.id), ['P']);
  assert.equal(s.roots[0].children.total, 1);
});

test('ids __proto__ and constructor work as ordinary ids', () => {
  const state = JSON.parse(
    '{"tasks":{' +
      '"__proto__":{"id":"__proto__","column":"done","goal":"proto goal","createdAt":"2026-11-30T10:00:00.000Z"},' +
      '"constructor":{"id":"constructor","column":"working","fromTask":"__proto__"},' +
      '"toString":{"id":"toString","column":"blocked","fromTask":"constructor"},' +
      '"orph":{"id":"orph","column":"cancelled","fromTask":"hasOwnProperty"}' +
      '}}',
  );
  const s = summarizePlan(state);
  assert.equal(s.total, 4);
  assert.deepEqual(s.byColumn, { assigned: 0, working: 1, done: 1, blocked: 1, cancelled: 1 });
  assert.deepEqual(s.roots.map((r) => r.id), ['__proto__', 'orph']);
  assert.equal(s.roots[0].goal, 'proto goal');
  assert.deepEqual(s.roots[0].children, { total: 1, byColumn: counts({ working: 1 }) });
});

test('fromTask of "__proto__" does not match an inherited property', () => {
  const s = summarizePlan(stateOf(task('x', { fromTask: '__proto__' })));
  assert.deepEqual(s.roots.map((r) => r.id), ['x']);
});

test('roots sort by createdAt ascending, invalid dates last, then id', () => {
  const state = stateOf(
    task('late', { createdAt: '2026-12-02T00:00:00.000Z' }),
    task('early', { createdAt: '2026-11-01T00:00:00.000Z' }),
    task('bad-date', { createdAt: 'not a date' }),
    task('no-date', { createdAt: undefined }),
    task('tie-b', { createdAt: '2026-11-15T00:00:00.000Z' }),
    task('tie-a', { createdAt: '2026-11-15T00:00:00.000Z' }),
    task('num-date', { createdAt: 1234 }),
  );
  delete state.tasks['no-date'].createdAt;
  const s = summarizePlan(state);
  assert.deepEqual(
    s.roots.map((r) => r.id),
    ['early', 'tie-a', 'tie-b', 'late', 'bad-date', 'no-date', 'num-date'],
  );
});

test('root entries carry only id, goal, agent, role, column, children', () => {
  const state = stateOf(
    task('r', {
      column: 'blocked',
      files: ['secret/file.txt'],
      context: 'SECRET-CONTEXT',
      out_of_scope: 'SECRET-SCOPE',
      check: 'SECRET-CHECK',
      token: 'SECRET-TOKEN',
      history: [{ column: 'blocked', ts: 'x' }],
      result: 'SECRET-RESULT',
      open: 'SECRET-OPEN',
      error: 'SECRET-ERROR',
    }),
  );
  const s = summarizePlan(state);
  assert.deepEqual(Object.keys(s.roots[0]).sort(), ['agent', 'children', 'column', 'goal', 'id', 'role', 'tokens']);
  assert.deepEqual(Object.keys(s.roots[0].children).sort(), ['byColumn', 'total']);
  const json = JSON.stringify(s);
  for (const word of ['SECRET', 'secret/file', 'history']) {
    assert.equal(json.includes(word), false, `leaked ${word}`);
  }
});

test('missing or non-string text fields become empty strings', () => {
  const s = summarizePlan(
    stateOf({ id: 'bare', column: 'done', goal: 12, agent: null, role: ['x'], fromTask: 9 }),
  );
  assert.deepEqual(s.roots[0], {
    id: 'bare',
    goal: '',
    agent: '',
    role: '',
    column: 'done',
    children: { total: 0, byColumn: ZERO },
    tokens: ZTOK,
  });
});

test('a repeated id keeps its first entry and is counted once', () => {
  const state = { tasks: { a: task('dup', { column: 'done' }), b: task('dup', { column: 'blocked' }) } };
  const s = summarizePlan(state);
  assert.equal(s.total, 1);
  assert.deepEqual(s.byColumn, counts({ done: 1 }));
  assert.equal(s.roots.length, 1);
});

test('input state is not mutated', () => {
  const state = stateOf(task('p'), task('c', { fromTask: 'p' }), { id: 'junk' });
  const before = JSON.stringify(state);
  summarizePlan(state);
  assert.equal(JSON.stringify(state), before);
});

test('a throwing getter gives the empty summary instead of throwing', () => {
  const tasks = {};
  Object.defineProperty(tasks, 'boom', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.deepEqual(summarizePlan({ tasks }), EMPTY);
});

const usage = (over) => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0, ...over });
const tok = (over) => ({ ...ZTOK, ...over });

test('tokens sum usage across all valid tasks, finished and cancelled included', () => {
  const state = stateOf(
    task('a', { column: 'working', usage: usage({ input: 10, cacheWrite: 1, cacheRead: 2, output: 3 }) }),
    task('b', { column: 'done', usage: usage({ input: 5, cacheWrite: 0, cacheRead: 4, output: 6 }) }),
    task('c', { column: 'cancelled', usage: usage({ input: 100, output: 200 }) }),
  );
  const s = summarizePlan(state);
  assert.deepEqual(s.tokens, tok({ input: 115, cacheWrite: 1, cacheRead: 6, output: 209, total: 331 }));
});

test('a null usage counts as zero tokens', () => {
  const s = summarizePlan(stateOf(task('a', { usage: null }), task('b', { usage: usage({ output: 7 }) })));
  assert.deepEqual(s.tokens, tok({ output: 7, total: 7 }));
});

test('a missing usage or a non-object usage counts as zero', () => {
  const s = summarizePlan(stateOf(task('a'), task('b', { usage: 42 }), task('c', { usage: [1, 2, 3] })));
  assert.deepEqual(s.tokens, ZTOK);
});

test('negative, float, string and unsafe fields count as zero', () => {
  const s = summarizePlan(
    stateOf(
      task('a', {
        usage: { input: -5, cacheWrite: 1.5, cacheRead: '9', output: Number.MAX_SAFE_INTEGER + 2 },
      }),
      task('b', { usage: usage({ input: 4, output: Infinity, cacheRead: NaN }) }),
    ),
  );
  assert.deepEqual(s.tokens, tok({ input: 4, total: 4 }));
});

test('missing usage fields count as zero', () => {
  const s = summarizePlan(stateOf(task('a', { usage: { output: 8 } })));
  assert.deepEqual(s.tokens, tok({ output: 8, total: 8 }));
});

test('invalid tasks are skipped when summing tokens', () => {
  const state = stateOf(task('good', { usage: usage({ input: 3 }) }));
  state.tasks.badcol = { id: 'badcol', column: 'nope', usage: usage({ input: 1000 }) };
  state.tasks.noid = { column: 'done', usage: usage({ input: 2000 }) };
  state.tasks.nul = null;
  const s = summarizePlan(state);
  assert.deepEqual(s.tokens, tok({ input: 3, total: 3 }));
});

test('a repeated id contributes tokens only from its first entry', () => {
  const state = { tasks: {
    a: task('dup', { usage: usage({ input: 1 }) }),
    b: task('dup', { column: 'blocked', usage: usage({ input: 50 }) }),
  } };
  assert.deepEqual(summarizePlan(state).tokens, tok({ input: 1, total: 1 }));
});

test('the empty summary has zero tokens', () => {
  assert.deepEqual(summarizePlan(null).tokens, ZTOK);
  assert.deepEqual(summarizePlan({ tasks: {} }).tokens, ZTOK);
});

test('usage.total is ignored: total is recomputed from the four fields', () => {
  const s = summarizePlan(stateOf(task('a', { usage: usage({ input: 4, output: 6, total: 999 }) })));
  assert.deepEqual(s.tokens, tok({ input: 4, output: 6, total: 10 }));
  assert.equal(s.roots[0].tokens.total, 10);
});

test('extra keys in usage are not copied', () => {
  const s = summarizePlan(
    stateOf(task('a', { usage: { input: 1, model: 'SECRET-MODEL', extra: 9, total: 1 } })),
  );
  assert.deepEqual(Object.keys(s.tokens).sort(), ['cacheRead', 'cacheWrite', 'input', 'output', 'total']);
  assert.equal(JSON.stringify(s).includes('SECRET-MODEL'), false);
  assert.equal(JSON.stringify(s).includes('extra'), false);
});

test('root tokens hold only that root\'s own usage, not its children', () => {
  const state = stateOf(
    task('R', { usage: usage({ input: 1, output: 2 }) }),
    task('K1', { fromTask: 'R', usage: usage({ input: 10 }) }),
    task('K2', { fromTask: 'R', usage: usage({ output: 20 }) }),
    task('solo', { createdAt: '2026-12-01T00:00:00.000Z' }),
  );
  const s = summarizePlan(state);
  assert.deepEqual(s.tokens, tok({ input: 11, output: 22, total: 33 }));
  assert.deepEqual(s.roots.map((r) => r.tokens), [tok({ input: 1, output: 2, total: 3 }), ZTOK]);
});
