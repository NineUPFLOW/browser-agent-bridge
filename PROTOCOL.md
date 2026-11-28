# Local Agent Protocol v1.0

One protocol, five transports. An agent should be able to move between them
without changing its code: only the framing differs.

| Transport | Where | Use when |
| --- | --- | --- |
| HTTP | `POST /v1/tool`, `/v1/capabilities`, `/v1/cancel` | simplest; works from any language |
| SSE | `GET /v1/events` | events without a socket |
| WebSocket | `GET /v1/agent` (upgrade) | long-lived, low latency |
| MCP stdio | `npm run mcp` | MCP-capable clients |
| Native messaging | `native/host.mjs` | no local HTTP at all |

## Request

```json
{
  "id": "req_01HX...",
  "protocolVersion": "1.0",
  "action": "browser.click",
  "params": { "ref": "ref_12", "tabId": 7 },
  "timeoutMs": 30000
}
```

* `id` — caller-chosen, unique for the duration of the call. Reusing an `id`
  that is already pending is an error; the bridge never merges two calls.
* `protocolVersion` — `MAJOR.MINOR`. A different major is refused with
  `PROTOCOL_MISMATCH`; a newer minor is accepted.
* `action` — a tool name from `GET /v1/capabilities`, either bare (`click`) or
  namespaced (`browser.click`); the namespace is stripped.
* `params` — tool arguments, validated against the JSON Schema in
  `bridge/lib/tools.mjs`.
* `timeoutMs` — optional. Default 90 s, maximum 300 s. The bridge answers
  `TIMEOUT` when it expires and stops waiting for the extension.

Legacy `{name, args}` is still accepted so older scripts keep working.

## Response — success

```json
{
  "id": "req_01HX...",
  "success": true,
  "protocolVersion": "1.0",
  "result": { "ok": true, "tabId": 7 },
  "error": null
}
```

## Response — failure

```json
{
  "id": "req_01HX...",
  "success": false,
  "protocolVersion": "1.0",
  "result": null,
  "error": { "code": "STALE_REF", "message": "Ссылка #ref_3 устарела…" }
}
```

HTTP status mirrors the error class: 4xx for the caller's mistake, 5xx for the
browser side, 499 for cancellation, 504 for timeout.

## Capability negotiation

`GET /v1/capabilities` (no tool call, still token-protected):

```json
{
  "ok": true,
  "protocolVersion": "1.0",
  "bridgeVersion": "2.1.0",
  "connected": true,
  "transports": ["http", "websocket", "sse", "mcp", "cli"],
  "features": { "cancel": true, "events": true, "batches": true, "safeMode": true, "timeout": true },
  "limits": { "maxToolTimeoutMs": 300000, "defaultToolTimeoutMs": 90000 },
  "tools": ["status", "tabs_context", "..."]
}
```

A client that requires a feature it does not see must say so and stop, not
degrade silently.

## Cancellation

```http
POST /v1/cancel  {"id": "req_01HX..."}
```

* `200 {success: true}` — the call was pending and is now rejected with
  `CANCELLED` (HTTP 499 to the original caller).
* `404 {success: false, error: {code: "NOT_PENDING"}}` — nothing to cancel; the
  call either finished already or never existed.

The extension is told to stop at its next tick. A CDP command already in flight
still completes — the protocol says so rather than pretending to undo it.

SDK clients get this for free: pass an `AbortSignal` to any call.

## Sessions

Several agents may use one bridge. A session is how each one is tracked:

```http
POST /v1/session   {"agentId": "my-agent", "capabilities": ["read_page", "click"]}
→ 201 {"session": {"sessionId": "...", "agentId": "my-agent", "capabilities": [...],
                    "createdAt": 1764..., "lastActivity": 1764...}}

GET    /v1/sessions              → all live sessions
DELETE /v1/sessions?sessionId=…  → drop one
```

* Sessions expire after 30 minutes without activity. Any call that carries
  `sessionId` refreshes it.
* `agent.connected` / `agent.disconnected` events fire on create and delete.
* What sessions are **not**: they do not partition policy or permissions. The
  policy table and the tab locks are global, because there is one browser and one
  user. Two agents on the same tab queue behind the same lock, and a `deny` rule
  applies to both. Do not treat a session as a sandbox.

## Events

`GET /v1/events` is a standard SSE stream:

```
event: hello
data: {"connected":true}

event: tab.created
data: {"tabId":9,"url":"https://example.com","title":"Example"}
```

Event names: `hello`, `tab.created`, `tab.updated`, `tab.closed`,
`tab.activated`, `page.loaded`, `page.navigationStarted`,
`page.navigationCompleted`, `dom.changed`, `element.appeared`,
`element.disappeared`, `agent.connected`, `agent.disconnected`, `error`.

`dom.changed`, `element.appeared` and `element.disappeared` are produced by the
content script only while something waits for them, so an idle tab costs nothing.

## Error codes

| Code | Class | Meaning |
| --- | --- | --- |
| `BAD_JSON` | client | body is not JSON |
| `UNKNOWN_TOOL` | client | no such tool in the contract |
| `INVALID_ARGS` | client | schema violation |
| `NO_EXTENSION` | browser | extension not connected |
| `NO_TARGET` | client | neither `ref` nor `selector` given |
| `NOT_FOUND` | client | selector matched nothing |
| `STALE_REF` | browser | element gone or document replaced — read the page again |
| `TAB_NOT_FOUND` | browser | tab closed or id wrong |
| `BLOCKED_HOST` | policy | host in `blockedHosts` |
| `POLICY_DENIED` | policy | policy said `deny` |
| `DENIED` | user | approval refused |
| `APPROVAL_TIMEOUT` | user | nobody answered in 120 s |
| `PAUSED` | user | the panel's stop button is on |
| `TIMEOUT` | browser | tool did not answer in `timeoutMs` |
| `CANCELLED` | client | caller cancelled |
| `UNSUPPORTED` | browser | e.g. closed shadow root, cross-origin frame |
| `PERMISSION_DENIED` | browser | Chrome refused (debugger not granted, no host access) |
| `TRANSPORT_ERROR` | transport | socket or HTTP failure |
| `BRIDGE_DISCONNECTED` | transport | extension socket dropped mid-call |
| `DOWNLOAD_TIMEOUT` | browser | download did not finish in time |

Codes are stable; messages are human text in Russian and may change.

## Batches

`browser_batch` takes `{actions: [{tool, args}, ...]}` and runs them in order,
stopping at the first error unless `continueOnError` is set. It is not a
transaction: a half-executed batch leaves the page half-changed, and the error
names the index that failed.

## Concurrency rules

* Read-only tools run in parallel.
* Mutating tools serialise **per tab**. Two clicks in tab 7 queue; a click in
  tab 7 and a click in tab 9 run at the same time.
* Navigation takes the same tab lock, so typing into a page that is navigating
  cannot interleave with the load.
* Different agents share the locks. Session identity does not grant priority.
