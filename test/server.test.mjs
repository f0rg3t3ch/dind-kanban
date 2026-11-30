import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createKanban } from '../src/server.mjs';

const WEB = new URL('../web/', import.meta.url);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-server-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventsPath = join(dir, 'events.jsonl');
  const assignDir = join(dir, 'assign');
  mkdirSync(assignDir);
  return { eventsPath, assignDir };
}

async function start(t, paths, opts = {}) {
  const kb = createKanban({
    ...paths,
    webDir: WEB,
    intervalMs: 10,
    heartbeatMs: 60000,
    ...opts,
  });
  t.after(() => {
    kb.stop();
    kb.server.closeAllConnections();
  });
  kb.start();
  await new Promise((resolve) => kb.server.listen(0, '127.0.0.1', resolve));
  return { kb, port: kb.server.address().port };
}

// Raw request: keeps the path exactly as sent (no URL normalisation).
function raw(port, method, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function getJson(port, path) {
  const r = await raw(port, 'GET', path);
  return JSON.parse(r.body);
}

// Open /api/stream and collect the text received so far.
function openStream(port) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/stream' }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      resolve({ status: res.statusCode, text: () => text, close: () => req.destroy() });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    req.end();
  });
}

function frames(text, type) {
  const out = [];
  const re = new RegExp(`event: ${type}\\ndata: (.*)\\n\\n`, 'g');
  for (const m of text.matchAll(re)) out.push(JSON.parse(m[1]));
  return out;
}

async function waitFor(fn, ms = 2000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const line = (obj) => `${JSON.stringify(obj)}\n`;

test('board reflects existing lines and strips the token', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, [
    line({ ts: '2026-01-01T00:00:00Z', type: 'assigned', task: { id: 't1', agent: 'alpha', role: 'backend', repo: 'r', goal: 'g', files: ['a.mjs'], token: 'NOPE' } }),
    line({ ts: '2026-01-01T00:00:01Z', type: 'started', id: 't1', agent: 'alpha' }),
  ].join(''));
  const { port } = await start(t, paths);

  const r = await raw(port, 'GET', '/api/board');
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
  const board = JSON.parse(r.body);
  assert.equal(board.tasks.t1.column, 'working');
  assert.equal(board.agents.alpha.taskId, 't1');
  assert.equal(board.tasks.t1.token, undefined);
  assert.ok(!r.body.includes('NOPE'));
});

test('appended line is pushed to /api/stream as a task event', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  const { port } = await start(t, paths);

  const s = await openStream(port);
  t.after(() => s.close());
  assert.equal(s.status, 200);
  await waitFor(() => s.text().includes('event: board'));
  assert.deepEqual(frames(s.text(), 'board')[0].tasks, {});

  appendFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:02Z', type: 'assigned', task: { id: 't2', agent: 'beta', goal: 'x' } }));
  await waitFor(() => frames(s.text(), 'task').length === 1);
  const [ev] = frames(s.text(), 'task');
  assert.equal(ev.event.type, 'assigned');
  assert.equal(ev.event.id, 't2');
  assert.equal(ev.task.id, 't2');
  assert.equal(ev.task.column, 'assigned');
  assert.equal(ev.agents.beta.taskId, 't2');
});

test('open-task record is backfilled as working; token never reaches the board', async (t) => {
  const paths = fixture(t);
  writeFileSync(join(paths.assignDir, 'gamma.json'), JSON.stringify({
    id: 't3', agent: 'gamma', role: 'frontend', repo: 'r', goal: 'g', files: [], token: 'SECRET-TOKEN',
  }));
  mkdirSync(join(paths.assignDir, 'idle'));
  const { port } = await start(t, paths);

  const r = await raw(port, 'GET', '/api/board');
  const board = JSON.parse(r.body);
  assert.equal(board.tasks.t3.column, 'working');
  assert.equal(board.tasks.t3.agent, 'gamma');
  assert.equal(board.agents.gamma.taskId, 't3');
  assert.deepEqual(board.agents.idle, { taskId: null });
  assert.ok(!r.body.includes('SECRET-TOKEN'));
  assert.ok(!r.body.includes('"token"'));
});

test('a task already in the events log is not re-added from its open record', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, [
    line({ ts: '2026-01-01T00:00:00Z', type: 'assigned', task: { id: 't7', agent: 'delta' } }),
    line({ ts: '2026-01-01T00:00:01Z', type: 'finished', id: 't7', agent: 'delta', status: 'done', result: 'ok', open: null }),
  ].join(''));
  writeFileSync(join(paths.assignDir, 'delta.json'), JSON.stringify({ id: 't7', agent: 'delta' }));
  const { port } = await start(t, paths);

  const board = await getJson(port, '/api/board');
  assert.equal(board.tasks.t7.column, 'done');
  assert.equal(board.agents.delta.taskId, null);
});

test('a bad JSON line does not stop later events', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '{broken\n');
  const { port } = await start(t, paths);

  appendFileSync(paths.eventsPath, 'not json at all\n');
  appendFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:03Z', type: 'assigned', task: { id: 't5', agent: 'epsilon' } }));
  await waitFor(async () => (await getJson(port, '/api/board')).tasks.t5);
  const board = await getJson(port, '/api/board');
  assert.equal(board.tasks.t5.column, 'assigned');
});

test('raw traversal path is 404 and never serves files outside web/', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);

  const up = await raw(port, 'GET', '/../../etc/passwd');
  assert.equal(up.status, 404);

  const enc = await raw(port, 'GET', '/%2e%2e/package.json');
  assert.equal(enc.status, 404);
  assert.ok(!enc.body.includes('"dind-kanban"'));

  const enc2 = await raw(port, 'GET', '/%2e%2e%2fpackage.json');
  assert.equal(enc2.status, 404);

  const bad = await raw(port, 'GET', '/%E0%A4%A');
  assert.equal(bad.status, 400);
});

test('/ serves index.html and .mjs is text/javascript', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);

  const root = await raw(port, 'GET', '/');
  assert.equal(root.status, 200);
  assert.equal(root.headers['content-type'], 'text/html; charset=utf-8');

  const mod = await raw(port, 'GET', '/render.mjs');
  assert.equal(mod.status, 200);
  assert.equal(mod.headers['content-type'], 'text/javascript; charset=utf-8');

  const dir = await raw(port, 'GET', '/');
  assert.equal(dir.status, 200);
  const missing = await raw(port, 'GET', '/no-such-file.css');
  assert.equal(missing.status, 404);
});

test('non-GET/HEAD methods get 405', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);

  const post = await raw(port, 'POST', '/api/board');
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');

  const postRoot = await raw(port, 'POST', '/');
  assert.equal(postRoot.status, 405);

  const head = await raw(port, 'HEAD', '/api/board');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
});

test('every response carries nosniff and the CSP header', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);

  for (const [method, path] of [['GET', '/api/board'], ['GET', '/'], ['GET', '/nope'], ['POST', '/']]) {
    const r = await raw(port, method, path);
    assert.equal(r.headers['x-content-type-options'], 'nosniff', `${method} ${path}`);
    assert.equal(r.headers['content-security-policy'], "default-src 'self'", `${method} ${path}`);
  }
});

test('stop() closes open SSE streams', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  const { kb, port } = await start(t, paths);
  const s = await openStream(port);
  await waitFor(() => s.text().includes('event: board'));
  kb.stop();
  kb.server.closeAllConnections();
  await new Promise((resolve) => kb.server.close(resolve));
});
