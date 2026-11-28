# Browser Agent Bridge

Расширение для Chrome в духе *Claude in Chrome* — но подключается к **любому** ИИ-агенту: MCP-клиенту
(Claude Desktop, Claude Code, Cursor, OpenHands), скрипту на Python/Node или агенту, который умеет
только запускать команды в терминале.

Агент читает дерево доступности страницы со ссылками `ref_12`, кликает по ним или по координатам,
заполняет формы, управляет вкладками, снимает скриншоты — всё в вашем настоящем Chrome, без облака.

**Ставится за пять минут:** [docs/INSTALL.md](docs/INSTALL.md) — пошагово, с проверкой
`npm run doctor` и таблицей «если не работает». Готовое расширение — в
[Releases](https://github.com/NineUPFLOW/browser-agent-bridge/releases).

```
 ИИ-агент ──MCP / HTTP──▶ bridge (localhost) ──WebSocket──▶ расширение Chrome ──▶ вкладка
```

* Мост (`bridge/`) — локальный процесс на `127.0.0.1:8765`. Только маршрутизирует вызовы.
* Расширение (`extension/`) — единственное место, где выполняются действия: `chrome.scripting`,
  `chrome.tabs`, при желании `chrome.debugger` (CDP).
* Токен один: и для MCP, и для HTTP.

## Установка

Скачать один архив из [Releases](https://github.com/NineUPFLOW/browser-agent-bridge/releases),
распаковать, дважды кликнуть `start.bat` (или `start.command` / `start.sh`) и нажать одну кнопку
«Подключить» на открывшейся странице. Токен вводить не нужно — мост сам отдаёт его расширению.

Единственный ручной шаг — один раз загрузить расширение: `chrome://extensions` → «Режим
разработчика» → «Загрузить распакованное» → папка `extension/`. Chrome не разрешает ставить
распакованные расширения иначе.

Обновление тоже из браузера: `http://127.0.0.1:8765/update` → «Проверить» → «Обновить». Мост
скачивает релиз, распаковывает его на место и перезагружает расширение.

Подробно, с таблицей «если не работает», — в [docs/INSTALL.md](docs/INSTALL.md). Ручной путь для
тех, кто хочет сам:

```bash
npm run bridge     # мост на 127.0.0.1:8765
npm run doctor     # проверка всей цепочки
npm run agent      # прописать MCP в установленные клиенты
```


## Облачные агенты

Облако не видит `127.0.0.1`. Два пути, подробно — в [docs/CLOUD-AGENTS.md](docs/CLOUD-AGENTS.md):

* **Панель в чате** (ChatGPT, Claude.ai, Gemini, DeepSeek, Kimi, z.ai, Qwen, Arena, Meta AI,
  OpenHands Canvas, Perplexity, Grok, Copilot, Mistral). Открываете чат — плашка **Browser Agent**
  внизу справа; «Вставить инструкцию» → задача → «Выполнить ответ». Модель пишет блок
  `browser-tool`, расширение его исполняет и возвращает `browser-result`. Ни ключей, ни публичного
  адреса.
* **MCP-коннектор** для агентов с remote MCP: мост отдаёт `POST /mcp` (JSON-RPC, 35 инструментов),
  наружу — через туннель (`cloudpub 8765`, `ngrok http 8765`), в коннекторе URL
  `https://<туннель>/mcp` + `Authorization: Bearer <токен>`.

## Подключите агента

**MCP** (Claude Desktop / Cursor / Claude Code / OpenHands и любой MCP-клиент):

```json
{
  "mcpServers": {
    "browser": {
      "command": "node",
      "args": ["/абсолютный/путь/bridge/mcp.mjs"],
      "env": { "BROWSER_AGENT_TOKEN": "токен-из-вывода" }
    }
  }
}
```

```bash
# Claude Code
claude mcp add browser -- node /абсолютный/путь/bridge/mcp.mjs
```

**HTTP** (любой язык, curl, собственный агент):

```bash
curl -s http://127.0.0.1:8765/v1/tool \
  -H "Authorization: Bearer $BROWSER_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"read_page","args":{}}'
```

**CLI** (агент умеет только запускать команды):

```bash
node bridge/cli.mjs --list
node bridge/cli.mjs status
node bridge/cli.mjs read_page '{"maxChars": 6000}'
node bridge/cli.mjs click '{"ref": 12}'
node bridge/cli.mjs screenshot '{"fullPage": true}'   # сохранит .png в текущую папку
```

## Как это работает для агента

`read_page` отдаёт дерево доступности: строка на элемент, у интерактивных — ссылка `[ref_12]`.
Тот же формат, что у Claude in Chrome, только без привязки к Claude.

```
main
  heading "Корзина"
  list
    listitem "Кроссовки — 7 990 ₽"
  form
    textbox "Промокод" placeholder="Введите код" [ref_15]
    button "Оформить заказ" [ref_14]
    link "Вернуться в каталог" → /catalog [ref_16]
```

Ссылка — стабильный указатель на элемент внутри текущего документа:

```json
{"name": "form_input", "args": {"ref": "ref_15", "value": "SALE2026"}}
{"name": "click",      "args": {"ref": "ref_14"}}
{"name": "computer",   "args": {"action": "left_click", "coordinate": [220, 340]}}
```

Ссылки живут, пока документ не перезагрузился; устаревшая даёт `STALE_REF` — сигнал перечитать
страницу. Клик по координатам (как у computer-use) работает через `screenshot` + `computer`, а
виртуальный курсор показывает пользователю, куда именно попадёт клик.

Флаги: `filter: "interactive"` — только кнопки и поля; `depth` — глубина; `ref_id` — поддерево;
`format: "markdown"` — старый Markdown с таблицами и списками.

## Инструменты (35)

| Инструмент | Назначение |
| --- | --- |
| `tabs_context`, `tabs_list`, `tabs_create`, `tabs_close`, `tabs_select`, `tab_group` | вкладки, группы (`tabs_context` сам создаёт группу для задачи) |
| `navigate` | адрес или `back`/`forward`; `force` пробивает «Покинуть сайт?» |
| `read_page`, `get_page_text`, `find` | дерево доступности, сплошной текст, поиск по описанию |
| `click`, `form_input`, `type`, `press_key`, `select_option`, `hover`, `scroll`, `wait_for` | действия по ссылке или селектору |
| `computer` | мышь и клавиатура по координатам: клики, двойной/тройной, правый, drag, колесо, `key`, `wait`, `zoom`, `screenshot` |
| `browser_batch` | до 30 действий одним вызовом (одно подтверждение на пакет) |
| `screenshot`, `zoom` | снимок страницы/области, увеличение мелкого текста |
| `read_console_messages`, `read_network_requests`, `page_logs` | консоль, ошибки, запросы страницы |
| `resize_window` | размер окна или эмуляция вьюпорта |
| `upload_file` | подставить файл в `input[type=file]` |
| `javascript_tool`, `eval` | JS на странице (отключается в настройках) |
| `downloads`, `notify`, `status` | скачивания, уведомления, состояние |

Точные схемы — `bridge/lib/tools.mjs`, `GET /v1/tools`, `node bridge/cli.mjs --list`.

## Совместимость с Claude in Chrome

Имена и параметры ключевых инструментов повторяют их контракт, поэтому готовые промпты и привычки
агента переносятся: `read_page` (filter/depth/ref_id), `find`, `form_input` (ref + value),
`computer` (action + coordinate), `tabs_context` (createIfEmpty), `tabs_create/tabs_close/tabs_select`,
`navigate` (url/back/forward/force), `browser_batch` (actions), `zoom`, `resize_window`,
`read_console_messages`, `read_network_requests`, `javascript_tool`, `upload_file`, `get_page_text`.
Ссылки — тоже строки `ref_N`.

Отличия по делу: у них всё работает только из аккаунта Claude через `api.anthropic.com`, здесь —
MCP/HTTP/CLI для любой модели; у них `debugger` в обязательных правах, здесь он необязательный;
у них запись GIF, интеграция с Google Meet, 20 языков интерфейса и корпоративные политики —
этого нет (см. «Ограничения»).

## Безопасность

* **Режим подтверждения.** По умолчанию (`ask`) любое действие, меняющее страницу, ждёт вашего
  «Разрешить / Всегда / Отклонить» в панели. Чтение и скриншоты проходят без спроса.
* **Плашка на странице** «ИИ управляет вкладкой» с кнопкой «Стоп» — пауза блокирует все вызовы.
* **Запрещённые хосты** — список в настройках; банк и почту можно закрыть целиком.
* **`eval`** отключается одним чекбоксом.
* **CDP (`chrome.debugger`) необязателен.** Пока он не включён кнопкой в настройках, расширение
  работает только через DOM и не показывает предупреждение «Chrome управляется отладчиком».
  С CDP появляются настоящие события мыши/клавиатуры, полные скриншоты и обход CSP при `eval`.
* **Сеть:** мост слушает только `127.0.0.1`. Токен не покидает машину, облачных сервисов нет.

## Ограничения (честно)

* `chrome://*`, `chrome-extension://*`, Chrome Web Store и PDF-вьюер недоступны по правилам Chrome.
* Работает только в основной рамке: содержимое iframe не читается и не нажимается.
* `screenshot` без CDP снимает только видимую область и требует, чтобы вкладка была активной.
* Фоновые вкладки: действие переключит на них или выполнится через CDP.
* Долгие паузы бездействия усыпляют service worker; он переподключается по `chrome.alarms`
  (раз в 30 секунд) — первый вызов после сна может быть чуть медленнее.
* `page_logs` видит консоль только с момента установки расширения (или перезагрузки вкладки).
* `zoom` без отладки страниц режет снимок видимой области (через `OffscreenCanvas`), поэтому область
  должна быть на экране; `left_click_drag` и `upload_file` по локальным путям без CDP не работают
  и честно возвращают `DRAG_NEEDS_CDP` / `UPLOAD_NEEDS_CDP`.
* `read_network_requests` берёт данные из Performance API: адрес, тип, длительность, размер —
  но без заголовков и тел запросов.
* Запись GIF-анимации (`gif_creator`) не реализована.

## Тесты

```bash
npm install   # только jsdom для тестов
npm test
```

88 проверок, без Chrome:

* `test/extract.test.mjs` — как страница превращается в Markdown и номера (jsdom);
* `test/content.test.mjs` — реальный content script: клики, ввод, select, ожидание, refs (jsdom);
* `test/worker.test.mjs` — настоящий service worker в VM с моком `chrome.*`: маршрутизация,
  подтверждения, пауза, инъекция скрипта;
* `test/bridge.test.mjs` — мост по HTTP/WebSocket/SSE и MCP end-to-end с поддельным расширением;
* `test/contract.test.mjs` — манифест, права, отсутствие дрейфа между каталогом инструментов и
  обработчиками, отсутствие удалённого кода.

Что тестами не покрыто: сам Chrome (события мыши, CDP, вкладки) — это проверяется руками по
чек-листу ниже.

## Ручная проверка (2 минуты)

1. `npm run bridge`, токен в панели — индикатор зелёный.
2. В панели: инструмент `status` → «Выполнить» → видно `activeTab.url`.
3. `read_page` с `{"maxChars": 2000}` → пришёл Markdown с номерами.
4. `click` с номером ссылки → страница перешла.
5. Режим `ask`: `click` → появилась карточка подтверждения; «Отклонить» → действие не выполнено.
6. Кнопка «Стоп» на плашке → следующий вызов возвращает `PAUSED`.

## Структура

```
extension/
  manifest.json          MV3: permissions, side panel, content scripts
  src/background.js       service worker: WebSocket, маршрутизация, подтверждения, CDP
  src/extract.js          DOM → Markdown + номера (чистые функции, тестируются в jsdom)
  src/content.js          действия на странице (клик, ввод, ожидание, плашка)
  src/pagehook.js         MAIN world: консоль страницы и ошибки
  src/sidepanel.html|js|css  панель: статус, подтверждения, лог, ручной вызов, настройки
  src/options.html|js     страница настройки/справки
bridge/
  server.mjs              HTTP + WebSocket (/agent) + SSE (/v1/events)
  mcp.mjs                 MCP-сервер (stdio, JSON-RPC)
  cli.mjs                 вызов инструментов из терминала
  lib/ws.mjs              WebSocket RFC 6455 без зависимостей
  lib/tools.mjs           каталог инструментов (единственный источник правды)
  lib/token.mjs           токен: env → bridge/.token → генерация
test/                     64 теста
```
