import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createSource, readOpenTasks, readEvents } from '../src/source.mjs';

const INTERVAL = 20;

function tmp() {
  return mkdtempSync(join(tmpdir(), 'kb-source-'));
}

function line(obj) {
  return JSON.stringify(obj) + '\n';
}

async function waitFor(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail('condition not met in time');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('readAll returns existing events in order; missing file gives []', () => {
  const dir = tmp();
  const p = join(dir, 'events.jsonl');
  assert.deepEqual(createSource({ eventsPath: p, assignDir: dir, onEvent() {} }).readAll(), []);
  writeFileSync(p, line({ type: 'a' }) + line({ type: 'b' }));
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent() {} });
  assert.deepEqual(src.readAll().map((e) => e.type), ['a', 'b']);
  rmSync(dir, { recursive: true, force: true });
});

test('start emits every existing event', async () => {
  const dir = tmp();
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'assigned', id: 1 }) + line({ type: 'started', id: 1 }));
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  src.start();
  assert.deepEqual(seen.map((e) => e.type), ['assigned', 'started']);
  src.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('an appended line is picked up', async () => {
  const dir = tmp();
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'a' }));
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  src.start();
  appendFileSync(p, line({ type: 'b' }));
  await waitFor(() => seen.length === 2);
  assert.deepEqual(seen.map((e) => e.type), ['a', 'b']);
  src.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('a partial line is held until its newline arrives', async () => {
  const dir = tmp();
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, '');
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  src.start();
  appendFileSync(p, '{"type":"sta');
  await sleep(10 * INTERVAL);
  assert.deepEqual(seen, [], 'partial line must not be emitted');
  appendFileSync(p, 'rted","id":2}');
  await sleep(10 * INTERVAL);
  assert.deepEqual(seen, [], 'still no newline, still held');
  appendFileSync(p, '\n');
  await waitFor(() => seen.length === 1);
  assert.deepEqual(seen, [{ type: 'started', id: 2 }]);
  src.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('a multi-byte character split across polls is decoded correctly', async () => {
  const dir = tmp();
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, '');
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  src.start();
  const bytes = Buffer.from(line({ type: 'x', goal: 'café' }));
  const cut = bytes.indexOf(0xc3) + 1; // between the two bytes of 'é'
  appendFileSync(p, bytes.subarray(0, cut));
  await sleep(5 * INTERVAL);
  appendFileSync(p, bytes.subarray(cut));
  await waitFor(() => seen.length === 1);
  assert.equal(seen[0].goal, 'café');
  src.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('blank lines and invalid JSON are skipped silently', async () => {
  const dir = tmp();
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, 'not json\n\n   \n{"type":"ok"}\n[1,2]\nnull\n{"type":"ok2"\n');
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  src.start();
  assert.deepEqual(seen.map((e) => e.type), ['ok']);
  assert.deepEqual(src.readAll().map((e) => e.type), ['ok']);
  src.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('truncation restarts from the top', async () => {
  const dir = tmp();
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'a' }) + line({ type: 'b' }));
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  src.start();
  assert.equal(seen.length, 2);
  writeFileSync(p, line({ type: 'c' })); // smaller than the old offset
  await waitFor(() => seen.length === 3);
  assert.deepEqual(seen.map((e) => e.type), ['a', 'b', 'c']);
  src.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('a missing file is waited for, then read once created', async () => {
  const dir = tmp();
  const p = join(dir, 'later.jsonl');
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  assert.doesNotThrow(() => src.start());
  assert.deepEqual(src.readAll(), []);
  await sleep(5 * INTERVAL);
  writeFileSync(p, line({ type: 'first' }));
  await waitFor(() => seen.length === 1);
  assert.equal(seen[0].type, 'first');
  src.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('stop() halts polling', async () => {
  const dir = tmp();
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, '');
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  src.start();
  src.stop();
  appendFileSync(p, line({ type: 'late' }));
  await sleep(10 * INTERVAL);
  assert.deepEqual(seen, []);
  rmSync(dir, { recursive: true, force: true });
});

test('a started-then-stopped source lets the process exit', () => {
  const dir = tmp();
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'a' }));
  const modUrl = new URL('../src/source.mjs', import.meta.url).href;
  const script = `
    import { createSource } from ${JSON.stringify(modUrl)};
    const s = createSource({ eventsPath: ${JSON.stringify(p)}, assignDir: ${JSON.stringify(dir)}, onEvent() {}, intervalMs: 20 });
    s.start();
    s.stop();
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 });
  assert.equal(res.signal, null, 'process was killed: timers still running');
  assert.equal(res.status, 0, String(res.stderr));
  rmSync(dir, { recursive: true, force: true });
});

test('readOpenTasks builds assigned events and strips the token', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'alpha.json'), JSON.stringify({
    id: 't1', agent: 'alpha', role: 'backend-agent', repo: 'r', goal: 'g',
    files: ['a.mjs'], from: 'lead', fromTask: 'x', token: 'SECRET-TOKEN-123',
    check: 'npm test', context: 'ctx', out_of_scope: 'nope',
  }));
  writeFileSync(join(dir, 'broken.json'), '{not json');
  writeFileSync(join(dir, 'notes.txt'), 'ignore me');
  mkdirSync(join(dir, 'sub.json')); // a directory named *.json is not a record
  const out = readOpenTasks(dir);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'assigned');
  assert.ok(!Number.isNaN(Date.parse(out[0].ts)));
  assert.deepEqual(Object.keys(out[0].task).sort(),
    ['agent', 'files', 'from', 'fromTask', 'goal', 'id', 'repo', 'role']);
  const json = JSON.stringify(out);
  assert.ok(!json.includes('token'), 'token key leaked');
  assert.ok(!json.includes('SECRET-TOKEN-123'), 'token value leaked');
  rmSync(dir, { recursive: true, force: true });
});

test('readOpenTasks returns [] for a missing directory', () => {
  assert.deepEqual(readOpenTasks(join(tmpdir(), 'kb-no-such-dir-' + Date.now())), []);
});

test('readEvents ignores an unterminated trailing line', () => {
  const dir = tmp();
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'a' }) + '{"type":"b"');
  assert.deepEqual(readEvents(p).map((e) => e.type), ['a']);
  rmSync(dir, { recursive: true, force: true });
});

test('an empty events file gives no events from readEvents or start', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, '');
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  t.after(() => src.stop());
  assert.deepEqual(readEvents(p), []);
  src.start();
  assert.deepEqual(seen, []);
});

test('JSON values that are not objects are skipped', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, '"str"\n5\ntrue\n{"type":"ok"}\n');
  assert.deepEqual(readEvents(p).map((e) => e.type), ['ok']);
});

test('a complete JSON line without its newline is held back, as start() does', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'a' }) + '{"type":"b"}');
  assert.deepEqual(readEvents(p).map((e) => e.type), ['a']);
});

test('CRLF line endings are parsed by readEvents and by start()', async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, '{"type":"a"}\r\n{"type":"b"}\r\n');
  assert.deepEqual(readEvents(p).map((e) => e.type), ['a', 'b']);
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  t.after(() => src.stop());
  src.start();
  appendFileSync(p, '{"type":"c"}\r\n');
  await waitFor(() => seen.length === 3);
  assert.deepEqual(seen.map((e) => e.type), ['a', 'b', 'c']);
});

test('a huge line is emitted intact, including when it arrives in two halves', async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  const big = line({ type: 'x', goal: 'g'.repeat(1_000_000) });
  const half = Math.floor(big.length / 2);
  writeFileSync(p, '');
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  t.after(() => src.stop());
  src.start();
  appendFileSync(p, big.slice(0, half));
  await sleep(5 * INTERVAL);
  assert.deepEqual(seen, []);
  appendFileSync(p, big.slice(half));
  await waitFor(() => seen.length === 1);
  assert.equal(seen[0].goal.length, 1_000_000);
  assert.equal(readEvents(p)[0].goal.length, 1_000_000);
});

test('a partial line left over when the file is truncated is discarded, not joined', async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, '{"type":"ha');
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  t.after(() => src.stop());
  src.start();
  writeFileSync(p, '');
  await sleep(5 * INTERVAL); // let a poll see the shrink before the new data arrives
  appendFileSync(p, line({ type: 'fresh' }));
  await waitFor(() => seen.length === 1);
  assert.deepEqual(seen.map((e) => e.type), ['fresh']);
});

test('a file deleted while tailing does not crash; a new shorter file is read from the top', async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'a' }) + line({ type: 'b' }));
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  t.after(() => src.stop());
  src.start();
  rmSync(p);
  await sleep(5 * INTERVAL);
  writeFileSync(p, line({ type: 'c' }));
  await waitFor(() => seen.length === 3);
  assert.deepEqual(seen.map((e) => e.type), ['a', 'b', 'c']);
});

test('a file replaced by a larger one is read from the top', { todo: 'BUG: src/source.mjs:91 rotation is detected only when the file shrinks; a larger replacement is read from the old offset and its first lines are lost' }, async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'a' }) + line({ type: 'b' }));
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  t.after(() => src.stop());
  src.start();
  assert.equal(seen.length, 2);
  writeFileSync(p, line({ type: 'c', goal: 'x'.repeat(40) }) + line({ type: 'd' }) + line({ type: 'e' }));
  await sleep(10 * INTERVAL);
  assert.deepEqual(seen.map((e) => e.type), ['a', 'b', 'c', 'd', 'e']);
});

test('readOpenTasks skips records whose id is not a string, and non-object JSON', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ id: 5, agent: 'a' }));
  writeFileSync(join(dir, 'b.json'), '[]');
  writeFileSync(join(dir, 'c.json'), 'null');
  writeFileSync(join(dir, 'd.json'), JSON.stringify({ id: 'ok', agent: 'd' }));
  const out = readOpenTasks(dir);
  assert.deepEqual(out.map((e) => e.task.id), ['ok']);
});

test('readOpenTasks returns records in file-name order', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'zed.json'), JSON.stringify({ id: 'z', agent: 'zed' }));
  writeFileSync(join(dir, 'amy.json'), JSON.stringify({ id: 'a', agent: 'amy' }));
  assert.deepEqual(readOpenTasks(dir).map((e) => e.task.id), ['a', 'z']);
});

test('stop() without start() and a second stop() do not throw', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent() {}, intervalMs: INTERVAL });
  t.after(() => src.stop());
  assert.doesNotThrow(() => src.stop());
  src.start();
  assert.doesNotThrow(() => { src.stop(); src.stop(); });
});

test('start() twice does not double-emit', async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'a' }));
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  t.after(() => src.stop());
  src.start();
  src.start();
  appendFileSync(p, line({ type: 'b' }));
  await waitFor(() => seen.length === 2);
  await sleep(5 * INTERVAL);
  assert.deepEqual(seen.map((e) => e.type), ['a', 'b']);
});

test('start() after stop() resumes without re-emitting old events', async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'a' }));
  const seen = [];
  const src = createSource({ eventsPath: p, assignDir: dir, onEvent: (e) => seen.push(e), intervalMs: INTERVAL });
  t.after(() => src.stop());
  src.start();
  src.start();
  appendFileSync(p, line({ type: 'b' }));
  await waitFor(() => seen.length === 2);
  assert.deepEqual(seen.map((e) => e.type), ['a', 'b']);
});

test('start/stop/start/stop, with a double start, leaves no timer behind', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'events.jsonl');
  writeFileSync(p, line({ type: 'a' }));
  const modUrl = new URL('../src/source.mjs', import.meta.url).href;
  const script = `
    import { createSource } from ${JSON.stringify(modUrl)};
    const s = createSource({ eventsPath: ${JSON.stringify(p)}, assignDir: ${JSON.stringify(dir)}, onEvent() {}, intervalMs: 20 });
    s.start(); s.start(); s.stop();
    s.start(); s.stop(); s.stop();
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000 });
  assert.equal(res.signal, null, 'process was killed: a timer is still running');
  assert.equal(res.status, 0, String(res.stderr));
});
