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

// A fake response/request pair for the deterministic (no socket) checks.
function fakeClient({ failAt = Infinity } = {}) {
  const req = new EventEmitter();
  const res = new EventEmitter();
  Object.assign(res, {
    writableEnded: false,
    destroyed: false,
    chunks: [],
    writes: 0,
    writeHead() {},
    write(chunk) {
      this.writes += 1;
      if (this.writes >= failAt) throw new Error('boom');
      this.chunks.push(chunk);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
  });
  return { req, res };
}

test('broadcast of undefined data is sent as data: null', () => {
  const hub = createHub();
  const c = fakeClient();
  hub.add(c.req, c.res);
  hub.broadcast('task', undefined);
  assert.equal(c.res.chunks.at(-1), 'event: task\ndata: null\n\n');
  hub.close();
});

test('a client whose request closes is removed without any write', () => {
  const hub = createHub();
  const c = fakeClient();
  hub.add(c.req, c.res);
  assert.equal(hub.size(), 1);
  c.req.emit('close');
  assert.equal(hub.size(), 0);
  const before = c.res.writes;
  hub.broadcast('task', { n: 1 });
  assert.equal(c.res.writes, before, 'no write to a removed client');
  hub.close();
});

test('heartbeat drops a client whose write fails and keeps the rest', { timeout: 2000 }, async () => {
  const hub = createHub({ heartbeatMs: 10 });
  const ok = fakeClient();
  const bad = fakeClient({ failAt: 2 }); // open + retry succeed, first ping throws
  hub.add(ok.req, ok.res);
  hub.add(bad.req, bad.res);
  assert.equal(hub.size(), 2);
  await waitFor(() => hub.size() === 1, 'failing client dropped by heartbeat');
  await waitFor(() => ok.res.chunks.some((c) => c === ': ping\n\n'), 'ping on healthy client');
  hub.close();
});

test('heartbeat writes pings to fake clients and close() stops them', { timeout: 2000 }, async () => {
  const hub = createHub({ heartbeatMs: 10 });
  const c = fakeClient();
  hub.add(c.req, c.res);
  await waitFor(() => c.res.chunks.filter((x) => x === ': ping\n\n').length >= 2, 'two pings');
  hub.close();
  const after = c.res.chunks.length;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(c.res.chunks.length, after, 'no pings after close');
  assert.equal(hub.size(), 0);
});

test('close() twice is harmless and broadcast after close is a no-op', () => {
  const hub = createHub();
  const c = fakeClient();
  hub.add(c.req, c.res);
  assert.doesNotThrow(() => hub.close());
  assert.doesNotThrow(() => hub.close());
  assert.equal(hub.size(), 0);
  assert.doesNotThrow(() => hub.broadcast('task', { late: 1 }));
  assert.equal(c.res.chunks.some((x) => x.includes('late')), false);
});

test('an SSE client added with no initial event still gets headers and retry', { timeout: 5000 }, async () => {
  const hub = createHub();
  const server = await startServer(hub);
  let stream;
  try {
    stream = await openStream(server.address().port);
    await stream.until((t) => t.includes('retry: 2000\n\n'), 'retry hint');
    assert.equal(stream.text(), 'retry: 2000\n\n');
    assert.equal(hub.size(), 1);
  } finally {
    await stream?.reader.cancel().catch(() => {});
    hub.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('thirty real clients: every one gets the event, then all aborts empty the hub', { timeout: 10000 }, async () => {
  const hub = createHub();
  const server = await startServer(hub);
  const port = server.address().port;
  const controllers = [];
  const streams = [];
  try {
    for (let i = 0; i < 30; i++) {
      const ac = new AbortController();
      controllers.push(ac);
      streams.push(await openStream(port, { signal: ac.signal }));
    }
    assert.equal(hub.size(), 30);
    hub.broadcast('task', { n: 42 });
    for (const s of streams) {
      await s.until((t) => t.includes('event: task\n') && t.endsWith('\n\n'), 'broadcast');
      assert.deepEqual(parseEvents(s.text()), [{ event: 'task', data: { n: 42 } }]);
    }
    for (const ac of controllers) ac.abort();
    await waitFor(() => hub.size() === 0, 'all clients removed', 3000);
  } finally {
    hub.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('broadcasting many events to a disconnected socket never throws', { timeout: 5000 }, async () => {
  const hub = createHub();
  const server = await startServer(hub);
  const port = server.address().port;
  try {
    const ac = new AbortController();
    const s = await openStream(port, { signal: ac.signal });
    await s.until((t) => t.includes('retry'), 'connected');
    ac.abort();
    await waitFor(() => hub.size() === 0, 'client removed', 2000);
    assert.doesNotThrow(() => {
      for (let i = 0; i < 200; i++) hub.broadcast('task', { i, pad: 'x'.repeat(1000) });
    });
    assert.equal(hub.size(), 0);
  } finally {
    hub.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('add() after close() does not leave a silent stream open', { timeout: 5000, todo: 'BUG: src/sse.mjs:40 add() after close() keeps the response open with no heartbeat' }, async () => {
  const hub = createHub({ heartbeatMs: 20 });
  hub.close();
  const server = await startServer(hub);
  let stream;
  try {
    stream = await openStream(server.address().port);
    const eof = (async () => {
      for (;;) {
        const { done } = await stream.reader.read();
        if (done) return true;
      }
    })();
    const ended = await Promise.race([
      eof,
      new Promise((r) => setTimeout(() => r(false), 300)),
    ]);
    assert.equal(ended, true, 'stream should end once the hub is closed');
  } finally {
    await stream?.reader.cancel().catch(() => {});
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
