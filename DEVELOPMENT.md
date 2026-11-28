# Development

## Requirements

* Node.js 22 or newer. The bridge itself is plain ESM, but the tests (and any
  Node-side client) use the global `WebSocket`, which Node has only from 22.
  No global packages, no TypeScript build step, no bundler: the extension is
  loaded exactly as it sits in `extension/`.
* Chrome 116+ (the service worker uses `chrome.sidePanel` and `chrome.debugger`).

## First run

```bash
git clone <repo> && cd browser-agent-bridge
npm install                 # only devDependency: jsdom, for the DOM tests
npm run bridge              # starts 127.0.0.1:8765, prints the token
```

Then load the extension: `chrome://extensions` → developer mode → load unpacked
→ `extension/`. The extension finds the bridge by itself (`/pair/token`), so no
copy-paste is needed. If you want to inspect traffic, open
`http://127.0.0.1:8765/`.

## Layout

```
extension/     the browser side, loaded as-is
bridge/        local server, MCP adapter, CLI, WS implementation
sdk/           client library
bin/           agent-browser executable
native/        native messaging host
scripts/       packaging, installers, lint, typecheck, doctor
test/          node:test suites (jsdom + real bridge over localhost)
```

## The contract is the source of truth

`bridge/lib/tools.mjs` defines every tool: name, description, JSON Schema. The
extension implements handlers with matching names, and `npm run lint` fails if a
contract name has no handler. Add a tool in one place, then the other:

1. definition in `bridge/lib/tools.mjs`
2. handler in `extension/src/background.js` (`HANDLERS`)
3. a test that exercises the handler through the websocket

## Working on the extension

The service worker is reloaded from `chrome://extensions` (↻). Content scripts
are injected into already-open tabs on the next `read_page`, so a reload is
enough; no need to close tabs.

`chrome://extensions` → "Service worker" opens a console with the worker logs,
including policy decisions and tool timings.

## Style

* Plain ESM, no frameworks. Comments explain *why*, never *what*.
* Errors are `ToolError(code, message)` — codes are part of the protocol.
* Anything user-visible goes through `pushState()`, so the panel always agrees
  with the worker.
* Never log a value that could be a credential: passwords, tokens, cookies,
  authorization headers. `preview()` in the worker already truncates.

## Before pushing

```bash
npm run typecheck   # every file parses, every relative import resolves
npm run lint        # secrets, manifest, contract, launchers, docs, history
npm test            # 150+ tests, no network, no Chrome needed
```

## Windows launchers

`start.bat` must stay **ASCII with CRLF**. `cmd.exe` parses batch files as bytes;
a UTF-8 Russian comment turns the tail of a word into a command. The lint step
checks both, and `.gitattributes` pins the line endings.
