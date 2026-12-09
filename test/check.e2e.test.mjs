// End to end: a task's `check` travels from events.jsonl or an open-task record,
// through the reducer, into /api/board and the SSE board/task frames, and the
// secret or unwanted fields (token, context, unknown keys) never reach any body.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createKanban } from '../src/server.mjs';

const WEB = new URL('../web/', import.meta.url);
const TOKEN = 'SECRET-TOKEN-e2e-5b1d';
const CONTEXT = 'SECRET-CONTEXT-e2e-9c2a';
const EXTRA = 'UNKNOWN-FIELD-e2e-4f7e';

// The exact whitelist of keys a board task may hold (src/board.mjs taskFromBroker).
const TASK_KEYS = [
  'agent', 'column', 'check', 'createdAt', 'error', 'files', 'from', 'fromTask', 'goal',
  'history', 'id', 'open', 'repo', 'result', 'role', 'status', 'updatedAt', 'usage',
].sort();

const line = (obj) => `${JSON.stringify(obj)}\n`;
const ts = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One SSE block ("event: x\ndata: y") -> { type, data }. Comments and retry lines are skipped.
function parseBlock(block) {
  let type = null;
  const data = [];
  for (const row of block.split('\n')) {
    if (row.startsWith('event: ')) type = row.slice(7);
    else if (row.startsWith('data: ')) data.push(row.slice(6));
  }
  return type ? { type, data: JSON.parse(data.join('\n')) } : null;
}

async function setup(t, { events = [], records = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-check-e2e-'));
  const eventsPath = join(dir, 'events.jsonl');
  const assignDir = join(dir, 'assign');
  mkdirSync(assignDir);
  writeFileSync(eventsPath, events.map(line).join(''));
  for (const [name, record] of Object.entries(records)) {
    writeFileSync(join(assignDir, name), JSON.stringify(record));
  }

  const kb = createKanban({ eventsPath, assignDir, webDir: WEB, intervalMs: 10, heartbeatMs: 60000 });
  t.after(() => {
    kb.stop();
    kb.server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  kb.start();
  await new Promise((resolve) => kb.server.listen(0, '127.0.0.1', resolve));
  const port = kb.server.address().port;
  const append = (obj) => appendFileSync(eventsPath, line(obj));
  return { port, append };
}

// GET a path; returns the raw text so secrets can be searched for verbatim.
async function get(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) });
  const text = await res.text();
  return { status: res.status, type: res.headers.get('content-type'), text, body: JSON.parse(text) };
}

// Open /api/stream and collect parsed frames plus the raw text as it arrives.
function openStream(t, port) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/stream', agent: false }, (res) => {
      const s = { status: res.statusCode, frames: [], raw: '', buf: '' };
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        s.raw += chunk;
        s.buf += chunk;
        let at;
        while ((at = s.buf.indexOf('\n\n')) !== -1) {
          const block = s.buf.slice(0, at);
          s.buf = s.buf.slice(at + 2);
          const frame = parseBlock(block);
          if (frame) s.frames.push(frame);
        }
      });
      res.on('error', () => {});
      resolve(s);
    });
    req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
    req.end();
    t.after(() => req.destroy());
  });
}

async function waitFrame(s, pred, desc) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const hit = s.frames.find(pred);
    if (hit) return hit;
    if (Date.now() > deadline) {
      const seen = s.frames.map((f) => (f.data?.event ? `${f.type}:${f.data.event.type}:${f.data.event.id}` : f.type));
      throw new Error(`timed out waiting for ${desc}; frames seen: ${seen.join(', ')}`);
    }
    await sleep(10);
  }
}

const boardFrame = (s) => s.frames.find((f) => f.type === 'board').data;
const taskFrame = (id, type) => (f) => f.type === 'task' && f.data.event.id === id && f.data.event.type === type;
const taskFramesFor = (s, id) => s.frames.filter((f) => f.type === 'task' && f.data.event.id === id);

test('check from an events.jsonl assigned line reaches /api/board, the board frame and task frames', async (t) => {
  const { port, append } = await setup(t, {
    events: [{ ts: ts(), type: 'assigned', task: { id: 't1', agent: 'alpha', goal: 'g', check: 'npm test', files: [] } }],
  });
  const s = await openStream(t, port);
  await waitFrame(s, (f) => f.type === 'board', 'board frame');
  assert.equal(boardFrame(s).tasks.t1.check, 'npm test');

  append({ ts: ts(), type: 'assigned', task: { id: 't2', agent: 'beta', goal: 'g', check: 'node --test', files: [] } });
  const live = await waitFrame(s, taskFrame('t2', 'assigned'), 't2 assigned frame');
  assert.equal(live.data.task.check, 'node --test');

  const api = await get(port, '/api/board');
  assert.equal(api.body.tasks.t1.check, 'npm test');
  assert.equal(api.body.tasks.t2.check, 'node --test');
});

test('check from an open-task record reaches /api/board and the board frame', async (t) => {
  const { port } = await setup(t, {
    records: {
      'agent-c.json': {
        id: 't-open', agent: 'agent-c', role: 'tester', repo: 'dind-kanban', goal: 'open goal',
        files: [], check: 'open check', token: TOKEN, context: CONTEXT,
      },
    },
  });
  const s = await openStream(t, port);
  await waitFrame(s, (f) => f.type === 'board', 'board frame');
  assert.equal(boardFrame(s).tasks['t-open'].check, 'open check');
  assert.equal(boardFrame(s).tasks['t-open'].column, 'working');

  const api = await get(port, '/api/board');
  assert.equal(api.body.tasks['t-open'].check, 'open check');
});

test('check is kept through started, finished (done), finished (blocked), cancelled and assign_failed', async (t) => {
  const { port, append } = await setup(t);
  const s = await openStream(t, port);
  await waitFrame(s, (f) => f.type === 'board', 'board frame');

  const expected = {
    'k-done': 'check done',
    'k-blocked': 'check blocked',
    'k-cancel': 'check cancelled',
    'k-failed': 'check failed',
  };
  for (const [id, check] of Object.entries(expected)) {
    append({ ts: ts(), type: 'assigned', task: { id, agent: `ag-${id}`, goal: 'g', check, files: [] } });
  }
  append({ ts: ts(), type: 'started', id: 'k-done', agent: 'ag-k-done' });
  append({ ts: ts(), type: 'finished', id: 'k-done', agent: 'ag-k-done', status: 'done', result: 'ok', open: null });
  append({ ts: ts(), type: 'started', id: 'k-blocked', agent: 'ag-k-blocked' });
  append({ ts: ts(), type: 'finished', id: 'k-blocked', agent: 'ag-k-blocked', status: 'blocked', result: 'stuck', open: 'retry' });
  append({ ts: ts(), type: 'cancelled', id: 'k-cancel', agent: 'ag-k-cancel' });
  append({ ts: ts(), type: 'assign_failed', id: 'k-failed', agent: 'ag-k-failed', error: 'no slot' });

  await waitFrame(s, taskFrame('k-done', 'finished'), 'k-done finished');
  await waitFrame(s, taskFrame('k-blocked', 'finished'), 'k-blocked finished');
  await waitFrame(s, taskFrame('k-cancel', 'cancelled'), 'k-cancel cancelled');
  await waitFrame(s, taskFrame('k-failed', 'assign_failed'), 'k-failed assign_failed');

  for (const [id, check] of Object.entries(expected)) {
    const frames = taskFramesFor(s, id);
    assert.ok(frames.length >= 2, `${id} has an assigned and a later frame`);
    for (const f of frames) assert.equal(f.data.task.check, check, `${id} check in ${f.data.event.type} frame`);
  }
  const api = await get(port, '/api/board');
  for (const [id, check] of Object.entries(expected)) {
    assert.equal(api.body.tasks[id].check, check, `${id} check in /api/board`);
  }
  assert.equal(api.body.tasks['k-done'].column, 'done');
  assert.equal(api.body.tasks['k-blocked'].column, 'blocked');
  assert.equal(api.body.tasks['k-cancel'].column, 'cancelled');
  assert.equal(api.body.tasks['k-failed'].column, 'cancelled');
});

test('a duplicate assigned event does not overwrite the check', async (t) => {
  const { port, append } = await setup(t);
  const s = await openStream(t, port);
  await waitFrame(s, (f) => f.type === 'board', 'board frame');

  append({ ts: ts(), type: 'assigned', task: { id: 'd1', agent: 'dup', goal: 'g', check: 'first', files: [] } });
  await waitFrame(s, taskFrame('d1', 'assigned'), 'd1 assigned');
  append({ ts: ts(), type: 'started', id: 'd1', agent: 'dup' });
  await waitFrame(s, taskFrame('d1', 'started'), 'd1 started');
  append({ ts: ts(), type: 'assigned', task: { id: 'd1', agent: 'dup', goal: 'g', check: 'second', files: [] } });
  // A later sentinel proves the duplicate line was processed before the checks below.
  append({ ts: ts(), type: 'assigned', task: { id: 'd-sentinel', agent: 'sentinel', goal: 'g', check: 'x', files: [] } });
  await waitFrame(s, taskFrame('d-sentinel', 'assigned'), 'sentinel assigned');

  assert.equal(taskFramesFor(s, 'd1').filter((f) => f.data.event.type === 'assigned').length, 1);
  assert.ok(taskFramesFor(s, 'd1').every((f) => f.data.task.check === 'first'));
  const api = await get(port, '/api/board');
  assert.equal(api.body.tasks.d1.check, 'first');
  assert.equal(api.body.tasks.d1.column, 'working');
});

test('a non-string check (number, object, array, boolean, null, missing) becomes null everywhere', async (t) => {
  const bad = {
    'n-num': 42,
    'n-obj': { a: 1 },
    'n-arr': ['x'],
    'n-bool': true,
    'n-null': null,
  };
  const events = Object.entries(bad).map(([id, check]) => ({
    ts: ts(), type: 'assigned', task: { id, agent: `ag-${id}`, goal: 'g', check, files: [] },
  }));
  events.push({ ts: ts(), type: 'assigned', task: { id: 'n-missing', agent: 'ag-missing', goal: 'g', files: [] } });
  const { port, append } = await setup(t, { events });
  const s = await openStream(t, port);
  await waitFrame(s, (f) => f.type === 'board', 'board frame');

  for (const id of [...Object.keys(bad), 'n-missing']) {
    assert.equal(boardFrame(s).tasks[id].check, null, `${id} board frame`);
  }

  append({ ts: ts(), type: 'assigned', task: { id: 'n-live', agent: 'ag-live', goal: 'g', check: 7, files: [] } });
  const live = await waitFrame(s, taskFrame('n-live', 'assigned'), 'n-live assigned');
  assert.equal(live.data.task.check, null);

  const api = await get(port, '/api/board');
  for (const id of [...Object.keys(bad), 'n-missing', 'n-live']) {
    assert.equal(api.body.tasks[id].check, null, `${id} in /api/board`);
  }
});

test('long, multiline, unicode and <script> checks round-trip byte-for-byte', async (t) => {
  const values = {
    'r-long': 'abcdefghij'.repeat(1000),
    'r-multi': 'line one\nline two\r\n\tline three\n',
    'r-unicode': 'héllo 世界 🚀 é   end',
    'r-script': '<script>alert("x")</script><img src=x onerror=alert(1)>',
  };
  assert.equal(values['r-long'].length, 10000);

  const recordCheck = 'record: ' + values['r-unicode'];
  const { port, append } = await setup(t, {
    records: {
      'agent-r.json': { id: 'r-rec', agent: 'agent-r', goal: 'g', files: [], check: recordCheck },
    },
  });
  const s = await openStream(t, port);
  await waitFrame(s, (f) => f.type === 'board', 'board frame');
  assert.equal(boardFrame(s).tasks['r-rec'].check, recordCheck, 'open record check in board frame');

  for (const [id, check] of Object.entries(values)) {
    append({ ts: ts(), type: 'assigned', task: { id, agent: `ag-${id}`, goal: 'g', check, files: [] } });
  }
  for (const id of Object.keys(values)) {
    await waitFrame(s, taskFrame(id, 'assigned'), `${id} assigned`);
  }

  const api = await get(port, '/api/board');
  for (const [id, check] of Object.entries(values)) {
    const frame = s.frames.find(taskFrame(id, 'assigned')).data.task.check;
    assert.equal(frame, check, `${id} in task frame`);
    assert.ok(Buffer.from(frame, 'utf8').equals(Buffer.from(check, 'utf8')), `${id} bytes in task frame`);
    assert.equal(api.body.tasks[id].check, check, `${id} in /api/board`);
  }
  assert.equal(api.body.tasks['r-rec'].check, recordCheck, 'open record check in /api/board');
  assert.ok(Buffer.from(api.body.tasks['r-rec'].check).equals(Buffer.from(recordCheck)));
});

test('token, context and unknown fields never appear in /api/board or any SSE frame', async (t) => {
  const secretTask = (id, extra = {}) => ({
    id, agent: `ag-${id}`, role: 'backend', repo: 'dind-kanban', goal: 'g', check: `check ${id}`,
    files: ['src/a.mjs'], from: null, fromTask: null, token: TOKEN, context: CONTEXT, extra: EXTRA, ...extra,
  });
  const { port, append } = await setup(t, {
    events: [{ ts: ts(), type: 'assigned', task: secretTask('s-events') }],
    records: {
      'agent-s.json': secretTask('s-record'),
    },
  });
  const s = await openStream(t, port);
  await waitFrame(s, (f) => f.type === 'board', 'board frame');

  append({ ts: ts(), type: 'assigned', task: secretTask('s-live') });
  append({ ts: ts(), type: 'started', id: 's-live', agent: 'ag-s-live', token: TOKEN, context: CONTEXT });
  append({ ts: ts(), type: 'finished', id: 's-live', agent: 'ag-s-live', status: 'done', result: 'ok', open: null, token: TOKEN, extra: EXTRA });
  await waitFrame(s, taskFrame('s-live', 'finished'), 's-live finished');

  const api = await get(port, '/api/board');
  assert.equal(api.status, 200);
  for (const [id, task] of Object.entries(api.body.tasks)) {
    assert.deepEqual(Object.keys(task).sort(), TASK_KEYS, `${id} keys are the whitelist`);
    assert.equal(task.check, `check ${id}`);
  }
  for (const secret of [TOKEN, CONTEXT, EXTRA]) {
    assert.equal(api.text.includes(secret), false, `${secret} absent from /api/board`);
    assert.equal(s.raw.includes(secret), false, `${secret} absent from the SSE stream`);
  }
  for (const f of s.frames) {
    if (f.type === 'task') assert.deepEqual(Object.keys(f.data.task).sort(), TASK_KEYS);
  }
});
