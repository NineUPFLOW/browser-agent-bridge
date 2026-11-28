# Testing

```bash
npm test          # everything below
npm run test:e2e  # same suites, kept as an alias for CI muscle memory
npm run doctor    # against a running bridge, checks the live stack
```

## Layers

| Suite | What it proves | How |
| --- | --- | --- |
| `worker.test.mjs` | every tool handler, approval gate, reconnect, keep-alive | real `background.js` in a VM with a mocked `chrome` API |
| `policy.test.mjs` | allow/ask/deny precedence, blocked hosts, per-tab serialisation, cancellation, page diff | same VM, calls sent over the fake websocket |
| `content.test.mjs` | ref assignment, click/type paths, waits | jsdom page + the real content script |
| `extract.test.mjs` | compact/full/markdown extraction, shadow DOM, frames, disabled/hidden elements | jsdom fixtures |
| `chatpanel.test.mjs`, `chatpanel-auto.test.mjs` | in-page panel: tool blocks, auto-run, approvals, permissions | jsdom + shadow DOM |
| `bridge.test.mjs` | HTTP API, auth, MCP handshake, SSE, static UI | real bridge on `127.0.0.1:0`, stand-in extension |
| `sdk.test.mjs` | protocol envelope, ids, cancel, events | SDK against the real bridge |
| `cli.test.mjs` | `agent-browser` commands and exit codes | spawns the CLI against the real bridge |
| `contract.test.mjs` | contract ↔ MCP JSON, schema sanity | pure functions |
| `launchers.test.mjs`, `pack-browser.test.mjs` | `.bat` bytes, archive contents | file bytes |
| `tunnel.test.mjs`, `update.test.mjs` | tunnel URL parsing, self-update | unit |

## What is real and what is mocked

* Real: the service worker code, the content script, the extractor, the bridge,
  the WebSocket implementation, the SDK, the CLI.
* Mocked: `chrome.*` APIs (jsdom has no Chrome), and the HTTP pages the tests
  point at.

There is no Puppeteer suite in CI: downloading Chromium made the pipeline slow and
flaky, and the layer that breaks is almost always the protocol or the extractor,
both of which the current suites cover. `npm run doctor` is the live check for a
real browser; run it after `npm run bridge` with the extension loaded.

## Conventions

* A test asserts what the code *asks the browser for*, not what Chrome does.
* Every bug found by hand gets a test that fails without the fix.
* No sleeps longer than a few hundred milliseconds; use `waitFor`.
* No network in tests except `127.0.0.1`.

## Adding a tool

Definition in `bridge/lib/tools.mjs`, handler in `background.js`, then a test in
`worker.test.mjs` (behaviour) and, if it touches the page, `policy.test.mjs`
(policy and locking).
