import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readUsage, createUsageReader } from '../src/usage.mjs';

const TASK = 'abc123';
const taskLine = (id = TASK) => ({ type: 'user', message: { content: `Task ${id} from lead: do the thing` } });
const asst = (id, usage) => ({ type: 'assistant', message: { id, usage } });
const jsonl = (...objs) => objs.map((o) => (typeof o === 'string' ? o : JSON.stringify(o))).join('\n') + '\n';

let root;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-test-'));
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// Each test gets its own sandbox root so cases do not see each other.
function sandbox(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function put(base, agent, project, session, content) {
  const dir = path.join(base, agent, project);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, session), content);
}

describe('readUsage', () => {
  test('sums a normal transcript', async () => {
    const base = sandbox('normal');
    put(base, 'backend', 'proj', 's1.jsonl', jsonl(
      taskLine(),
      asst('m1', { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 40 }),
      asst('m2', { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 }),
    ));
    const usage = await readUsage(base);
    assert.deepEqual(usage.get(TASK), { input: 11, cacheWrite: 22, cacheRead: 33, output: 44, total: 110 });
    assert.equal(usage.size, 1);
  });

  test('a repeated message.id is counted once, the last usage wins', async () => {
    const base = sandbox('dup');
    put(base, 'a', 'p', 's.jsonl', jsonl(
      taskLine(),
      asst('m1', { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 }),
      asst('m1', { input_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 9 }),
    ));
    const usage = await readUsage(base);
    assert.deepEqual(usage.get(TASK), { input: 7, cacheWrite: 0, cacheRead: 0, output: 9, total: 16 });
  });

  test('array content: the first text item is matched', async () => {
    const base = sandbox('array');
    put(base, 'a', 'p', 's.jsonl', jsonl(
      { type: 'user', message: { content: [{ type: 'image' }, { type: 'text', text: `Task ${TASK} from lead: x` }] } },
      asst('m1', { input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 }),
    ));
    const usage = await readUsage(base);
    assert.equal(usage.get(TASK).total, 5);
  });

  test('a transcript with no Task line is absent', async () => {
    const base = sandbox('no-task');
    put(base, 'a', 'p', 's.jsonl', jsonl(
      { type: 'user', message: { content: 'hello, not a task' } },
      { type: 'user', message: { content: `Task ${TASK} is mentioned mid-line` } },
      asst('m1', { input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 }),
    ));
    const usage = await readUsage(base);
    assert.equal(usage.has(TASK), false);
    assert.equal(usage.size, 0);
  });

  test('bad JSON lines are skipped, not fatal', async () => {
    const base = sandbox('bad-json');
    put(base, 'a', 'p', 's.jsonl', jsonl(
      'not json at all',
      '',
      '   ',
      '[1,2,3]',
      'null',
      taskLine(),
      '{"type":"assistant","message":',
      asst('m1', { input_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 6 }),
    ));
    const usage = await readUsage(base);
    assert.equal(usage.get(TASK).total, 10);
  });

  test('a trailing partial line (still being written) is skipped', async () => {
    const base = sandbox('partial');
    const full = jsonl(
      taskLine(),
      asst('m1', { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 }),
    );
    put(base, 'a', 'p', 's.jsonl', full + '{"type":"assistant","message":{"id":"m2","usage":{"input_tokens":99');
    const usage = await readUsage(base);
    assert.equal(usage.get(TASK).total, 4);
  });

  test('negative, float and string usage values count as 0', async () => {
    const base = sandbox('bad-values');
    put(base, 'a', 'p', 's.jsonl', jsonl(
      taskLine(),
      asst('m1', {
        input_tokens: -5,
        cache_creation_input_tokens: 1.5,
        cache_read_input_tokens: '7',
        output_tokens: 8,
      }),
      asst('m2', { input_tokens: 2 ** 60, cache_creation_input_tokens: null, output_tokens: 3 }),
    ));
    const usage = await readUsage(base);
    assert.deepEqual(usage.get(TASK), { input: 0, cacheWrite: 0, cacheRead: 0, output: 11, total: 11 });
  });

  test('two sessions with the same task id are summed', async () => {
    const base = sandbox('two-sessions');
    put(base, 'a', 'p', 's1.jsonl', jsonl(
      taskLine(),
      asst('m1', { input_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 1, output_tokens: 1 }),
    ));
    put(base, 'b', 'q', 's2.jsonl', jsonl(
      taskLine(),
      asst('m1', { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }),
    ));
    const usage = await readUsage(base);
    assert.deepEqual(usage.get(TASK), { input: 11, cacheWrite: 1, cacheRead: 1, output: 1, total: 14 });
  });

  test('a missing root gives an empty Map', async () => {
    const usage = await readUsage(path.join(root, 'does-not-exist'));
    assert.ok(usage instanceof Map);
    assert.equal(usage.size, 0);
  });

  test('a file that is a symlink is skipped', async () => {
    const base = sandbox('symlink');
    const real = path.join(root, 'symlink-target.jsonl');
    fs.writeFileSync(real, jsonl(
      taskLine(),
      asst('m1', { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 }),
    ));
    const dir = path.join(base, 'a', 'p');
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(real, path.join(dir, 's.jsonl'));
    const usage = await readUsage(base);
    assert.equal(usage.has(TASK), false);
  });

  test('a symlinked agent or project directory is skipped', async () => {
    const base = sandbox('symlink-dir');
    const elsewhere = path.join(root, 'elsewhere-agent');
    put(elsewhere, 'x', 'p', 's.jsonl', jsonl(
      taskLine(),
      asst('m1', { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 }),
    ));
    fs.symlinkSync(path.join(elsewhere, 'x'), path.join(base, 'linked-agent'));
    const usage = await readUsage(base);
    assert.equal(usage.size, 0);
  });

  test('files at the wrong depth are ignored', async () => {
    const base = sandbox('depth');
    const line = jsonl(
      taskLine(),
      asst('m1', { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 }),
    );
    // Directly under an agent dir (one level too shallow).
    fs.mkdirSync(path.join(base, 'a'), { recursive: true });
    fs.writeFileSync(path.join(base, 'a', 'shallow.jsonl'), line);
    // Directly under root (too shallow).
    fs.writeFileSync(path.join(base, 'root.jsonl'), line);
    // Four levels deep (too deep).
    const deep = path.join(base, 'a', 'p', 'extra');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'deep.jsonl'), line);
    const usage = await readUsage(base);
    assert.equal(usage.size, 0);
  });

  test('non-.jsonl files are ignored', async () => {
    const base = sandbox('ext');
    const line = jsonl(
      taskLine(),
      asst('m1', { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 }),
    );
    put(base, 'a', 'p', 's.json', line);
    put(base, 'a', 'p', 's.txt', line);
    put(base, 'a', 'p', 's.jsonl.bak', line);
    const usage = await readUsage(base);
    assert.equal(usage.size, 0);
  });

  test('a file over 50 MB is skipped', async () => {
    const base = sandbox('huge');
    const dir = path.join(base, 'a', 'p');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'big.jsonl');
    fs.writeFileSync(file, jsonl(
      taskLine(),
      asst('m1', { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 }),
    ));
    // Sparse extension past the cap; no real bytes are written.
    fs.truncateSync(file, 50 * 1024 * 1024 + 1);
    const usage = await readUsage(base);
    assert.equal(usage.size, 0);
  });
});

describe('createUsageReader', () => {
  const usageLine = (id, n) => asst(id, { input_tokens: n, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 });
  const plain = (map) => [...map].map(([k, v]) => [k, { ...v }]);

  test('an unchanged transcript is not read again on the next pass', async () => {
    const base = sandbox('cache-hit');
    put(base, 'a', 'p', 's.jsonl', jsonl(taskLine(), usageLine('m1', 7)));
    const reads = [];
    const reader = createUsageReader({ onRead: (p) => reads.push(p) });
    const first = await reader.read(base);
    assert.equal(reads.length, 1);
    const second = await reader.read(base);
    assert.equal(reads.length, 1, 'second pass must not read the file again');
    assert.deepEqual(plain(second), plain(first));
    assert.equal(second.get(TASK).total, 7);
  });

  test('a same-size, same-mtime replacement is served from the cache', async () => {
    const base = sandbox('cache-stale');
    const file = path.join(base, 'a', 'p', 's.jsonl');
    put(base, 'a', 'p', 's.jsonl', jsonl(taskLine(), usageLine('m1', 1)));
    const reader = createUsageReader();
    await reader.read(base);
    const before = fs.statSync(file);
    const replacement = jsonl(taskLine(), usageLine('m1', 2));
    assert.equal(replacement.length, before.size, 'test needs identical size');
    fs.writeFileSync(file, replacement);
    fs.utimesSync(file, before.atimeMs / 1000, before.mtimeMs / 1000);
    const usage = await reader.read(base);
    assert.equal(usage.get(TASK).total, 1, 'cache key is size + mtime only');
  });

  test('an appended line changes the file and is re-read', async () => {
    const base = sandbox('cache-append');
    const file = path.join(base, 'a', 'p', 's.jsonl');
    put(base, 'a', 'p', 's.jsonl', jsonl(taskLine(), usageLine('m1', 3)));
    const reads = [];
    const reader = createUsageReader({ onRead: (p) => reads.push(p) });
    assert.equal((await reader.read(base)).get(TASK).total, 3);
    fs.appendFileSync(file, jsonl(usageLine('m2', 4)));
    const usage = await reader.read(base);
    assert.equal(reads.length, 2);
    assert.equal(usage.get(TASK).total, 7);
    assert.deepEqual(plain(usage), plain(await readUsage(base)));
  });

  test('a deleted transcript drops its tokens and its cache entry', async () => {
    const base = sandbox('cache-delete');
    const file = path.join(base, 'a', 'p', 's.jsonl');
    put(base, 'a', 'p', 's.jsonl', jsonl(taskLine(), usageLine('m1', 9)));
    put(base, 'a', 'p', 'other.jsonl', jsonl(taskLine('def456'), usageLine('m1', 5)));
    const reader = createUsageReader();
    assert.equal((await reader.read(base)).get(TASK).total, 9);
    fs.rmSync(file);
    const usage = await reader.read(base);
    assert.equal(usage.has(TASK), false);
    assert.equal(usage.get('def456').total, 5);
  });

  test('a file that is re-created after deletion is read again', async () => {
    const base = sandbox('cache-recreate');
    const file = path.join(base, 'a', 'p', 's.jsonl');
    put(base, 'a', 'p', 's.jsonl', jsonl(taskLine(), usageLine('m1', 2)));
    const reads = [];
    const reader = createUsageReader({ onRead: (p) => reads.push(p) });
    await reader.read(base);
    fs.rmSync(file);
    await reader.read(base);
    put(base, 'a', 'p', 's.jsonl', jsonl(taskLine(), usageLine('m1', 2)));
    const usage = await reader.read(base);
    assert.equal(reads.length, 2);
    assert.equal(usage.get(TASK).total, 2);
  });

  test('a file with no task line is cached as absent, not re-parsed while unchanged', async () => {
    const base = sandbox('cache-no-task');
    put(base, 'a', 'p', 's.jsonl', jsonl({ type: 'user', message: { content: 'hello' } }, usageLine('m1', 4)));
    const reads = [];
    const reader = createUsageReader({ onRead: (p) => reads.push(p) });
    assert.equal((await reader.read(base)).size, 0);
    assert.equal((await reader.read(base)).size, 0);
    assert.equal(reads.length, 1);
  });

  test('a reader gives the same Map as readUsage on a mixed tree', async () => {
    const base = sandbox('cache-equal');
    put(base, 'a', 'p', 's1.jsonl', jsonl(taskLine(), usageLine('m1', 10), usageLine('m1', 12)));
    put(base, 'a', 'q', 's2.jsonl', jsonl(taskLine('def456'), usageLine('m9', 1)));
    put(base, 'b', 'p', 's3.jsonl', jsonl(taskLine(), usageLine('m2', 100), 'garbage'));
    put(base, 'b', 'p', 'none.jsonl', jsonl(usageLine('m3', 50)));
    const reader = createUsageReader();
    const fromReader = await reader.read(base);
    assert.deepEqual(plain(fromReader), plain(await readUsage(base)));
    assert.deepEqual(plain(await reader.read(base)), plain(fromReader));
  });

  test('a missing root gives an empty Map and clears the cache', async () => {
    const base = sandbox('cache-root');
    put(base, 'a', 'p', 's.jsonl', jsonl(taskLine(), usageLine('m1', 6)));
    const reader = createUsageReader();
    assert.equal((await reader.read(base)).get(TASK).total, 6);
    const missing = await reader.read(path.join(root, 'cache-root-missing'));
    assert.equal(missing.size, 0);
    assert.equal((await reader.read(base)).get(TASK).total, 6);
  });
});
