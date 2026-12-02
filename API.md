# API reference

Three ways in, one contract. The tool list lives in `bridge/lib/tools.mjs` and is
served at `GET /v1/tools` and `GET /v1/capabilities`; this document covers the
client-facing surfaces.

## Tool groups

| Group | Tools |
| --- | --- |
| tabs | `tabs_context`, `tabs_list`, `tab_open` (`split: true` — параллельный просмотр с текущей вкладкой, `window: true` — параллельное окно), `tab_close`, `tab_activate`, `tab_group` |
| navigation | `navigate` (also `back`, `forward`, `reload`) |
| reading | `read_page`, `get_page_text`, `find`, `page_diff`, `read_console_messages`, `read_network_requests`, `screenshot`, `zoom` |
| actions | `click`, `type`, `press_key`, `select_option`, `hover`, `scroll`, `form_input`, `upload_file`, `computer`, `browser_batch` |
| waiting | `wait_for` (`element`, `text`, `url`, `navigation`, `change`) |
| system | `status`, `downloads`, `notify`, `resize_window`, `eval` |
| recording | `record` (`start`, `stop`, `status`) — GIF-сессия действий в «Загрузки» |

`read_page` narrowing: `filter: "interactive"` (buttons, links, fields only),
`filter: "текст"` (lines containing the text plus their ancestors),
`ref_id: "ref_N"` (subtree of an element; a heading expands to its section),
`depth`, `format: "markdown"`. All tools accept `tabId` to target a specific
tab instead of the active one.

### Tool annotations

Every tool carries the four MCP hints, in `tools/list`, in `GET /v1/tools` and in
the extension's own catalog, so a host can warn before a call without parsing
descriptions:

| Hint | Meaning here |
| --- | --- |
| `readOnlyHint` | touches nothing: reading, listing, screenshots, downloads list |
| `destructiveHint` | can submit a form, buy, close a tab or run code |
| `idempotentHint` | repeating it leaves the page where it was |
| `openWorldHint` | always `true`: the page is whatever the user has open |

Classification lives in `bridge/lib/tools.mjs` as three sets — read-only, safe
writes (`scroll`, `hover`, `wait_for`, `resize_window`, tab switching, `notify`,
`page_diff`), destructive. A tool missing from all three fails the test suite,
so a new tool cannot ship unclassified.

## SDK

```js
import { BrowserAgentClient } from './sdk/browser-agent-client.mjs';

const client = new BrowserAgentClient();   // url/token from env or bridge/.token
const caps = await client.connect();       // throws PROTOCOL_MISMATCH if too old

const page = await client.getPage({ maxChars: 6000 });
await client.click({ ref: 'ref_12' });
await client.type({ ref: 'ref_4', text: 'ноутбук' });
await client.pressKey('Enter');
await client.waitForText({ text: 'Найдено', timeoutMs: 5000 });
const shot = await client.screenshot({ fullPage: true });
await client.disconnect();
```

| Method | Tool |
| --- | --- |
| `connect()` / `disconnect()` | `/v1/capabilities` |
| `call(action, params, {timeoutMs, signal})` | `/v1/tool` |
| `status()`, `getTabs()`, `getActiveTab()` | `status`, `tabs_context` |
| `getPage()`, `getDOM()`, `getAccessibilityTree()`, `getInteractiveElements()` | `read_page`, `get_page_text` |
| `getPageDiff()` | `page_diff` |
| `navigate/goBack/goForward/reload` | `navigate` |
| `openTab/closeTab/switchTab` | `tab_*` |
| `click/doubleClick/hover/focus/type/clear/pressKey/selectOption/check/uncheck/submit/scroll` | action tools |
| `screenshot()`, `evaluate()`, `batch()` | `screenshot`, `eval`, `browser_batch` |
| `waitForElement/Text/Url/Navigation/DomChange` | `wait_for` |
| `on(event, fn)`, `subscribeEvents()` | `/v1/events` |

Errors are `BrowserAgentError` with `.code`, `.id`, `.status`.

Sessions (optional, for bookkeeping when several agents share one bridge) are
plain HTTP: `POST /v1/session`, `GET /v1/sessions`, `DELETE /v1/sessions?sessionId=…`.
They do not partition permissions — see `PROTOCOL.md`.

## CLI

```bash
npm run cli -- status
npm run cli -- tabs
npm run cli -- page --filter interactive --max-chars 4000
npm run cli -- click --ref ref_12
npm run cli -- type --ref ref_4 --text "ноутбук" --submit
npm run cli -- nav --url https://example.com
npm run cli -- shot --out page.png --full
npm run cli -- wait --text "Готово" --timeout 8000
npm run cli -- eval --code "document.title"
npm run cli -- call read_page '{"maxChars":2000}'
npm run cli -- doctor
```

Exit codes: `0` ok, `1` tool error, `2` bad usage, `3` bridge unreachable.
Installed as a binary it is just `agent-browser <command>`.

## HTTP

```bash
curl -s http://127.0.0.1:8765/v1/capabilities -H "Authorization: Bearer $TOKEN"
curl -s http://127.0.0.1:8765/v1/tool -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"id":"1","action":"read_page","params":{"maxChars":2000}}'
curl -N http://127.0.0.1:8765/v1/events -H "Authorization: Bearer $TOKEN"
```

`$TOKEN` is the contents of `bridge/.token` (or `BROWSER_AGENT_TOKEN`).

## MCP

```jsonc
{
  "mcpServers": {
    "browser": { "command": "node", "args": ["/path/to/browser-agent-bridge/bridge/mcp.mjs"] }
  }
}
```

`npm run agent` writes this into VS Code or Claude Code config for you.

## Native messaging

`native/host.mjs` speaks the same protocol over stdio with Chrome's 4-byte
length framing. `npm run native:install` registers it (Windows) so an agent can
talk to the extension without any listening socket at all.
