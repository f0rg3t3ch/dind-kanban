// Fuzz-style checks for the HTTP server: random raw request paths must never
// escape web/, and the SSE hub must stay correct under many clients and bursts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createKanban } from '../src/server.mjs';

const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url));

// Files that really live inside web/ (non-recursive: web/ has no subdirectories).
const WEB_FILES = new Map(
  readdirSync(WEB_DIR, { withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => [d.name, readFileSync(join(WEB_DIR, d.name))]),
);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-fuzz-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const eventsPath = join(dir, 'events.jsonl');
  const assignDir = join(dir, 'assign');
  mkdirSync(assignDir);
  return { eventsPath, assignDir };
}

async function start(t, paths, opts = {}) {
  const kb = createKanban({
    ...paths,
    webDir: WEB_DIR,
    intervalMs: 5,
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

// Send one raw request line over a bare socket, so the client never normalises
// the target. Resolves with the status and body once the server closes.
function rawRequest(port, method, target, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const chunks = [];
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`no response to ${method} ${target} within ${timeoutMs}ms`));
    }, timeoutMs);
    sock.on('data', (c) => chunks.push(c));
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.on('close', () => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      const cut = buf.indexOf('\r\n\r\n');
      const head = buf.subarray(0, cut === -1 ? buf.length : cut).toString('latin1');
      const body = cut === -1 ? Buffer.alloc(0) : buf.subarray(cut + 4);
      const status = Number(head.split(' ')[1]);
      resolve({ status, head, body });
    });
    sock.write(`${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
  });
}

// Seeded Park-Miller PRNG: the same paths on every run.
function prng(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

const SEGMENTS = [
  '..', '.', '%2e', '%2E%2e', '%2e%2E', '%2e%2e', '%2f', '%2F', '%5c', '%5C', '\\', '',
  '%252e', '%252e%252e', '%25', '%00', 'index.html%00', '%C3%A9', '%E2%80%AE', '%F0%9F%98%80',
  '%E0%A4%A', '%FF', 'a'.repeat(300), 'x'.repeat(2000), '..%2f', '..%5c', '%2e%2e%5c',
  'index.html', 'style.css', 'app.js', 'render.mjs', 'network.mjs', 'favicon.svg',
  'INDEX.HTML', 'index.html%2F', 'package.json', 'src', 'bin', 'test', 'events.jsonl',
  'api', 'board', 'stream', 'api%2Fboard', 'web', '%3F', '%23', '%20',
];

function randomPaths(count) {
  const rnd = prng(12345);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const out = [];
  for (let i = 0; i < count; i++) {
    const n = 1 + Math.floor(rnd() * 5);
    const segs = [];
    for (let j = 0; j < n; j++) segs.push(pick(SEGMENTS));
    out.push('/' + segs.join('/'));
  }
  return out;
}

// Oracle: what the server may answer for a raw target. A 200 is allowed only for
// a real file directly inside web/ (or '/', which means index.html).
function expectation(target) {
  let decoded;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    return { ok200: false, codes: [400] };
  }
  if (decoded === '/') return { ok200: true, file: 'index.html' };
  if (decoded.endsWith('/')) return { ok200: false, codes: [404] };
  const file = path.resolve(WEB_DIR, '.' + decoded);
  const inside = path.dirname(file) === path.resolve(WEB_DIR);
  const name = path.basename(file);
  if (inside && WEB_FILES.has(name)) return { ok200: true, file: name };
  return { ok200: false, codes: [404] };
}

const FORBIDDEN_MARKERS = ['"dind-kanban"', "from 'node:http'", '"engines"', 'createKanban'];

test('random raw paths: 200 only for real files in web/, never 500, never outside content', { timeout: 4000 }, async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);
  const targets = randomPaths(500);
  const stats = { 200: 0, 400: 0, 404: 0, other: 0, escapeAttempts: 0 };
  const failures = [];

  for (let i = 0; i < targets.length; i += 25) {
    await Promise.all(targets.slice(i, i + 25).map(async (target) => {
      const r = await rawRequest(port, 'GET', target);
      const exp = expectation(target);
      const body = r.body.toString('utf8');

      if (r.status === 200) stats[200]++;
      else if (r.status === 400) stats[400]++;
      else if (r.status === 404) stats[404]++;
      else stats.other++;

      for (const marker of FORBIDDEN_MARKERS) {
        if (body.includes(marker)) failures.push(`${target}: body contains ${marker}`);
      }
      if (r.status === 500) failures.push(`${target}: 500`);

      if (exp.ok200) {
        if (r.status !== 200) failures.push(`${target}: expected 200 for ${exp.file}, got ${r.status}`);
        else if (!r.body.equals(WEB_FILES.get(exp.file))) failures.push(`${target}: body differs from web/${exp.file}`);
      } else if (r.status === 200) {
        failures.push(`${target}: 200 but no real web/ file is named`);
      } else if (!exp.codes.includes(r.status) && ![400, 404].includes(r.status)) {
        failures.push(`${target}: status ${r.status}`);
      }
    }));
  }

  // Every path that decodes to something outside web/ must be refused.
  for (const target of targets) {
    try {
      const file = path.resolve(WEB_DIR, '.' + decodeURIComponent(target));
      if (!file.startsWith(WEB_DIR)) stats.escapeAttempts++;
    } catch { /* undecodable: already expected to be 400 */ }
  }

  assert.deepEqual(failures, [], failures.slice(0, 10).join('\n'));
  assert.ok(stats[200] > 0, 'fuzz never reached a real file: oracle not exercised');
  assert.ok(stats.escapeAttempts > 0, 'no escape attempts generated: generator too weak');
  assert.equal(stats.other, 0);
  console.log(`fuzz paths=${targets.length} ${JSON.stringify(stats)}`);
});

// Hand-picked spellings that must reach the same answer as the random ones.
test('known traversal spellings never return a file outside web/', { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  const { port } = await start(t, paths);
  const bad = [
    '/../package.json', '/..%2fpackage.json', '/%2e%2e%2fsrc/render.mjs', '/%2E%2E%5Cpackage.json',
    '/%252e%252e/package.json', '/%00/../package.json', '/%2e%2e/%2e%2e/package.json',
  ];
  for (const target of bad) {
    const r = await rawRequest(port, 'GET', target);
    assert.notEqual(r.status, 200, target);
    assert.notEqual(r.status, 500, target);
    assert.ok(!r.body.toString().includes('"dind-kanban"'), target);
  }
  const ok = await rawRequest(port, 'GET', '/./index.html');
  assert.equal(ok.status, 200);
  assert.ok(ok.body.equals(WEB_FILES.get('index.html')));
});

// Open an SSE stream; collect everything written to it.
function openStream(port) {
  const req = request({ host: '127.0.0.1', port, path: '/api/stream', agent: false });
  const state = { text: '', status: 0, ended: false, errors: [] };
  const ready = new Promise((resolve, reject) => {
    req.on('response', (res) => {
      state.status = res.statusCode;
      res.setEncoding('utf8');
      res.on('data', (c) => { state.text += c; });
      res.on('end', () => { state.ended = true; });
      res.on('error', (err) => state.errors.push(err));
      resolve();
    });
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED') return;
      state.errors.push(err);
      reject(err);
    });
  });
  req.end();
  return {
    state,
    ready,
    close: () => req.destroy(),
  };
}

function taskIds(text) {
  const out = [];
  const re = /event: task\ndata: (.*)\n\n/g;
  for (const m of text.matchAll(re)) out.push(JSON.parse(m[1]).event.id);
  return out;
}

async function waitFor(fn, ms = 4000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const getConnections = (server) =>
  new Promise((resolve, reject) => server.getConnections((err, n) => (err ? reject(err) : resolve(n))));

const line = (obj) => `${JSON.stringify(obj)}\n`;

test('SSE: 50 clients see every task event in order through a burst; half drop mid-burst', { timeout: 5000 }, async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  const errors = [];
  t.mock.method(console, 'error', (...args) => { errors.push(args.map(String).join(' ')); });
  const { kb, port } = await start(t, paths);

  const CLIENTS = 50;
  const BURST = 200;
  const clients = [];
  for (let i = 0; i < CLIENTS; i++) clients.push(openStream(port));
  await Promise.all(clients.map((c) => c.ready));
  for (const c of clients) {
    assert.equal(c.state.status, 200);
    await waitFor(() => c.state.text.includes('event: board'));
  }
  const baseline = await getConnections(kb.server);
  assert.equal(baseline, CLIENTS);

  const expected = [];
  for (let i = 0; i < BURST; i++) {
    const id = `b${i}`;
    expected.push(id);
    appendFileSync(paths.eventsPath, line({
      ts: '2026-01-01T00:00:00Z', type: 'assigned', task: { id, agent: `a${i % 7}`, goal: `g${i}` },
    }));
    if (i === 100) for (const c of clients.slice(0, CLIENTS / 2)) c.close();
    await new Promise((r) => setImmediate(r));
  }

  const survivors = clients.slice(CLIENTS / 2);
  const dropped = clients.slice(0, CLIENTS / 2);
  for (const c of survivors) {
    await waitFor(() => taskIds(c.state.text).length === BURST, 4000);
    assert.deepEqual(taskIds(c.state.text), expected, 'survivor saw events out of order or missing');
  }
  // A client that dropped mid-burst may have a prefix, never a reordered or invented list.
  for (const c of dropped) {
    const ids = taskIds(c.state.text);
    assert.deepEqual(ids, expected.slice(0, ids.length), 'dropped client saw a non-prefix');
  }

  // Dropped sockets go away on the server side.
  await waitFor(async () => (await getConnections(kb.server)) === CLIENTS / 2, 4000);
  assert.deepEqual(errors, [], `console.error during burst: ${errors.join(' | ')}`);
  assert.equal(kb.board().tasks.b199.column, 'assigned');

  for (const c of clients) c.close();
});

test('SSE: HEAD and OPTIONS on /api/stream leave no stream open', { timeout: 3000 }, async (t) => {
  const paths = fixture(t);
  writeFileSync(paths.eventsPath, '');
  const { kb, port } = await start(t, paths);
  assert.equal(await getConnections(kb.server), 0);

  const head = await rawRequest(port, 'HEAD', '/api/stream');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.match(head.head, /content-type: text\/event-stream/i);

  const opt = await rawRequest(port, 'OPTIONS', '/api/stream');
  assert.equal(opt.status, 405);

  // Both responses closed their sockets; nothing registered as a stream.
  await waitFor(async () => (await getConnections(kb.server)) === 0, 2000);

  // A later event must not be written to them (they are gone) and no error is raised.
  appendFileSync(paths.eventsPath, line({ ts: '2026-01-01T00:00:00Z', type: 'assigned', task: { id: 'h1', agent: 'x' } }));
  await waitFor(() => kb.board().tasks.h1, 2000);
  assert.equal(await getConnections(kb.server), 0);
});
