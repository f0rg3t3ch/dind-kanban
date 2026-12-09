// Per-task token usage, summed from the agents' Claude Code transcripts.
//
// Layout read: <root>/<agent>/<project>/<session>.jsonl (exactly that depth).
// Only the task id and the token counts are extracted; transcript text is
// never returned, logged or kept. Read-only. Never throws.

import { readdir, readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const TASK_RE = /^Task ([0-9a-f]{6,64}) from /;

// A token count counts only when it is a non-negative safe integer.
function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

// The text of a user message: a string, or the first {type:'text'} item of an array.
function userText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (item !== null && typeof item === 'object' && item.type === 'text') {
      return typeof item.text === 'string' ? item.text : null;
    }
  }
  return null;
}

// Parse one transcript line. Returns the object, or null for blank,
// invalid or non-object lines.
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

// Sum one transcript's text. Returns { taskId, totals } or null when the
// text has no task line.
function sumTranscript(text) {
  const lines = text.split('\n').map(parseLine);
  let taskId = null;
  for (const line of lines) {
    if (line === null || line.type !== 'user' || line.message == null) continue;
    const body = userText(line.message.content);
    const match = body === null ? null : TASK_RE.exec(body);
    if (match) {
      taskId = match[1];
      break;
    }
  }
  if (taskId === null) return null;

  // The same message.id repeats across lines; the last usage for it wins.
  const lastUsage = new Map();
  for (const line of lines) {
    if (line === null || line.type !== 'assistant') continue;
    const message = line.message;
    if (message == null || typeof message.id !== 'string') continue;
    const usage = message.usage;
    if (usage === null || typeof usage !== 'object') continue;
    lastUsage.set(message.id, usage);
  }

  const totals = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0 };
  for (const usage of lastUsage.values()) {
    totals.input += count(usage.input_tokens);
    totals.cacheWrite += count(usage.cache_creation_input_tokens);
    totals.cacheRead += count(usage.cache_read_input_tokens);
    totals.output += count(usage.output_tokens);
  }
  totals.total = totals.input + totals.cacheWrite + totals.cacheRead + totals.output;
  return { taskId, totals };
}

// Subdirectories of dir (real directories only; symlinks are skipped).
async function subdirs(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

// Create a usage reader with its own per-file cache. read(root) returns the
// same Map as readUsage(root), but a transcript whose size and mtime are
// unchanged since the last pass is not read again. Cache entries for files
// not seen in a pass are dropped.
//
// options.onRead(path), if given, is called before each transcript is read
// (for tests and diagnostics); it receives the path only.
export function createUsageReader({ onRead } = {}) {
  // Map<path, {mtimeMs, size, result}>; result is {taskId, totals} or null.
  // Holds only the task id and counts, never transcript text.
  const cache = new Map();

  // Usage for one transcript file, from the cache when unchanged.
  async function fileUsage(path, seen) {
    seen.add(path);
    let info;
    try {
      info = await lstat(path);
    } catch {
      cache.delete(path);
      return null;
    }
    if (!info.isFile() || info.size > MAX_FILE_BYTES) {
      cache.set(path, { mtimeMs: info.mtimeMs, size: info.size, result: null });
      return null;
    }
    const hit = cache.get(path);
    if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit.result;

    let result = null;
    try {
      if (onRead) onRead(path);
      result = sumTranscript(await readFile(path, 'utf8'));
    } catch {
      result = null;
    }
    cache.set(path, { mtimeMs: info.mtimeMs, size: info.size, result });
    return result;
  }

  return {
    // Map<taskId, {input, cacheWrite, cacheRead, output, total}> summed over
    // every session transcript under root. A missing or unreadable root gives
    // an empty Map.
    async read(root) {
      const usage = new Map();
      const seen = new Set();
      try {
        for (const agent of await subdirs(root)) {
          const agentDir = join(root, agent);
          let projects;
          try {
            projects = await subdirs(agentDir);
          } catch {
            continue;
          }
          for (const project of projects) {
            const projectDir = join(agentDir, project);
            let entries;
            try {
              entries = await readdir(projectDir, { withFileTypes: true });
            } catch {
              continue;
            }
            for (const entry of entries) {
              if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
              const result = await fileUsage(join(projectDir, entry.name), seen);
              if (result === null) continue;
              const sum = usage.get(result.taskId) ?? { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, total: 0 };
              sum.input += result.totals.input;
              sum.cacheWrite += result.totals.cacheWrite;
              sum.cacheRead += result.totals.cacheRead;
              sum.output += result.totals.output;
              sum.total += result.totals.total;
              usage.set(result.taskId, sum);
            }
          }
        }
      } catch {
        // Missing or unreadable root: report what was read so far (nothing, usually).
      }
      // Files gone from this pass no longer count.
      for (const path of cache.keys()) {
        if (!seen.has(path)) cache.delete(path);
      }
      return usage;
    },
  };
}

// One-shot read with a fresh cache (no reuse between calls).
export async function readUsage(root) {
  return createUsageReader().read(root);
}
