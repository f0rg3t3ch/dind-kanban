// Input side of the board: tails the append-only events.jsonl and reads
// open-task records from the assign directory. Zero dependencies.
//
// Polling (not fs.watch) on purpose: fs.watch is unreliable on bind mounts.

import { readFileSync, openSync, fstatSync, readSync, closeSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const NL = 0x0a;
const HEAD_BYTES = 256; // leading bytes compared to detect a rewrite in place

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
const TASK_FIELDS = ['id', 'agent', 'role', 'repo', 'goal', 'files', 'check', 'from', 'fromTask'];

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
      const value = record[key];
      if (key === 'files') {
        if (Array.isArray(value)) task.files = value.filter((f) => typeof f === 'string');
      } else if (typeof value === 'string') {
        task[key] = value;
      }
    }
    out.push({ ts: new Date().toISOString(), type: 'assigned', task });
  }
  return out;
}

export function createSource({ eventsPath, assignDir, onEvent, intervalMs = 500 }) {
  let offset = 0; // bytes of eventsPath consumed so far
  let pending = Buffer.alloc(0); // bytes after the last newline seen
  let id = null; // { dev, ino } of the file as last read
  let head = Buffer.alloc(0); // leading bytes consumed, to spot a rewrite in place
  let timer = null;

  function reset() {
    offset = 0;
    pending = Buffer.alloc(0);
    head = Buffer.alloc(0);
  }

  // Read up to len bytes at pos; returns the bytes actually read.
  function readRange(fd, pos, len) {
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, pos + got);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got);
  }

  // Read bytes from offset to the current end of file and emit each
  // complete line. Errors (file missing, unreadable) retry on the next tick.
  function poll() {
    let fd;
    try {
      fd = openSync(eventsPath, 'r'); // missing: wait for it to be created
    } catch {
      return;
    }
    try {
      const st = fstatSync(fd);
      // Replaced by another file (new inode or device), truncated or
      // rotated: start again from the top. A rewrite in place keeps the
      // inode, so the leading bytes are compared too.
      const sameFile = id !== null && id.ino === st.ino && id.dev === st.dev;
      if (!sameFile || st.size < offset) reset();
      else if (head.length > 0 && !readRange(fd, 0, head.length).equals(head)) reset();
      id = { dev: st.dev, ino: st.ino };
      if (st.size === offset) return;

      const chunk = readRange(fd, offset, st.size - offset);
      offset += chunk.length;
      pending = Buffer.concat([pending, chunk]);
      head = readRange(fd, 0, Math.min(offset, HEAD_BYTES));
    } catch {
      return;
    } finally {
      closeSync(fd);
    }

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
