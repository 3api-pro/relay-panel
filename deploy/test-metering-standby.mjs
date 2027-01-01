import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fenceMetering } from './metering-standby.mjs';

let clock = 1000, calls = 0;
const server = createServer((req, res) => {
  calls++;
  res.writeHead(req.headers.authorization ? 200 : 401).end();
});
fenceMetering(server, 1000, 100, () => clock);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const base = 'http://127.0.0.1:' + server.address().port;
  const usage = '/v1/usage?keyRef=test';
  assert.equal((await fetch(base + usage)).status, 401);
  const headers = { authorization: 'Bearer test' };
  assert.equal((await fetch(base + usage, { headers })).status, 200);
  for (const [method, path] of [['POST','/v1/keys'], ['DELETE','/v1/keys/test'],
    ['POST','/v1/chat/completions'], ['GET','/readyz'], ['POST',usage], ['GET','//v1/usage?x']]) {
    assert.equal((await fetch(base + path, { method, headers })).status, 503);
  }
  for (clock of [999, 1100, NaN]) {
    assert.equal((await fetch(base + usage, { headers })).status, 503);
  }
  assert.equal(calls, 2);
  console.log('Standby metering authentication, freshness and write fencing PASS');
} finally {
  server.close();
}
