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

// Sum one transcript. Returns { taskId, totals } or null when the file
// has no task line (or cannot be read).
async function readFileUsage(path) {
  let text;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    text = await readFile(path, 'utf8');
  } catch {
    return null;
  }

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

// Map<taskId, {input, cacheWrite, cacheRead, output, total}> summed over
// every session transcript under root. A missing or unreadable root gives
// an empty Map.
export async function readUsage(root) {
  const usage = new Map();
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
          const result = await readFileUsage(join(projectDir, entry.name));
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
  return usage;
}
