import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/kanban.mjs', import.meta.url));
const TIMEOUT = 15000;

// Every test gets its own TMPDIR so demo files and assign dirs land in a dir we remove.
const root = mkdtempSync(join(tmpdir(), 'kanban-cli-test-'));
const children = new Set();

after(() => {
  for (const child of children) child.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

let seq = 0;
function tmpDir() {
  const dir = join(root, `t${seq++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function baseEnv(extra = {}) {
  return { ...process.env, KANBAN_HOST: '127.0.0.1', TMPDIR: root, ...extra };
}

function runCli(args = [], env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: baseEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI hung: ${args.join(' ')}\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, TIMEOUT);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      children.delete(child);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

// Starts the server and resolves once it prints its listening line.
function startServer(env, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args],{ env: baseEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`server did not start\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, TIMEOUT);
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.includes('\n')) {
        clearTimeout(timer);
        resolve({ child, stdout: () => stdout, stderr: () => stderr, exited: exitPromise(child) });
      }
    });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code) => {
      clearTimeout(timer);
      children.delete(child);
      reject(new Error(`server exited early with ${code}\nstderr: ${stderr}`));
    });
  });
}

function exitPromise(child) {
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
}

function stopServer(handle) {
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) return handle.exited;
  handle.child.kill('SIGTERM');
  return handle.exited;
}

// A port that was free a moment ago. The CLI rejects 0, so tests pick a real one.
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

test('--help exits 0 and lists every KANBAN_* variable', async () => {
  const r = await runCli(['--help']);
  assert.equal(r.code, 0);
  assert.equal(r.signal, null);
  for (const name of ['KANBAN_HOST', 'KANBAN_PORT', 'KANBAN_EVENTS', 'KANBAN_ASSIGN_DIR', 'KANBAN_USAGE_DIR', '--demo']) {
    assert.ok(r.stdout.includes(name), `help mentions ${name}`);
  }
  assert.equal(r.stderr, '');
});

test('-h behaves like --help', async () => {
  const r = await runCli(['-h']);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes('KANBAN_PORT'));
});

test('an unknown flag exits 1 with a message naming it, and does not start a server', async () => {
  const r = await runCli(['--bogus']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown argument: --bogus/);
  assert.ok(r.stderr.includes('KANBAN_HOST'), 'usage is printed to stderr');
  assert.equal(r.stdout, '');
});

test('a positional argument is rejected the same way', async () => {
  const r = await runCli(['serve']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown argument: serve/);
});

for (const bad of ['abc', '-1', '70000', '0', '1.5', '', '80x']) {
  test(`KANBAN_PORT=${JSON.stringify(bad)} fails fast with a clear message`, async () => {
    const r = await runCli([], { KANBAN_PORT: bad, KANBAN_EVENTS: join(tmpDir(), 'events.jsonl') });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /KANBAN_PORT must be an integer from 1 to 65535/);
    assert.equal(r.stdout, '');
  });
}

test('serves GET /api/board with 200 JSON on the configured port, then exits 0 on SIGTERM', async () => {
  const dir = tmpDir();
  const events = join(dir, 'events.jsonl');
  writeFileSync(events, JSON.stringify({
    ts: '2026-11-30T10:00:00.000Z',
    type: 'assigned',
    task: { id: 'abcd1234', agent: 'agent-a', role: 'backend-agent', repo: 'dind-kanban', goal: 'g', files: ['x.mjs'], from: 'lead', fromTask: null },
  }) + '\n');
  const port = await freePort();
  const srv = await startServer({ KANBAN_PORT: String(port), KANBAN_EVENTS: events });
  assert.match(srv.stdout(), new RegExp(`kanban: http://127\\.0\\.0\\.1:${port}`));

  const board = await getJson(port, '/api/board');
  assert.equal(board.status, 200);
  assert.match(board.type, /application\/json/);
  assert.ok(board.body.tasks.abcd1234, 'replayed task is on the board');
  assert.equal(board.body.tasks.abcd1234.column, 'assigned');
  assert.deepEqual(Object.keys(board.body).sort(), ['agents', 'tasks']);

  const exit = await stopServer(srv);
  assert.equal(exit.code, 0);
  assert.equal(exit.signal, null);
});

test('SIGINT also exits 0', async () => {
  const port = await freePort();
  const srv = await startServer({ KANBAN_PORT: String(port), KANBAN_EVENTS: join(tmpDir(), 'events.jsonl') });
  srv.child.kill('SIGINT');
  const exit = await srv.exited;
  assert.equal(exit.code, 0);
});

test('a missing events file still starts, serving an empty board', async () => {
  const port = await freePort();
  const missing = join(tmpDir(), 'no', 'such', 'dir', 'events.jsonl');
  const srv = await startServer({ KANBAN_PORT: String(port), KANBAN_EVENTS: missing });
  try {
    const board = await getJson(port, '/api/board');
    assert.equal(board.status, 200);
    assert.deepEqual(board.body, { tasks: {}, agents: {} });
  } finally {
    await stopServer(srv);
  }
});

test('a port already in use exits 1 with a clear message instead of hanging', async () => {
  const blocker = createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = blocker.address();
    const r = await runCli([], { KANBAN_PORT: String(port), KANBAN_EVENTS: join(tmpDir(), 'events.jsonl') });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /cannot listen on 127\.0\.0\.1:\d+/);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test('--demo serves a board that gains tasks while the fake broker runs', async () => {
  const port = await freePort();
  const srv = await startServer({
    KANBAN_PORT: String(port),
    KANBAN_DEMO_SPEED: '50',
    KANBAN_DEMO_COUNT: '6',
  }, ['--demo']);
  try {
    const eventsPath = /events=(\S+)/.exec(srv.stdout())?.[1];
    assert.ok(eventsPath, 'startup line names the events file');
    assert.ok(eventsPath.startsWith(root), 'demo events go to the temp dir, not the real events log');

    const deadline = Date.now() + TIMEOUT;
    let prev = 0;
    let count = 0;
    while (Date.now() < deadline && count < 3) {
      const board = await getJson(port, '/api/board');
      assert.equal(board.status, 200);
      count = Object.keys(board.body.tasks).length;
      assert.ok(count >= prev, `task count never shrinks (${prev} -> ${count})`);
      prev = count;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(count >= 3, `board reached 3 tasks (got ${count})`);
  } finally {
    await stopServer(srv);
  }
});

test('--demo ignores KANBAN_EVENTS and writes its fake events to a temp file', async () => {
  const port = await freePort();
  const ignored = join(tmpDir(), 'real-events.jsonl');
  const srv = await startServer({
    KANBAN_PORT: String(port),
    KANBAN_EVENTS: ignored,
    KANBAN_DEMO_SPEED: '50',
    KANBAN_DEMO_COUNT: '1',
  }, ['--demo']);
  try {
    assert.match(srv.stdout(), /events=.*kanban-demo/);
    assert.doesNotMatch(srv.stdout(), /real-events\.jsonl/);
  } finally {
    await stopServer(srv);
  }
});

test('KANBAN_DEMO_COUNT=abc is rejected at startup', async () => {
  const port = await freePort();
  // A bad count fails startup with a message naming KANBAN_DEMO_COUNT.
  await assert.rejects(
    startServer({ KANBAN_PORT: String(port), KANBAN_DEMO_COUNT: 'abc' }, ['--demo']),
    /KANBAN_DEMO_COUNT must be a whole number/,
  );
});

test('KANBAN_DEMO_SPEED=0 is rejected at startup with exit 1', async () => {
  const port = await freePort();
  const r = await runCli(['--demo'], { KANBAN_PORT: String(port), KANBAN_DEMO_SPEED: '0' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /KANBAN_DEMO_SPEED must be a number above 0/);
  assert.doesNotMatch(r.stdout, /events=/, 'server does not print its listening line');
});

test('a SIGTERM while the server holds an open SSE stream still exits 0', async () => {
  const port = await freePort();
  const srv = await startServer({ KANBAN_PORT: String(port), KANBAN_EVENTS: join(tmpDir(), 'events.jsonl') });
  const ctrl = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/stream`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  await reader.read(); // first chunk: the board event
  const exit = await stopServer(srv);
  ctrl.abort();
  assert.equal(exit.code, 0);
});
