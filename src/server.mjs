// HTTP server: wires the event source, the board reducer and the SSE hub together.
// Serves /api/board (JSON), /api/stream (SSE) and static files from webDir.
// Zero dependencies.

import { createServer } from 'node:http';
import { createReadStream, readdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEvent, emptyBoard } from './board.mjs';
import { createSource, readOpenTasks } from './source.mjs';
import { createHub } from './sse.mjs';
import { createUsageReader } from './usage.mjs';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const toPath = (p) => (typeof p === 'string' ? p : fileURLToPath(p));

// The request target without its query string or fragment. Not run through
// the URL parser, which would normalise dot segments before the guard sees them.
function rawPath(url) {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

function send(res, status, body, extra = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extra,
  });
  res.end(body);
}

export function createKanban({
  eventsPath,
  assignDir,
  webDir,
  intervalMs = 500,
  heartbeatMs = 15000,
  usageDir,
  usageMs = 5000,
} = {}) {
  const webRoot = path.resolve(toPath(webDir));
  const hub = createHub({ heartbeatMs });
  let state = emptyBoard();
  let started = false;
  let polling = false;
  let usageTimer = null;
  // One reader per server: its per-file cache survives between polls.
  const usageReader = usageDir !== undefined ? createUsageReader() : null;

  function onEvent(ev) {
    try {
      const result = applyEvent(state, ev);
      state = result.state;
      if (result.task) {
        hub.broadcast('task', {
          event: { type: ev.type, ts: ev.ts, id: result.task.id },
          task: result.task,
          agents: state.agents,
        });
      }
    } catch (err) {
      console.error('kanban: event skipped:', err);
    }
  }

  const source = createSource({ eventsPath, assignDir, onEvent, intervalMs });

  // Token usage from the agents' transcripts. Each poll feeds one 'usage'
  // event per task; the board ignores the ones that change nothing. The next
  // poll is scheduled only after this one ends, so polls never overlap.
  async function pollUsage() {
    try {
      const usage = await usageReader.read(usageDir);
      if (!polling) return; // stopped while reading
      const ts = new Date().toISOString();
      for (const [id, u] of usage) {
        onEvent({
          type: 'usage',
          id,
          ts,
          usage: { input: u.input, cacheWrite: u.cacheWrite, cacheRead: u.cacheRead, output: u.output },
        });
      }
    } catch (err) {
      console.error('kanban: usage poll failed:', err);
    }
    if (polling) usageTimer = setTimeout(pollUsage, usageMs);
  }

  // Open-task records the events log does not mention yet: add them, then
  // mark them started. Subdirectories of assignDir are known agents with no task.
  function backfill() {
    for (const ev of readOpenTasks(assignDir)) {
      const id = ev.task.id;
      if (typeof id !== 'string' || Object.hasOwn(state.tasks, id)) continue;
      state = applyEvent(state, ev).state;
      state = applyEvent(state, { type: 'started', id, ts: ev.ts }).state;
    }
    let names = [];
    try {
      names = readdirSync(assignDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return; // missing assign dir: nothing to add
    }
    const agents = { ...state.agents };
    let changed = false;
    for (const name of names) {
      if (name === '' || FORBIDDEN_KEYS.has(name) || Object.hasOwn(agents, name)) continue;
      agents[name] = { taskId: null };
      changed = true;
    }
    if (changed) state = { ...state, agents };
  }

  async function serveStatic(req, res, raw) {
    let pathname;
    try {
      pathname = decodeURIComponent(raw);
    } catch {
      return send(res, 400, 'bad request');
    }
    if (pathname === '/') pathname = '/index.html';
    // path.resolve drops a trailing slash, so reject it before resolving.
    if (pathname.endsWith('/')) return send(res, 404, 'not found');
    const file = path.resolve(webRoot, '.' + pathname);
    const rel = path.relative(webRoot, file);
    if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      return send(res, 404, 'not found');
    }
    const st = await stat(file).catch(() => null);
    if (!st || !st.isFile()) return send(res, 404, 'not found');

    res.writeHead(200, {
      'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': st.size,
    });
    if (req.method === 'HEAD') return res.end();
    const body = createReadStream(file);
    body.on('error', () => res.destroy());
    body.pipe(res);
    return undefined;
  }

  async function handle(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
    }
    const raw = rawPath(req.url);

    if (raw === '/api/board') {
      const body = JSON.stringify(state);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }

    if (raw === '/api/stream') {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        return res.end();
      }
      return hub.add(req, res, { type: 'board', data: state });
    }

    return serveStatic(req, res, raw);
  }

  const server = createServer((req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'self'");
    handle(req, res).catch((err) => {
      console.error('kanban: request failed:', err);
      if (res.headersSent) res.destroy();
      else send(res, 500, 'internal error');
    });
  });

  return {
    server,
    board() {
      return state;
    },
    start() {
      if (started) return;
      started = true;
      source.start(); // replays existing lines synchronously, then polls
      backfill();
      if (usageDir !== undefined) {
        polling = true;
        pollUsage();
      }
    },
    stop() {
      polling = false;
      clearTimeout(usageTimer);
      usageTimer = null;
      source.stop();
      hub.close();
      server.close();
    },
  };
}
