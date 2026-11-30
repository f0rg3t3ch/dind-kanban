import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createHub } from '../src/sse.mjs';

// Start a server whose every request joins the hub, optionally with an initial event.
function startServer(hub, initial) {
  const server = http.createServer((req, res) => hub.add(req, res, initial));
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// Open an SSE stream and accumulate its text until a predicate is met.
async function openStream(port, { signal } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/stream`, { signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  async function until(pred, label = 'condition') {
    while (!pred(text)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`stream ended before ${label}; got ${JSON.stringify(text)}`);
      text += decoder.decode(value, { stream: true });
    }
  }
  return { res, reader, until, text: () => text };
}

// Parse the named events out of an SSE text buffer (comments and retry lines ignored).
function parseEvents(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    const lines = block.split('\n');
    const event = lines.find((l) => l.startsWith('event: '));
    const data = lines.find((l) => l.startsWith('data: '));
    if (event && data) {
      events.push({ event: event.slice(7), data: JSON.parse(data.slice(6)) });
    }
  }
  return events;
}

async function waitFor(pred, label, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('add sends SSE headers, retry hint and the initial event', { timeout: 5000 }, async () => {
  const hub = createHub();
  const initial = { type: 'board', data: { tasks: {}, agents: { a: { taskId: null } } } };
  const server = await startServer(hub, initial);
  let stream;
  try {
    stream = await openStream(server.address().port);
    await stream.until((t) => t.includes('\n\n'), 'initial event');
    assert.equal(stream.res.status, 200);
    assert.equal(stream.res.headers.get('content-type'), 'text/event-stream');
    assert.equal(stream.res.headers.get('cache-control'), 'no-cache');
    assert.equal(stream.res.headers.get('x-accel-buffering'), 'no');
    assert.ok(stream.text().startsWith('retry: 2000\n\n'), JSON.stringify(stream.text()));
    assert.deepEqual(parseEvents(stream.text()), [{ event: initial.type, data: initial.data }]);
    assert.equal(hub.size(), 1);
  } finally {
    await stream?.reader.cancel().catch(() => {});
    hub.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('broadcast reaches every client as one event that parses back to the same object', { timeout: 5000 }, async () => {
  const hub = createHub();
  const server = await startServer(hub);
  const port = server.address().port;
  const streams = [];
  try {
    streams.push(await openStream(port));
    streams.push(await openStream(port));
    assert.equal(hub.size(), 2);

    const payload = {
      event: 'updated',
      task: { id: 't1', goal: 'line one\nline two "quoted" ünïcode   end', files: ['a.mjs'] },
    };
    hub.broadcast('task', payload);

    for (const s of streams) {
      await s.until((t) => t.includes('event: task\n') && t.endsWith('\n\n'), 'broadcast event');
      const events = parseEvents(s.text());
      assert.deepEqual(events, [{ event: 'task', data: payload }]);
    }
  } finally {
    for (const s of streams) await s.reader.cancel().catch(() => {});
    hub.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('heartbeat writes ": ping" comments every heartbeatMs', { timeout: 5000 }, async () => {
  const hub = createHub({ heartbeatMs: 30 });
  const server = await startServer(hub);
  let stream;
  try {
    stream = await openStream(server.address().port);
    await stream.until((t) => t.split(': ping\n\n').length - 1 >= 2, 'two heartbeats');
    assert.ok(stream.text().includes(': ping\n\n'));
  } finally {
    await stream?.reader.cancel().catch(() => {});
    hub.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('a client that aborts is removed from the hub', { timeout: 5000 }, async () => {
  const hub = createHub();
  const server = await startServer(hub);
  try {
    const ac = new AbortController();
    const stream = await openStream(server.address().port, { signal: ac.signal });
    assert.equal(hub.size(), 1);
    ac.abort();
    await waitFor(() => hub.size() === 0, 'size to drop to 0');
    assert.equal(hub.size(), 0);
    // Broadcasting after the drop must not throw.
    hub.broadcast('task', { ok: true });
    await stream.reader.cancel().catch(() => {});
  } finally {
    hub.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('close() ends every stream, clears clients and stops heartbeats', { timeout: 5000 }, async () => {
  const hub = createHub({ heartbeatMs: 30 });
  const server = await startServer(hub);
  const port = server.address().port;
  try {
    const a = await openStream(port);
    const b = await openStream(port);
    assert.equal(hub.size(), 2);

    hub.close();
    assert.equal(hub.size(), 0);

    // Both streams must reach end-of-body.
    for (const s of [a, b]) {
      for (;;) {
        const { done } = await s.reader.read();
        if (done) break;
      }
    }

    // No further pings after close, and broadcast is a no-op.
    const before = a.text().length;
    hub.broadcast('task', { late: true });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(a.text().length, before);
  } finally {
    hub.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('broadcast drops a client whose write throws or whose response has ended', () => {
  const hub = createHub();
  const fakeClient = () => {
    const req = new EventEmitter();
    const res = new EventEmitter();
    Object.assign(res, {
      writableEnded: false,
      destroyed: false,
      fail: false,
      chunks: [],
      writeHead() {},
      write(chunk) {
        if (this.fail) throw new Error('boom');
        this.chunks.push(chunk);
        return true;
      },
      end() {
        this.writableEnded = true;
      },
    });
    return { req, res };
  };

  try {
    const ok = fakeClient();
    const bad = fakeClient();
    hub.add(ok.req, ok.res);
    hub.add(bad.req, bad.res);
    assert.equal(hub.size(), 2);

    bad.res.fail = true;
    assert.doesNotThrow(() => hub.broadcast('task', { n: 1 }));
    assert.equal(hub.size(), 1, 'throwing client dropped');
    assert.deepEqual(ok.res.chunks.at(-1), 'event: task\ndata: {"n":1}\n\n');

    ok.res.destroyed = true;
    assert.doesNotThrow(() => hub.broadcast('task', { n: 2 }));
    assert.equal(hub.size(), 0, 'destroyed client dropped');

    const ended = fakeClient();
    hub.add(ended.req, ended.res);
    ended.res.writableEnded = true;
    hub.broadcast('task', { n: 3 });
    assert.equal(hub.size(), 0, 'ended client dropped');
  } finally {
    hub.close();
  }
});
