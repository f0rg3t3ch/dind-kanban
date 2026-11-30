// Server-Sent Events hub for node:http responses.
// Clients are plain ServerResponse objects; the hub writes frames to them and
// drops any client whose connection has gone away or whose write fails.

const HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

const frame = (type, data) =>
  `event: ${type}\ndata: ${JSON.stringify(data) ?? 'null'}\n\n`;

export function createHub({ heartbeatMs = 15000 } = {}) {
  const clients = new Set();

  // Write to one client. Returns false (and the caller drops it) when the
  // response is finished, destroyed, or the write throws.
  function write(res, chunk) {
    if (res.writableEnded || res.destroyed) return false;
    try {
      res.write(chunk);
      return true;
    } catch {
      return false;
    }
  }

  function sendAll(chunk) {
    for (const res of clients) {
      if (!write(res, chunk)) clients.delete(res);
    }
  }

  const timer = setInterval(() => sendAll(': ping\n\n'), heartbeatMs);
  timer.unref();
  let closed = false;

  return {
    add(req, res, initial) {
      if (closed) {
        // Hub is shut down: refuse the stream instead of leaving it open silently.
        if (!res.headersSent) res.writeHead(503, { 'content-type': 'text/plain', 'cache-control': 'no-cache' });
        res.end('hub closed\n');
        return;
      }
      res.writeHead(200, HEADERS);
      res.write('retry: 2000\n\n');
      if (initial) write(res, frame(initial.type, initial.data));
      clients.add(res);
      req.on('close', () => clients.delete(res));
    },

    broadcast(type, data) {
      sendAll(frame(type, data));
    },

    size() {
      return clients.size;
    },

    close() {
      closed = true;
      clearInterval(timer);
      for (const res of clients) {
        try {
          res.end();
        } catch {
          // already gone; nothing to do
        }
      }
      clients.clear();
    },
  };
}
