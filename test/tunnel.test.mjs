/**
 * A tunnel is only useful if we can read the address it prints, and a public
 * endpoint must never be exposed by accident — so both halves are tested.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTunnelUrl } from '../bridge/lib/tunnel.mjs';
import { startBridge } from '../bridge/server.mjs';

const TOKEN = 'tunnel-test-token';

test('the public address is picked out of real tunnel output', () => {
  assert.equal(parseTunnelUrl('https://abc-1.cloudpub.ru'), 'https://abc-1.cloudpub.ru');
  assert.equal(parseTunnelUrl('t=2026-11-28 lvl=info msg="started tunnel" url=https://1a2b.ngrok-free.app'), 'https://1a2b.ngrok-free.app');
  assert.equal(parseTunnelUrl('your url is: https://quiet-panda-42.loca.lt'), 'https://quiet-panda-42.loca.lt');
  assert.equal(parseTunnelUrl('https://example.com/'), 'https://example.com');
});

test('local addresses are never mistaken for a public one', () => {
  assert.equal(parseTunnelUrl('listening on http://localhost:8765'), '');
  assert.equal(parseTunnelUrl('http://127.0.0.1:8765/mcp'), '');
  assert.equal(parseTunnelUrl(''), '');
  assert.equal(parseTunnelUrl('no url here'), '');
});

test('the connector link carries the token but the bridge stays local by default', async () => {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  try {
    const res = await fetch(`${bridge.url}/v1/connector`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.public, false, 'no tunnel unless asked for');
    assert.ok(data.url.startsWith('http://127.0.0.1:'));
    assert.ok(data.url.endsWith('/mcp?token=' + encodeURIComponent(TOKEN)));

    const anonymous = await fetch(`${bridge.url}/v1/connector`);
    assert.equal(anonymous.status, 401);
  } finally {
    await bridge.close();
  }
});
