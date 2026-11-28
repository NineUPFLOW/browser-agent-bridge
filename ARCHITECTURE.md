# Architecture

```
   agent (chat model, script, CLI, MCP client)
              │
              │  Local Agent Protocol  (PROTOCOL.md)
              ▼
   transport: HTTP + SSE + WebSocket + MCP stdio + native messaging
              │
              ▼
   bridge/server.mjs           127.0.0.1 only, token in bridge/.token
              │  WebSocket, extension dials out
              ▼
   extension service worker    policy → approvals → handlers
              │  chrome.debugger / chrome.tabs / chrome.scripting
              ▼
   content script (isolated world)   extractor + actor + waiters
              │
              ▼
             page
```

## Components

| File | Responsibility |
| --- | --- |
| `bridge/server.mjs` | HTTP API, SSE events, WebSocket hub for extensions, static UI |
| `bridge/lib/tools.mjs` | the tool contract: names, descriptions, JSON Schemas (single source of truth) |
| `bridge/lib/token.mjs` | runtime token: env → `bridge/.token` → generate |
| `bridge/lib/ws.mjs` | minimal RFC 6455 server, no dependencies |
| `bridge/mcp.mjs` | MCP adapter over stdio; thin wrapper around the same contract |
| `bridge/cli.mjs`, `bin/agent-browser.mjs` | command line for agents that only have a shell |
| `sdk/browser-agent-client.mjs` | client SDK: connect, call, cancel, events |
| `native/host.mjs` | native messaging adapter: same protocol over stdio |
| `extension/src/background.js` | tool handlers, policy engine, tab locks, snapshots |
| `extension/src/content.js` | ref table, clicks, typing, waits, in-page events |
| `extension/src/extract.js` | compact/full page representation, accessibility tree |
| `extension/src/chatpanel.js` | in-page panel that executes tool blocks from any chat |

## Why the extension dials out

A browser cannot accept inbound connections. The bridge therefore listens and
the extension connects to it, which also means no port forwarding and no
firewall rule. The direction is reversed, the trust is not: the bridge still
requires the token on every request and every socket.

## Request lifecycle

1. Client sends `{id, action, params, timeoutMs}` to `/v1/tool`.
2. Bridge validates the name against the contract, checks the token, forwards
   `{id, type: 'tool', name, args}` over the extension socket.
3. Service worker resolves the policy for the tool, the category and the host.
   `deny` → error. `ask` → approval card, and the action waits.
4. Mutating tools take a per-tab lock, so two actions in one tab serialise.
5. The handler runs: `chrome.debugger` for real input, `chrome.tabs` for tab
   work, or a message to the content script.
6. The answer goes back the same path as `{id, type: 'result', ok, result|error}`.
7. If the caller cancels, `/v1/cancel` rejects the pending promise and tells the
   extension to stop waiting. A CDP call already in flight still finishes; the
   response says so instead of pretending otherwise.

## State

| Where | What | Lifetime |
| --- | --- | --- |
| content script | `ref_N` → element (WeakRef) | document |
| service worker | `snapshots` (per tab), `locks`, `cancelled` ids | tab / call |
| extension storage | settings, policy | until changed |
| bridge | pending calls, SSE subscribers, token | process |

The service worker can be killed at any time by Chrome. Everything that matters
is in `chrome.storage`; in-memory tables are rebuilt from a fresh `read_page`,
and refs that no longer resolve return `STALE_REF` so the caller re-reads.

## Failure modes that are handled

| Situation | Result |
| --- | --- |
| extension not connected | `NO_EXTENSION` 503, retried by the client |
| worker restarted mid-call | `BRIDGE_DISCONNECTED`, caller retries |
| tab closed during a call | `TAB_NOT_FOUND`, error names the tab |
| element disappeared | `STALE_REF`, message says to run `read_page` again |
| navigation during a click | the click answers with `navigated: true` |
| approval ignored | `APPROVAL_TIMEOUT` after 120 s |
| policy denies | `POLICY_DENIED`, nothing reaches the page |
| caller cancels | `CANCELLED` |
