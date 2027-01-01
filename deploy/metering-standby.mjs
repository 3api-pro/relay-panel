// Attach before listening. Keep the gateway's own authentication and accounting code.
import assert from 'node:assert/strict';

export function fenceMetering(server, snapshotTime, ttlMs, now = Date.now) {
  assert(!server.listening && server.listenerCount('request') === 1);
  assert(Number.isSafeInteger(snapshotTime) && Number.isSafeInteger(ttlMs) && ttlMs > 0);
  for (const event of ['upgrade', 'connect', 'checkContinue', 'checkExpectation']) {
    assert.equal(server.listenerCount(event), 0);
  }
  const [handle] = server.listeners('request');
  server.removeListener('request', handle);
  server.on('request', function (req, res) {
    const age = now() - snapshotTime;
    const fresh = Number.isSafeInteger(age) && age >= 0 && age < ttlMs;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Metering-Mode', 'standby');
    res.setHeader('X-Snapshot-Time', String(snapshotTime));
    const read = req.method === 'GET' && !req.headers['transfer-encoding'] &&
      (!req.headers['content-length'] || req.headers['content-length'] === '0');
    if (read && (req.url === '/healthz' || (fresh && req.url.startsWith('/v1/usage?')))) {
      return handle.call(this, req, res);
    }
    res.writeHead(503, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ mode: 'standby', ready: false, writes: false, fresh }));
  });
  return server;
}
