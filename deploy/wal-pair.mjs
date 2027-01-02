// Validate both directions from current PostgreSQL 16 observations. Replication
// health is independent of write authority: this code never promotes a node.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export function checkPair(left, right, expected, now = Date.now()) {
  const { name, primary, standby, forward, reverse, tables, nonce } = expected;
  assert.match(nonce, /^[a-f0-9]{32}$/);
  assert.match(primary, /^[1-9]\d+$/);
  assert.match(standby, /^[1-9]\d+$/);
  assert.notEqual(primary, standby);
  assert.notEqual(forward, reverse);
  assert(Number.isSafeInteger(tables) && tables > 0);
  for (const [node, system, outgoing, incoming] of [
    [left, primary, forward, reverse],
    [right, standby, reverse, forward],
  ]) {
    assert.equal(node.database, name);
    assert.equal(node.system, system);
    assert.equal(node.level, 'logical');
    assert.equal(node.appWriters, 0, 'Writer is not isolated');
    assert(
      Number.isSafeInteger(node.at) && node.at <= now + 5000 && node.at >= now - 90000,
      'Stale observation',
    );
    assert.equal(node.publication, outgoing);
    assert.equal(node.subscription, incoming);
    assert.equal(node.origin, 'none');
    assert.equal(node.slot, outgoing);
    assert.equal(node.active, true);
    assert.equal(node.enabled, true);
    assert.equal(node.healthy, true);
    assert.equal(node.errors, 0);
    assert.equal(node.ready, tables);
    assert.equal(node.total, tables);
    assert.equal(node.published, tables);
    assert.equal(node.identities, tables);
    assert.equal(node.lag, '0');
    assert.equal(node.sent, nonce);
    assert.equal(node.received, nonce);
    assert.match(node.manifest, /^[a-f0-9]{64}$/);
  }
  assert.equal(left.manifest, right.manifest, 'Publication coverage mismatch');
  return {
    name,
    tables,
    replicated: true,
    writeAuthorized: false,
    proof: createHash('sha256')
      .update(JSON.stringify([left, right]))
      .digest('hex'),
  };
}
