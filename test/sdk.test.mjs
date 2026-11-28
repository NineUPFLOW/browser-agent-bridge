/**
 * The client SDK against a live bridge and a stand-in extension: this is the
 * contract an external agent actually programs against — no browser needed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startBridge } from '../bridge/server.mjs';
import { BrowserAgentClient, BrowserAgentError } from '../sdk/browser-agent-client.mjs';

const TOKEN = 'runtime-token-for-tests';

async function withBridge(fn, handlers = {}) {
  const bridge = await startBridge({ port: 0, host: '127.0.0.1', token: TOKEN });
  const ws = new WebSocket(`${bridge.wsUrl}?token=${encodeURIComponent(TOKEN)}`);
  await new Promise((resolve) => ws.addEventListener('open', resolve));
  ws.send(JSON.stringify({ type: 'hello', version: 'test', agent: 'fake-extension' }));
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== 'tool') return;
    if (handlers[msg.name] === 'hang') return; // deliberately never answers
    const answer = { ok: true, echo: msg.args, tool: msg.name };
    ws.send(JSON.stringify({ id: msg.id, type: 'result', ok: true, result: answer }));
  });

  const client = new BrowserAgentClient({ url: bridge.url, token: TOKEN });
  try {
    return await fn(client, { bridge, ws });
  } finally {
    ws.close();
    await bridge.close();
  }
}

test('connect negotiates the protocol and lists tools', async () => {
  await withBridge(async (client) => {
    const caps = await client.connect();
    assert.equal(caps.protocolVersion, '1.0');
    assert.ok(caps.tools.includes('read_page'));
    assert.ok(caps.tools.includes('page_diff'));
    assert.equal(caps.features.cancel, true);
  });
});

test('every call carries an id and comes back in the documented envelope', async () => {
  await withBridge(async (client, { bridge }) => {
    await client.connect();
    const res = await client.getPage({ maxChars: 100 });
    assert.equal(res.tool, 'read_page');
    assert.equal(res.echo.maxChars, 100);

    const raw = await fetch(bridge.url + '/v1/tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify({ id: 'caller-chosen-id', action: 'tabs_context', params: {} })
    });
    const body = await raw.json();
    assert.equal(body.id, 'caller-chosen-id');
    assert.equal(body.success, true);
    assert.equal(body.protocolVersion, '1.0');
    assert.equal(body.error, null);
  });
});

test('an unknown tool is a structured error, not a crash', async () => {
  await withBridge(async (client) => {
    await client.connect();
    await assert.rejects(
      () => client.call('no_such_tool', {}),
      (err) => err instanceof BrowserAgentError && err.code === 'UNKNOWN_TOOL'
    );
  });
});

test('cancel stops a request the caller no longer wants', async () => {
  await withBridge(async (client, { bridge }) => {
    await client.connect();
    const call = fetch(bridge.url + '/v1/tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify({ id: 'slow-one', action: 'read_page', params: {} })
    }).catch(() => null);

    // the POST may still be in the event loop: give the bridge a moment
    await new Promise((r) => setTimeout(r, 50));
    const cancel = await fetch(bridge.url + '/v1/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify({ id: 'slow-one' })
    });
    const body = await cancel.json();
    assert.equal(body.success, true);
    const response = await call;
    if (response) assert.ok(response.status >= 400);
  }, { read_page: 'hang' });
});

test('events arrive over server-sent events', async () => {
  await withBridge(async (client) => {
    await client.connect();
    const seen = [];
    const stop = client.subscribeEvents();
    client.on('hello', (payload) => seen.push(payload));
    for (let i = 0; i < 50 && seen.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    stop();
    assert.equal(seen.length, 1);
    assert.equal(typeof seen[0].connected, 'boolean');
  });
});

test('two agents get separate sessions and neither can drop the other by accident', async () => {
  await withBridge(async (client, { bridge }) => {
    await client.connect();
    const create = async (agentId) => {
      const res = await fetch(bridge.url + '/v1/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
        body: JSON.stringify({ agentId, capabilities: ['read_page'] })
      });
      return (await res.json()).session;
    };

    const a = await create('agent-a');
    const b = await create('agent-b');
    assert.notEqual(a.sessionId, b.sessionId);
    assert.equal(a.agentId, 'agent-a');

    const list = await (await fetch(bridge.url + '/v1/sessions', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    })).json();
    assert.equal(list.sessions.length, 2);

    const drop = await fetch(`${bridge.url}/v1/sessions?sessionId=${a.sessionId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + TOKEN }
    });
    assert.equal(drop.status, 200);

    const after = await (await fetch(bridge.url + '/v1/sessions', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    })).json();
    assert.deepEqual(after.sessions.map((s) => s.sessionId), [b.sessionId]);
  });
});

test('a session id keeps its own activity fresh', async () => {
  await withBridge(async (client, { bridge }) => {
    await client.connect();
    const created = await (await fetch(bridge.url + '/v1/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify({ agentId: 'toucher' })
    })).json();

    await fetch(bridge.url + '/v1/tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify({ id: 's1', action: 'status', params: {}, sessionId: created.session.sessionId })
    });

    const list = await (await fetch(bridge.url + '/v1/sessions', {
      headers: { Authorization: 'Bearer ' + TOKEN }
    })).json();
    const mine = list.sessions.find((s) => s.sessionId === created.session.sessionId);
    assert.ok(mine.lastActivity >= created.session.createdAt);
  });
});
