// End to end: run bin/kanban.mjs on a temp events log, append broker events,
// and check the live SSE stream and /api/board follow them.

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/kanban.mjs', import.meta.url));
const TIMEOUT = 15000;
const TOKEN = 'SECRET-TOKEN-7f3a9c';

const ts = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A port that was free a moment ago. The CLI rejects 0, so the test picks a real one.
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function getJson(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(TIMEOUT) });
  return { status: res.status, type: res.headers.get('content-type'), body: await res.json() };
}

// One SSE block ("event: x\ndata: y") -> { type, data }. Comments and retry lines are skipped.
function parseBlock(block) {
  let type = null;
  const data = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('event: ')) type = line.slice(7);
    else if (line.startsWith('data: ')) data.push(line.slice(6));
  }
  return type ? { type, data: JSON.parse(data.join('\n')) } : null;
}

describe('e2e: bin/kanban.mjs follows the event log', () => {
  let root;
  let eventsPath;
  let assignDir;
  let port;
  let child;
  let childExited;
  let childStderr = '';
  let stream = null; // { req, frames, raw }

  // Open the SSE stream and collect frames as they arrive.
  function openStream() {
    return new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port,
        path: '/api/stream',
        headers: { accept: 'text/event-stream' },
        agent: false,
      }, (res) => {
        const s = { req, frames: [], raw: '', buf: '' };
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
        stream = s;
        resolve(s);
      });
      req.on('error', reject);
      req.end();
    });
  }

  // Wait until a collected frame matches. Frames are never removed, so a match stays findable.
  async function waitFrame(pred, desc) {
    const deadline = Date.now() + TIMEOUT;
    while (Date.now() < deadline) {
      const hit = stream.frames.find(pred);
      if (hit) return hit;
      await sleep(25);
    }
    const seen = stream.frames.map((f) => (f.data?.event ? `${f.type}:${f.data.event.type}:${f.data.event.id}` : f.type));
    throw new Error(`timed out waiting for ${desc}; frames seen: ${seen.join(', ')}`);
  }

  const taskFrame = (id, type) => (f) => f.type === 'task' && f.data.event.id === id && f.data.event.type === type;

  const append = (obj) => appendFileSync(eventsPath, JSON.stringify(obj) + '\n');

  before(async () => {
    root = mkdtempSync(join(tmpdir(), 'kanban-e2e-'));
    eventsPath = join(root, 'events.jsonl');
    assignDir = join(root, 'assign');
    mkdirSync(assignDir);
    writeFileSync(eventsPath, '');
    // An open-task record with a secret token. It exists before start, so the server backfills it.
    writeFileSync(join(assignDir, 'agent-c.json'), JSON.stringify({
      id: 't-open',
      agent: 'agent-c',
      role: 'tester',
      repo: 'dind-kanban',
      goal: 'open goal',
      files: [],
      token: TOKEN,
    }));

    port = await freePort();
    child = spawn(process.execPath, [BIN], {
      env: {
        ...process.env,
        KANBAN_HOST: '127.0.0.1',
        KANBAN_PORT: String(port),
        KANBAN_EVENTS: eventsPath,
        KANBAN_ASSIGN_DIR: assignDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    childExited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    child.stderr.on('data', (d) => { childStderr += d; });

    await new Promise((resolve, reject) => {
      let stdout = '';
      const timer = setTimeout(() => reject(new Error(`server did not start\nstderr: ${childStderr}`)), TIMEOUT);
      child.stdout.on('data', (d) => {
        stdout += d;
        if (stdout.includes('kanban: http')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited early with ${code}\nstderr: ${childStderr}`));
      });
    });

    await openStream();
  });

  after(async () => {
    if (stream) stream.req.destroy();
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (childExited) await childExited;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test('stream opens with a board frame that already holds the backfilled open task', async () => {
    const board = await waitFrame((f) => f.type === 'board', 'board frame');
    assert.deepEqual(Object.keys(board.data.tasks), ['t-open']);
    assert.equal(board.data.tasks['t-open'].column, 'working');
    assert.deepEqual(board.data.agents, { 'agent-c': { taskId: 't-open' } });
  });

  test('assigned, started and finished events move a task across the stream', async () => {
    const goal = '<script>alert(1)</script>';
    append({ ts: ts(), type: 'assigned', task: { id: 't1', agent: 'agent-a', role: 'backend', repo: 'dind-kanban', goal, files: ['src/a.mjs'] } });
    const assigned = await waitFrame(taskFrame('t1', 'assigned'), 't1 assigned frame');
    assert.equal(assigned.data.task.column, 'assigned');
    assert.equal(assigned.data.task.goal, goal);
    assert.equal(assigned.data.agents['agent-a'].taskId, 't1');

    append({ ts: ts(), type: 'started', id: 't1', agent: 'agent-a' });
    const started = await waitFrame(taskFrame('t1', 'started'), 't1 started frame');
    assert.equal(started.data.task.column, 'working');

    append({ ts: ts(), type: 'finished', id: 't1', agent: 'agent-a', status: 'done', result: 'all green', open: null });
    const finished = await waitFrame(taskFrame('t1', 'finished'), 't1 finished frame');
    assert.equal(finished.data.task.column, 'done');
    assert.equal(finished.data.task.status, 'done');
    assert.equal(finished.data.task.result, 'all green');
    assert.equal(finished.data.agents['agent-a'].taskId, null);
  });

  test('assign_failed moves a task to cancelled and frees its agent', async () => {
    append({ ts: ts(), type: 'assigned', task: { id: 't2', agent: 'agent-b', role: 'frontend', repo: 'dind-kanban', goal: 'second', files: [] } });
    await waitFrame(taskFrame('t2', 'assigned'), 't2 assigned frame');

    append({ ts: ts(), type: 'assign_failed', id: 't2', agent: 'agent-b', error: 'no slot' });
    const failed = await waitFrame(taskFrame('t2', 'assign_failed'), 't2 assign_failed frame');
    assert.equal(failed.data.task.column, 'cancelled');
    assert.equal(failed.data.task.error, 'no slot');
    assert.equal(failed.data.agents['agent-b'].taskId, null);
  });

  test('a partial line and an invalid line are ignored until the line is complete', async () => {
    appendFileSync(eventsPath, 'this is not json\n');
    const line = JSON.stringify({ ts: ts(), type: 'assigned', task: { id: 't3', agent: 'agent-d', goal: 'partial', files: [] } });
    appendFileSync(eventsPath, line.slice(0, 30)); // no newline yet: still being written
    await sleep(1200); // more than two poll intervals

    assert.equal(stream.frames.some((f) => f.type === 'task' && f.data.event.id === 't3'), false);
    const mid = await getJson(port, '/api/board');
    assert.equal(mid.status, 200);
    assert.equal(Object.hasOwn(mid.body.tasks, 't3'), false);
    assert.equal(child.exitCode, null, 'server still running after an invalid line');

    appendFileSync(eventsPath, line.slice(30) + '\n');
    const t3 = await waitFrame(taskFrame('t3', 'assigned'), 't3 assigned frame');
    assert.equal(t3.data.task.column, 'assigned');
  });

  test('/api/board matches the stream and never holds the token', async () => {
    const { status, type, body } = await getJson(port, '/api/board');
    assert.equal(status, 200);
    assert.match(type, /^application\/json/);

    assert.equal(body.tasks.t1.column, 'done');
    assert.equal(body.tasks.t2.column, 'cancelled');
    assert.equal(body.tasks.t3.column, 'assigned');
    assert.equal(body.tasks['t-open'].column, 'working');

    assert.equal(body.agents['agent-a'].taskId, null);
    assert.equal(body.agents['agent-b'].taskId, null);
    assert.equal(body.agents['agent-c'].taskId, 't-open');
    assert.equal(body.agents['agent-d'].taskId, 't3');

    for (const task of Object.values(body.tasks)) {
      assert.equal(Object.hasOwn(task, 'token'), false);
    }
    assert.equal(JSON.stringify(body).includes(TOKEN), false, 'token absent from /api/board');
    assert.equal(stream.raw.includes(TOKEN), false, 'token absent from the SSE stream');
  });
});
