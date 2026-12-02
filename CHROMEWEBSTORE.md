# Chrome Web Store Listing — Browser Agent — браузер из любого чата

> Last Updated: 2026-11-28

## Store Listing

**Extension Name** [REQUIRED]
Browser Agent — браузер из любого чата

**Short Description** [REQUIRED]
Дайте ИИ-задачу в чате — расширение само читает страницы, кликает, вводит и возвращает результат в чат.

**Detailed Description** [REQUIRED]
Browser Agent превращает любой ИИ-чат в агента, который реально управляет вашим браузером: читает страницы, кликает, печатает, скроллит, делает скриншоты и возвращает результат в чат.

Ключевые возможности.
Боковая панель в стиле Claude: выберите вкладку «Мозг» (чат) и «Цель», опишите задачу — цикл выполнения идёт сам, до 20 шагов.
Плашка прямо в чате: расширение читает инструментальные блоки из ответа модели и выполняет их на целевой вкладке.
48 инструментов: чтение страницы, клики, ввод текста, формы, скриншоты, вкладки, ожидание элементов, журналы консоли и сети.
Панель подтверждения: опасные действия можно поставить в режим «спрашивать» — каждое ждёт вашего клика.
Ничего не уходит в облако: всё работает внутри Chrome, транспорт живёт на 127.0.0.1.

Как пользоваться.
Установите расширение (chrome://extensions → «Режим разработчика» → «Загрузить распакованное»).
Откройте любой ИИ-чат — вкладка станет «мозгом».
Нажмите на иконку расширения, в боковой панели выберите «Мозг» и «Цель», напишите задачу и отправьте.
Следите за ходом в панели: статус, круги цикла, подтверждения.

Приватность и разрешения.
Данные страниц никуда не отправляются и не продаются: обработка идёт локально в вашем браузере.
Разрешение «debugger» нужно для настоящих событий мыши и клавиатуры, полных скриншотов и инструментов выполнения кода — без него клики работали бы только синтетически.
Полный список разрешений с обоснованиями — в разделе Permissions Justification ниже.

Поддержка: GitHub Issues репозитория NineUPFLOW/browser-agent-bridge.

**Category** [REQUIRED]
Developer Tools

**Single Purpose** [REQUIRED]
Управляет одним браузером по задаче из ИИ-чата: читает страницы, выполняет действия и возвращает результаты в чат.

**Primary Language** [REQUIRED]
Russian

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon [REQUIRED] | 128×128 PNG | ✅ Ready | extension/icons/icon128.png |
| Screenshot 1 [REQUIRED] | 1280×800 or 640×400 | ⬜ Not created | |
| Screenshot 2 [RECOMMENDED] | 1280×800 or 640×400 | ⬜ Not created | |
| Screenshot 3 [RECOMMENDED] | 1280×800 or 640×400 | ⬜ Not created | |
| Screenshot 4 | 1280×800 or 640×400 | ⬜ Not created | |
| Screenshot 5 | 1280×800 or 640×400 | ⬜ Not created | |
| Small Promo Tile [RECOMMENDED] | 440×280 | ⬜ Not created | |
| Marquee Promo Tile | 1400×560 | ⬜ Not created | |

### Screenshot Notes
- Shot 1: side panel with «Мозг»/«Цель» pickers and a running task (round counter visible).
- Shot 2: the in-chat widget on a supported chat site with a status dot and an executed tool line.
- Shot 3: confirmation card (policy «ask») over a real page action.
- Shot 4 (optional): options page with the tool policy table.

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `tabs` | permissions | The task panel must list open tabs, show their titles/URLs, switch to the chosen target tab, and close tabs created during a task. |
| `tabGroups` | permissions | Groups task-related tabs so users can see which tabs belong to the current run (the `tab_group` tool). |
| `scripting` | permissions | Injects the chat-widget extractor into already-open chat tabs and their frames so the panel works without a page reload. |
| `storage` | permissions | Persists the user's settings, tool policy (allow/ask/deny), bridge pairing token, and task history locally. |
| `downloads` | permissions | Saves files produced by tools (screenshots, exported pages) and detects when a download finishes. |
| `notifications` | permissions | Asks for confirmation of a pending tool action when the side panel has been closed, so long tasks never stall silently. |
| `sidePanel` | permissions | The main UI: a Claude-style side panel where the user picks the brain/target tabs and runs a task. |
| `alarms` | permissions | Wakes the service worker during long-running tasks and detaches stale debugging sessions so the browser is never left controlled. |
| `debugger` | permissions | Required for real mouse/keyboard events, full-page screenshots, file inputs, and executing page-side tool calls over the DevTools protocol. Chrome does not accept `debugger` in `optional_permissions`, so it is declared as required. |
| `<all_urls>` | host_permissions | The extension acts on whichever page the user designates as the target of the task — any site, not a fixed list. |
| `http://127.0.0.1/*`, `http://localhost/*` | host_permissions (externally_connectable) | Pairs only with the local bridge on this machine so CLI/SDK/MCP clients can talk to the extension; no remote host can connect. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** No

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

<!-- Data handling notes for reviewers: page content read by tools stays in the
     browser and is shown to the user's own AI chat tab; the only network
     endpoints are the user's own chat sites and 127.0.0.1 (local bridge). -->

## Privacy Policy

**Privacy Policy URL** [REQUIRED]
<!-- TODO(publish): host a privacy policy (GitHub Pages of the repo) before submitting. -->

## Distribution

**Visibility**: Public
**Regions**: All regions

## Developer Info

**Publisher Name** [REQUIRED]
NineUPFLOW

**Contact Email** [REQUIRED]
<!-- TODO(publish): fill before submission. -->

**Support URL / Email** [RECOMMENDED]
https://github.com/NineUPFLOW/browser-agent-bridge/issues

**Homepage URL** [RECOMMENDED]
https://github.com/NineUPFLOW/browser-agent-bridge

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 2.8.2 | 2026-12-02 | Reproducible archive: the zip timestamp comes from the commit, so anyone can rebuild the release and get the same sha256; server.json metadata corrected; the tool catalog is 48 tools, every one carrying all four MCP annotations. | Draft |
| 2.8.1 | 2026-12-02 | Every tool carries `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`, and every tool is named in a test, so the catalog cannot drift unnoticed. | Draft |
| 2.8.0 | 2026-11-30 | Autonomous connect on the first message; bar glued to the chat input; tool calls and results fold into chips; work tab opens in split view beside the chat; redesigned side panel; fixes for Arena (reversed DOM, A/B votes), ProseMirror editors, stale answers on reload, screenshots pasted into chats. | Draft |
| 2.3.0 | 2026-11-29 | Tool blocks run only once the answer is finished and never twice; only the latest assistant answer is read; results come back whole as valid JSON; pairing is limited to a loopback bridge. | Draft |
| 2.2.3 | 2026-11-28 | Tool calls are also recognized as naked `{"tool":…}` JSON with no code fence (models that skip fences, chats that render code without `<pre>`); echoed results are never re-executed. | Draft |
| 2.2.2 | 2026-11-28 | In-chat tool blocks are recognized even when the chat strips the fence language (Gemini's «Фрагмент кода»), so calls execute instead of the model inventing results. | Draft |
| 2.2.1 | 2026-11-28 | `debugger` moved to required permissions: Chrome silently ignores it in `optional_permissions` and rejects every runtime request, so the grant button never worked. | Draft |
| 2.2.0 | 2026-11-28 | Claude-style side panel with Мозг/Цель pickers and the ≤20-round task engine; in-chat widget; OH_HIGHLIGHT/OH_SCROLL; release automation. | Draft |

## Review Notes

### Known Issues / Limitations
- The extension is distributed as an unpacked/GitHub zip first; CWS submission is a future step (privacy policy URL and contact email still pending).
- `debugger` shows Chrome's standard "control this software" warning at install; this is intentional and required for the tool set to function.

### Rejection History
<!-- none yet -->
