// Input side of the board: tails the append-only events.jsonl and reads
// open-task records from the assign directory. Zero dependencies.
//
// Polling (not fs.watch) on purpose: fs.watch is unreliable on bind mounts.

import { readFileSync, statSync, openSync, readSync, closeSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const NL = 0x0a;

// Parse one line of events.jsonl. Returns the event object, or null for
// blank lines, invalid JSON and values that are not objects.
function parseLine(text) {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value;
}

// Read the whole events file synchronously. A missing file gives [].
// A trailing line without its newline is still being written, so it is
// left out, the same as start() does.
export function readEvents(eventsPath) {
  let text;
  try {
    text = readFileSync(eventsPath, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  const lastNl = text.lastIndexOf('\n');
  if (lastNl === -1) return out;
  for (const line of text.slice(0, lastNl).split('\n')) {
    const ev = parseLine(line);
    if (ev) out.push(ev);
  }
  return out;
}

// Build one 'assigned'-shaped event per open-task record '<agent>.json'.
// Only whitelisted fields are copied: the record holds a secret 'token'
// that must never leave this function.
const TASK_FIELDS = ['id', 'agent', 'role', 'repo', 'goal', 'files', 'from', 'fromTask'];

export function readOpenTasks(assignDir) {
  let names;
  try {
    names = readdirSync(assignDir).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    let record;
    try {
      record = JSON.parse(readFileSync(join(assignDir, name), 'utf8'));
    } catch {
      continue;
    }
    if (record === null || typeof record !== 'object' || Array.isArray(record)) continue;
    if (typeof record.id !== 'string') continue;
    const task = {};
    for (const key of TASK_FIELDS) {
      if (record[key] !== undefined) task[key] = record[key];
    }
    out.push({ ts: new Date().toISOString(), type: 'assigned', task });
  }
  return out;
}

export function createSource({ eventsPath, assignDir, onEvent, intervalMs = 500 }) {
  let offset = 0; // bytes of eventsPath consumed so far
  let pending = Buffer.alloc(0); // bytes after the last newline seen
  let timer = null;

  // Read bytes from offset to the current end of file and emit each
  // complete line. Errors (file missing, unreadable) retry on the next tick.
  function poll() {
    let size;
    try {
      size = statSync(eventsPath).size;
    } catch {
      return; // missing: wait for it to be created
    }
    if (size < offset) {
      // Truncated or rotated: start again from the top.
      offset = 0;
      pending = Buffer.alloc(0);
    }
    if (size === offset) return;

    const want = size - offset;
    const chunk = Buffer.alloc(want);
    let fd;
    let got = 0;
    try {
      fd = openSync(eventsPath, 'r');
      while (got < want) {
        const n = readSync(fd, chunk, got, want - got, offset + got);
        if (n === 0) break;
        got += n;
      }
    } catch {
      return;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    offset += got;
    pending = Buffer.concat([pending, chunk.subarray(0, got)]);

    let nl;
    while ((nl = pending.indexOf(NL)) !== -1) {
      const line = pending.subarray(0, nl).toString('utf8');
      pending = pending.subarray(nl + 1);
      const ev = parseLine(line);
      if (ev) onEvent(ev);
    }
  }

  return {
    // Emit every existing event now, then keep polling.
    start() {
      if (timer) return;
      poll();
      timer = setInterval(poll, intervalMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    readAll() {
      return readEvents(eventsPath);
    },
  };
}
