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
      const ended = new Promise((done) => res.on('end', () => done(true)));
      resolve({ status: res.statusCode, text: () => text, close: () => req.destroy(), ended });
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

// Headers of a response, without waiting for the body (works for open SSE streams).
function headersOf(port, method, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path }, (res) => {
      resolve({ status: res.statusCode, headers: res.headers });
      res.destroy();
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    req.end();
  });
}

// A web/ directory of our own, so the static rules can be probed without touching web/.
function tempWeb(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-web-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) {
    if (name.endsWith('/')) {
      mkdirSync(join(dir, name));
    } else {
      mkdirSync(join(dir, name, '..'), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
  }
  return dir;
}

test('every traversal spelling is 404 and never serves a file outside web/', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);
  const attacks = [
    '/..', '/../package.json', '/../../package.json', '/./../package.json',
    '/x/../../package.json', '/%2e%2e/package.json', '/%2E%2E/package.json',
    '/%2e%2e%2fpackage.json', '/..%2fpackage.json', '/..%5cpackage.json',
    '/%2e%2e%5cpackage.json', '/%252e%252e/package.json', '/%2f', '//',
    '//etc/passwd', '/%2fetc%2fpasswd', '/%00', '/index.html%00', '/%00/../package.json',
    '/web/../package.json',
  ];
  for (const p of attacks) {
    const r = await raw(port, 'GET', p);
    assert.equal(r.status, 404, `${p} -> ${r.status}`);
    assert.ok(!r.body.includes('"dind-kanban"'), p);
  }
});

test('methods other than GET/HEAD get 405 on every route, including unknown ones', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    for (const path of ['/', '/index.html', '/api/board', '/api/stream', '/nope']) {
      const r = await headersOf(port, method, path);
      assert.equal(r.status, 405, `${method} ${path}`);
      assert.equal(r.headers.allow, 'GET, HEAD', `${method} ${path}`);
    }
  }
});

test('HEAD returns headers only for board, stream, static files; 404 for missing', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);

  const board = await raw(port, 'HEAD', '/api/board');
  assert.equal(board.status, 200);
  assert.equal(board.body, '');
  assert.ok(Number(board.headers['content-length']) > 0);

  const stream = await raw(port, 'HEAD', '/api/stream');
  assert.equal(stream.status, 200);
  assert.equal(stream.headers['content-type'], 'text/event-stream');
  assert.equal(stream.body, '');

  const css = await headersOf(port, 'HEAD', '/style.css');
  assert.equal(css.status, 200);
  assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
  const cssFull = await raw(port, 'GET', '/style.css');
  assert.equal(Number(css.headers['content-length']), Buffer.byteLength(cssFull.body));

  const missing = await raw(port, 'HEAD', '/nope.css');
  assert.equal(missing.status, 404);
});

test('query strings and fragments do not change routing', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);

  const board = await raw(port, 'GET', '/api/board?x=1&y=/../');
  assert.equal(board.status, 200);
  assert.equal(board.headers['content-type'], 'application/json; charset=utf-8');
  assert.ok(JSON.parse(board.body).tasks);

  const root = await raw(port, 'GET', '/?v=2');
  assert.equal(root.status, 200);
  assert.equal(root.headers['content-type'], 'text/html; charset=utf-8');

  const frag = await raw(port, 'GET', '/index.html?#top');
  assert.equal(frag.status, 200);

  const missing = await raw(port, 'GET', '/nope?../../package.json');
  assert.equal(missing.status, 404);

  const encodedQuery = await raw(port, 'GET', '/%2e%2e/package.json?x=1');
  assert.equal(encodedQuery.status, 404);
});

test('directories, unknown extensions and extension case', async (t) => {
  const paths = fixture(t);
  const web = tempWeb(t, {
    'index.html': '<!doctype html>',
    'UPPER.HTML': '<p>upper</p>',
    'data.bin': 'xx',
    'sub/': null,
    'sub/inner.css': 'a{}',
    'doc.txt': 'plain',
  });
  const { port } = await start(t, paths, { webDir: web });

  const dir = await raw(port, 'GET', '/sub');
  assert.equal(dir.status, 404);
  const dirSlash = await raw(port, 'GET', '/sub/');
  assert.equal(dirSlash.status, 404);
  const inner = await raw(port, 'GET', '/sub/inner.css');
  assert.equal(inner.status, 200);
  assert.equal(inner.headers['content-type'], 'text/css; charset=utf-8');

  const upper = await raw(port, 'GET', '/UPPER.HTML');
  assert.equal(upper.status, 200);
  assert.equal(upper.headers['content-type'], 'text/html; charset=utf-8');

  const bin = await raw(port, 'GET', '/data.bin');
  assert.equal(bin.headers['content-type'], 'application/octet-stream');

  // .txt is not in the TYPES map, so it falls back to octet-stream.
  const txt = await raw(port, 'GET', '/doc.txt');
  assert.equal(txt.status, 200);
  assert.equal(txt.headers['content-type'], 'application/octet-stream');
});

test('content-type per extension for svg, ico, json and mjs', async (t) => {
  const paths = fixture(t);
  const web = tempWeb(t, {
    'index.html': '<!doctype html>',
    'a.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'b.ico': 'ico',
    'c.json': '{}',
    'd.mjs': 'export {};',
  });
  const { port } = await start(t, paths, { webDir: web });
  const expect = {
    '/a.svg': 'image/svg+xml; charset=utf-8',
    '/b.ico': 'image/x-icon',
    '/c.json': 'application/json; charset=utf-8',
    '/d.mjs': 'text/javascript; charset=utf-8',
  };
  for (const [p, type] of Object.entries(expect)) {
    const r = await raw(port, 'GET', p);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers['content-type'], type, p);
  }
});

test('the real web/ serves favicon.svg as image/svg+xml', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);
  const r = await raw(port, 'GET', '/favicon.svg');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'image/svg+xml; charset=utf-8');
});

test('a file whose name starts with ".." is served from web/', async (t) => {
  const paths = fixture(t);
  const web = tempWeb(t, { 'index.html': '<!doctype html>', '..x.css': 'a{}' });
  const { port } = await start(t, paths, { webDir: web });
  const r = await raw(port, 'GET', '/..x.css');
  assert.equal(r.status, 200);
});

test('a trailing slash after a file name is 404', async (t) => {
  const paths = fixture(t);
  const web = tempWeb(t, { 'index.html': '<!doctype html>' });
  const { port } = await start(t, paths, { webDir: web });
  const r = await raw(port, 'GET', '/index.html/');
  assert.equal(r.status, 404);
});

test('a NUL or invalid percent-escape never reaches the filesystem', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);
  const nul = await raw(port, 'GET', '/render.mjs%00');
  assert.equal(nul.status, 404);
  const bad = await raw(port, 'GET', '/%');
  assert.equal(bad.status, 400);
  assert.equal(bad.headers['content-security-policy'], "default-src 'self'");
});

test('CSP and nosniff are on every response, including errors and SSE', async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);
  const cases = [
    ['GET', '/api/board'], ['HEAD', '/api/board'], ['GET', '/api/stream'], ['HEAD', '/api/stream'],
    ['GET', '/'], ['GET', '/style.css'], ['GET', '/nope'], ['GET', '/%2e%2e/package.json'],
    ['GET', '/%'], ['POST', '/api/board'], ['PUT', '/'], ['DELETE', '/api/stream'], ['OPTIONS', '/nope'],
  ];
  for (const [method, path] of cases) {
    const r = await headersOf(port, method, path);
    const where = `${method} ${path}`;
    assert.equal(r.headers['content-security-policy'], "default-src 'self'", where);
    assert.equal(r.headers['x-content-type-options'], 'nosniff', where);
  }
});

test('/api/board never contains a token, even nested or on later events', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  writeFileSync(join(paths.assignDir, 'zeta.json'), JSON.stringify({
    id: 't9', agent: 'zeta', goal: 'g', token: 'SECRET-ON-DISK', nested: { token: 'SECRET-NESTED' },
  }));
  const { port } = await start(t, paths);
  appendFileSync(paths.eventsPath, line({
    ts: '2026-01-01T00:00:04Z', type: 'assigned', token: 'SECRET-TOP',
    task: { id: 't10', agent: 'eta', goal: 'g', token: 'SECRET-LATE', context: { token: 'SECRET-CTX' } },
  }));
  await waitFor(async () => (await getJson(port, '/api/board')).tasks.t10);
  const r = await raw(port, 'GET', '/api/board');
  for (const secret of ['SECRET-ON-DISK', 'SECRET-NESTED', 'SECRET-TOP', 'SECRET-LATE', 'SECRET-CTX']) {
    assert.ok(!r.body.includes(secret), secret);
  }
  assert.ok(!r.body.includes('"token"'));
});

test('token never leaks into /api/stream frames either', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  const { port } = await start(t, paths);
  const s = await openStream(port);
  t.after(() => s.close());
  await waitFor(() => s.text().includes('event: board'));
  appendFileSync(paths.eventsPath, line({
    ts: '2026-01-01T00:00:05Z', type: 'assigned', task: { id: 't11', agent: 'theta', goal: 'g', token: 'SECRET-SSE' },
  }));
  await waitFor(() => frames(s.text(), 'task').length === 1);
  assert.ok(!s.text().includes('SECRET-SSE'));
  assert.ok(!s.text().includes('"token"'));
});

test('an SSE stream opens with the current board, then one task event per change', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:00Z', type: 'assigned', task: { id: 'a1', agent: 'iota', goal: 'g' } }));
  const { port } = await start(t, paths);
  const s = await openStream(port);
  t.after(() => s.close());
  await waitFor(() => s.text().includes('event: board'));
  const [board] = frames(s.text(), 'board');
  assert.equal(board.tasks.a1.column, 'assigned');

  appendFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:01Z', type: 'started', id: 'a1', agent: 'iota' }));
  await waitFor(() => frames(s.text(), 'task').length === 1);
  const [ev] = frames(s.text(), 'task');
  assert.equal(ev.event.type, 'started');
  assert.equal(ev.task.column, 'working');
});

test('many clients each receive every change exactly once', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  const { port } = await start(t, paths);
  const streams = [];
  for (let i = 0; i < 25; i++) streams.push(await openStream(port));
  t.after(() => streams.forEach((s) => s.close()));
  await waitFor(() => streams.every((s) => s.text().includes('event: board')));

  appendFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:06Z', type: 'assigned', task: { id: 'm1', agent: 'kappa', goal: 'g' } }));
  appendFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:07Z', type: 'started', id: 'm1', agent: 'kappa' }));
  await waitFor(() => streams.every((s) => frames(s.text(), 'task').length === 2));
  for (const s of streams) {
    assert.deepEqual(frames(s.text(), 'task').map((e) => e.event.type), ['assigned', 'started']);
  }
});

test('a client that disconnects mid-stream does not break later broadcasts or log errors', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  const errors = t.mock.method(console, 'error', () => {});
  const { port } = await start(t, paths);

  const gone = await openStream(port);
  const stays = await openStream(port);
  t.after(() => stays.close());
  await waitFor(() => stays.text().includes('event: board'));
  gone.close();
  await new Promise((r) => setTimeout(r, 30));

  let lines = '';
  for (let i = 0; i < 40; i++) {
    lines += line({ ts: '2026-01-01T00:01:00Z', type: 'assigned', task: { id: `d${i}`, agent: `ag${i}`, goal: 'g' } });
  }
  appendFileSync(paths.eventsPath, lines);
  await waitFor(() => frames(stays.text(), 'task').length === 40);
  assert.equal(errors.mock.callCount(), 0, 'no logged errors after a disconnect');
  assert.equal((await raw(port, 'GET', '/api/board')).status, 200);
});

test('heartbeat from createKanban arrives on an idle stream, and stops after stop()', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  const { kb, port } = await start(t, paths, { heartbeatMs: 20 });
  const s = await openStream(port);
  t.after(() => s.close());
  await waitFor(() => s.text().split(': ping\n\n').length - 1 >= 2);

  kb.stop();
  const before = s.text().length;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.text().length, before, 'no pings after stop');
});

test('stop() ends every open stream so the reader sees end-of-body', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  const { kb, port } = await start(t, paths);
  const streams = [];
  for (let i = 0; i < 5; i++) streams.push(await openStream(port));
  await waitFor(() => streams.every((s) => s.text().includes('event: board')));

  kb.stop();
  const timeout = new Promise((r) => setTimeout(() => r(false), 1000));
  const ended = await Promise.all(streams.map((s) => Promise.race([s.ended, timeout])));
  assert.deepEqual(ended, [true, true, true, true, true]);
  kb.server.closeAllConnections();
});

test('a stopped server stops reading the log: later appends are not served', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  const { kb, port } = await start(t, paths);
  kb.stop();
  appendFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:02:00Z', type: 'assigned', task: { id: 'z1', agent: 'lam', goal: 'g' } }));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(kb.board().tasks.z1, undefined);
  kb.server.closeAllConnections();
});

test('start() twice does not double-apply the log', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:00Z', type: 'assigned', task: { id: 'y1', agent: 'mu', goal: 'g' } }));
  const { kb } = await start(t, paths);
  kb.start();
  kb.start();
  assert.equal(Object.keys(kb.board().tasks).length, 1);
  assert.equal(kb.board().tasks.y1.history.length, 1);
});

// Transcript fixture: one task line plus one assistant message with the given id and usage.
const assistant = (id, input, output) => line({
  type: 'assistant',
  message: { id, usage: { input_tokens: input, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: output } },
});

test('usage poll applies transcript totals to the task and streams the change', async (t) => {
  const paths = fixture(t);
  const usageDir = join(paths.assignDir, '..', 'usage');
  mkdirSync(join(usageDir, 'agent-a', 'proj'), { recursive: true });
  writeFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:00Z', type: 'assigned', task: { id: 'abc123', agent: 'agent-a', goal: 'x' } }));
  const transcript = join(usageDir, 'agent-a', 'proj', 's.jsonl');
  writeFileSync(transcript, [
    line({ type: 'user', message: { content: 'Task abc123 from lead. x' } }),
    line({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 } } }),
  ].join(''));
  const { kb, port } = await start(t, paths, { usageDir, usageMs: 20 });

  const s = await openStream(port);
  t.after(() => s.close());
  await waitFor(() => s.text().includes('event: board'));

  await waitFor(async () => (await getJson(port, '/api/board')).tasks.abc123?.usage?.total === 10);
  const board = await getJson(port, '/api/board');
  assert.deepEqual(board.tasks.abc123.usage, { input: 1, cacheWrite: 2, cacheRead: 3, output: 4, total: 10 });
  assert.equal(board.tasks.abc123.column, 'assigned');

  const usageFrames = () => frames(s.text(), 'task').filter((f) => f.event.type === 'usage');
  await waitFor(() => usageFrames().length === 1);
  assert.equal(usageFrames()[0].event.id, 'abc123');
  assert.equal(usageFrames()[0].task.usage.total, 10);

  appendFileSync(transcript, assistant('m2', 5, 6));
  await waitFor(async () => (await getJson(port, '/api/board')).tasks.abc123.usage.total === 26);
  await waitFor(() => usageFrames().length === 2);
  assert.equal(usageFrames()[1].task.usage.total, 26);

  kb.stop();
});

test('without usageDir the board never gets usage and nothing is read', async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:00Z', type: 'assigned', task: { id: 'abc123', agent: 'agent-a', goal: 'x' } }));
  const { port } = await start(t, paths, { usageMs: 20 });

  await new Promise((r) => setTimeout(r, 80));
  const board = await getJson(port, '/api/board');
  assert.equal(board.tasks.abc123.usage, null);
});

test('stop() ends usage polling: later transcript changes are not applied', async (t) => {
  const paths = fixture(t);
  const usageDir = join(paths.assignDir, '..', 'usage');
  mkdirSync(join(usageDir, 'agent-a', 'proj'), { recursive: true });
  writeFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:00Z', type: 'assigned', task: { id: 'abc123', agent: 'agent-a', goal: 'x' } }));
  const transcript = join(usageDir, 'agent-a', 'proj', 's.jsonl');
  writeFileSync(transcript, [
    line({ type: 'user', message: { content: 'Task abc123 from lead. x' } }),
    assistant('m1', 1, 1),
  ].join(''));
  const { kb, port } = await start(t, paths, { usageDir, usageMs: 20 });
  await waitFor(async () => (await getJson(port, '/api/board')).tasks.abc123?.usage?.total === 7);

  kb.stop();
  appendFileSync(transcript, assistant('m2', 50, 50));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(kb.board().tasks.abc123.usage.total, 7);
});

test('usage poll picks up a line appended after an earlier poll (cache invalidates on change)', async (t) => {
  const paths = fixture(t);
  const usageDir = join(paths.assignDir, '..', 'usage');
  mkdirSync(join(usageDir, 'agent-a', 'proj'), { recursive: true });
  writeFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:00Z', type: 'assigned', task: { id: 'abc123', agent: 'agent-a', goal: 'x' } }));
  const transcript = join(usageDir, 'agent-a', 'proj', 's.jsonl');
  writeFileSync(transcript, [
    line({ type: 'user', message: { content: 'Task abc123 from lead. x' } }),
    assistant('m1', 1, 1),
  ].join(''));
  const { kb, port } = await start(t, paths, { usageDir, usageMs: 20 });

  // First poll has run and the cache holds this file's result.
  await waitFor(async () => (await getJson(port, '/api/board')).tasks.abc123?.usage?.total === 7);

  appendFileSync(transcript, assistant('m2', 10, 10));
  await waitFor(async () => (await getJson(port, '/api/board')).tasks.abc123.usage.total === 32);
  assert.deepEqual((await getJson(port, '/api/board')).tasks.abc123.usage, { input: 11, cacheWrite: 4, cacheRead: 6, output: 11, total: 32 });

  kb.stop();
});
