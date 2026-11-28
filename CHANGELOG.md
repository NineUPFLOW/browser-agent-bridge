# Changelog

## 2.1.0

Protocol and tooling for external agents; nothing in the browser changes
behaviour for the panel.

* **Protocol v1.0** documented in `PROTOCOL.md`: caller-chosen ids, version
  negotiation, timeouts, cancellation, structured errors, capability discovery.
* `GET /v1/capabilities`, `POST /v1/cancel`, and the `{id, success, result,
  error}` envelope on `/v1/tool`. Legacy `{name, args}` still accepted.
* **Policy engine** in the service worker: per-tool, per-category and per-host
  rules with `allow` / `ask` / `deny`, checked before anything reaches the page.
  `blockedHosts` checked first.
* **Per-tab locks**: mutating tools serialise per tab, so two actions cannot
  interleave in one page.
* **Cancellation** end to end: bridge, extension and SDK (`AbortSignal`).
* **`page_diff`** tool: what appeared, what disappeared, URL/title changes,
  with a per-tab snapshot cache that expires after 30 minutes and is dropped
  when the tab closes.
* **Client SDK** (`sdk/browser-agent-client.mjs`) and **`agent-browser` CLI**
  with `status`, `tabs`, `page`, `click`, `type`, `nav`, `shot`, `wait`, `eval`,
  `batch`, `call`, `doctor`.
* **Repository hygiene**: `npm run lint` (secrets, manifest, contract parity,
  launcher bytes, required docs, history scan), `npm run typecheck`,
  `LICENSE`, `SECURITY.md`, `ARCHITECTURE.md`, `PROTOCOL.md`, `API.md`,
  `DEVELOPMENT.md`, `TESTING.md`, `TROUBLESHOOTING.md`, `CONTRIBUTING.md`,
  `CODE_OF_CONDUCT.md`, `.env.example`, CI with a `gitleaks` job.

## 2.0.0

* Browser-only edition: the extension is the runtime, no Node, no server, no
  token. One archive, `browser-agent-<version>.zip`.
* Panel reports its own state («работаю в браузере» / «нужно разрешение»),
  offers the optional `debugger` permission, shows approval cards inline, and has
  a «без подтверждений» switch.

## 1.1.7

* `start.bat` / `start-cloud.bat` are ASCII with CRLF; `cmd.exe` had been
  mangling a UTF-8 file with Russian text into eight bogus commands.
* Launcher test checks bytes, labels and referenced files.

## 1.1.6

* UTF-8 console, in-page panel stops linking a pairing page, token fetched by
  the extension itself.

## 1.1.5

* Portable Node download for machines without Node.

## 1.1.4

* Panel watches agent chats and executes tool blocks automatically.

## 1.1.3 … 1.0.0

* Earlier work: 35 tools over MCP/HTTP/WebSocket, chat panel, page extraction,
  accessibility tree, screenshots, tab management, reconnect and keep-alive.
