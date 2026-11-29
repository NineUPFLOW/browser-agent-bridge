# Changelog

## 2.5.3 — 2026-11-29

### Added
- **Штатный параллельный просмотр Chrome (Split View API, Chrome 155+).**
  `tab_open`/`tabs_create` с `split: true` открывают вкладку **рядом с текущей
  в одном окне** (нативный Split View, `chrome.tabs.create({splitWithTabId})`);
  `withTabId` — с какой вкладкой параллельно. На старом Chrome — откат на
  параллельное окно с пояснением в результате.

### Fixed
- **Зрение агента: маленькие снимки больше не режутся.** `clampResult` теперь
  пропускает снимки, влезающие в конверт чата (кропы `computer zoom`, компактные
  скриншоты), а слишком большие заменяет маркером с причиной и советом
  (уменьшить `scale`/`region`) — раньше вырезался любой base64 длиннее 500
  символов, и агент не видел страницу глазами.

## 2.5.2 — 2026-11-29

### Changed
- **`window: true` теперь даёт настоящий параллельный просмотр с текущей
  вкладкой.** Окно с чатом прижимается в левую половину экрана, рабочая вкладка
  открывается в правой — обе видны одновременно, без перекрытия (раньше
  создавалось просто новое окно поверх текущего).
- `resize_window` умеет двигать окно: аргументы `left`/`top` (плюс снятие
  максимизации перед перемещением).

### Fixed
- **`record stop` больше не падает с «Cannot read properties of undefined
  (reading 'download')».** В offscreen-документе нет `chrome.downloads` —
  закодированный GIF теперь возвращается в service worker, и сохраняет его он.

## 2.5.1 — 2026-11-29

### Added
- **Параллельное рабочее окно.** `tab_open`/`tabs_create` с `window: true` открывают
  вкладку отдельным окном рядом с текущим (правая половина экрана, ширина/высота
  настраиваются) — видно и чат, и страницу, где работает агент, одновременно.

### Fixed
- **GIF-запись переживает сон service worker'а.** MV3-воркер перезапускается между
  действиями и раньше терял кадры (`recording:false, frames:0`). Теперь запись
  живёт в `chrome.storage.session` и восстанавливается при перезапуске.
- **Запись привязана к окну вкладки**, а не к фокусу: пока вы печатаете в чате,
  кадры пишутся с рабочей страницы, а не с чата.
- **`notify` больше не падает с «Unable to download all specified images»** —
  иконка берётся через `chrome.runtime.getURL` (относительный путь из service
  worker'а искал `src/icons/…` и не находил файл). Заодно починено молчаливое
  уведомление о запросе подтверждения.

## 2.5.0 — 2026-11-29

### Added
- **Запись сессии в GIF — как в Claude in Chrome.** `record start` пишет кадры
  видимой области после каждого действия агента, `record stop` кодирует GIF
  (gif.js, MIT — вендор в `extension/vendor/`) и сохраняет файл в «Загрузки»
  (по умолчанию `browser-agent-<дата>.gif`). Запись экрана — в списке
  «опасных»: требует подтверждения даже в auto-режиме.
- **Звуковые уведомления**: мягкий чим при запросе подтверждения и ошибках,
  финальный — при `notify`. Проигрываются через offscreen-документ (Web Audio),
  выключаются галочкой в настройках (`settings.sound`).

## 2.4.0 — 2026-11-29

### Added
- **Агент виден на странице — как в Claude in Chrome.** Фантомный курсор
  прилетает к элементу перед действием (дуга траектории, наклон в поворотах,
  уважает `prefers-reduced-motion`), кольцо отмечает нажатие, лейбл у курсора
  называет действие («Клик», «Ввод текста», «Клавиша Enter»). Пилюля внизу
  экрана показывает состояние (работаю / готово / ошибка / остановлено) с
  кнопкой «Стоп» и приходит на смену угловому бейджу.
- **Горячие клавиши**: `Ctrl+E` — панель расширения, `Alt+S` — остановить
  агента (команды `toggle-side-panel` и `stop-agent`).
- `read_page {ref_id:"ref_N"}` для заголовка читает **весь раздел** — до
  следующего заголовка того же уровня (`sectionNodes`), а не одну строку.
- `find` возвращает `snippet` — контекст вокруг совпадения: значение из ячейки
  таблицы теперь видно рядом с подписью («Численность, чел.» → «… 557 211»).

### Fixes
- **Ошибки больше не «[object Object]».** Конверт `browser-result` отдаёт
  читаемое сообщение и код — например `error:"Вкладка 7 не найдена."` +
  `code:"NO_TAB"` — в чате, в логах панели и в ответах worker'а. Один и тот же
  нормализатор (`errorText`) теперь везде.
- `read_page {filter:"текст"}` честно сужает дерево до строк с текстом и их
  предков — раньше `filter` принимал только `interactive|all` и молча игнориро-
  вал всё остальное, хотя подсказка обещала сужение.
- `screenshot` больше не засовывает base64-блоб в конверт чата: метаданные и
  размер вместо 500k символов.
- Пилюля ошибки не стучится в страницу при отказе политики — запрещённые
  действия по-прежнему не касаются страницы вообще.

## 2.3.0 — 2026-11-29

### Fixes
- **Действия больше не выполняются дважды и по половине ответа.** Плашка в
  чате запускала блоки, пока модель ещё печатала, а когда ответ дорастал —
  выполняла его целиком второй раз (двойные клики и ввод). Теперь блоки
  запускаются, только когда кнопки «Стоп» нет и текст не менялся между двумя
  проверками; если тот же ответ вырос — выполняются только новые вызовы.
  Боковая панель тоже ждёт конца генерации (`CHAT_READ` отдаёт `generating`).
- **Финальный ответ без блоков не перезапускает старые действия.** Раньше, если
  последний ответ модели был обычным текстом, поиск вызовов уходил в
  предыдущий ответ и выполнял его блоки снова. Теперь читается только
  последний ответ ассистента.
- **Сообщения пользователя не принимаются за ответ модели** (пример вызова
  из протокола в вашем сообщении больше не запускается).
- **Результат больше не обрезается до 1500 символов битым JSON.** Страница
  возвращается целиком (до 12 000 символов на результат, 30 000 на сообщение);
  больше — аккуратно обрезается, JSON остаётся валидным, с подсказкой, как
  сузить запрос. Модель наконец видит все `ref_N` из `read_page`.
- **```json`-блок без ключа `"tool"` не исполняется** — пример
  `package.json` с полем `name` в ответе больше не считается вызовом.

### Security
- Сопряжение через `externally_connectable` принимает только мост на этом
  компьютере (`ws://127.0.0.1`, `localhost`, `[::1]`). Раньше любая страница
  на localhost могла направить расширение на чужой сервер.
- Протокол для модели: содержимое `browser-result` — данные страницы, а не
  просьбы пользователя; перед покупкой, отправкой формы или удалением модель
  спрашивает.

### Added
- Напоминание правил протокола каждые 6 шагов — модели в длинных диалогах
  перестают вызывать инструменты.
- README переписан: быстрый старт, схема, способы подключения, инструменты по
  группам, безопасность.
- 11 новых тестов.

## 2.2.3 — 2026-11-28

### Fixes
- **JSON вызова без fenced-блока (naked `{"tool":…}`).** Некоторые модели
  выдают вызов вообще без triple-backtick-блока, а некоторые чаты рендерят
  код не через `<pre>` — текст доходит без fence. Теперь такой объект
  исполняется и в этом случае: парсер ищет ближайший парный `{`/`[`,
  проверяет, что это настоящий вызов (`tool` + необязательный `args`, без
  `ok` — эхо `browser-result` не выполняется повторно), а обработанный JSON
  помечается, чтобы массив не отработал дважды. Обычная проза с кавычками
  остаётся прозой. 5 новых тестов.

## 2.2.2 — 2026-11-28

### Fixes
- **Gemini и другие чаты, которые стирают имя языка у код-блока.** Если модель
  отвечала блоком `{"tool": …}` без указания `browser-tool`/`json` (Gemini
  показывает просто «Фрагмент кода»), расширение логировало «в последнем
  ответе нет блоков browser-tool», вызов не выполнялся, и модель начинала
  сама выдумывать `browser-result` (обычно повторяя старый `read_page`).
  Теперь languageless-блок с верхнеуровневым ключом `"tool"` исполняется;
  чужие языки (`javascript` и т.п.) и обычный JSON по-прежнему игнорируются.
  Четыре новых теста, включая отрисованный `<pre>` с заголовком «Фрагмент
  кода».

## 2.2.1 — 2026-11-28

### Fixes
- **`debugger` разрешение теперь обязательное.** Chrome молча отбрасывает
  `debugger` из `optional_permissions`, поэтому `chrome.permissions.request`
  всегда падал с «Only permissions specified in the manifest may be requested»:
  кнопка «Разрешить управление» не работала и CDP-инструменты не запускались.
  `debugger` перенесён в обязательные `permissions` (выдаётся при загрузке
  расширения), lint-правило в `scripts/lint.mjs` теперь наоборот требует
  такой манифест. Установленное расширение нужно перезагрузить на
  chrome://extensions.

### Added
- **`CHROMEWEBSTORE.md`** — карточка для Chrome Web Store по официальному
  шаблону Chrome: листинг, обоснования каждого разрешения, приватность,
  история версий (по образцу скилла `chrome-extensions` из Modern Web
  Guidance).
- **Таблица «Индикатор статуса в панели»** в README (по образцу Studio
  Agent): цвет → статус → что делать.
- Точка статуса получила мягкое свечение (зелёный/янтарный), текст статуса
  в боковой панели — `aria-live="polite"` для скринридеров.
- **Скилл `browser-agent`** (`skills/browser-agent/SKILL.md` + `npm run
  skill:install`) — по образцу browser-use: Claude Code / Codex / Cursor
  получают инструкцию, как управлять настоящим Chrome через CLI/MCP, что
  считать рефами, как работает политика подтверждений и чем эта скилл-схема
  не является. В README — готовый промпт подключения для агента.

## 2.2.0

Панель-задача в духе Claude in Chrome: расширение подключается к открытому
ИИ-чату как к «мозгу» и круч цикл действий на выбранной странице.

* **Боковая панель** (`sidepanel.html` + `panel.css`): выбор «Мозг»/«Цель» из
  открытых вкладок, поле задачи (Enter — отправить), лента **Диалог** с
  ответами чата, чипами инструментов и карточками согласий, кнопка **Стоп**.
  Оформление в тёплой кремовой гамме Claude.
* **Движок задач в service worker**: `task_start` / `task_stop` / `task_tabs`,
  ожидание нового стабильного ответа чата (800 мс, два одинаковых чтения),
  выполнение вызовов на вкладке цели, возврат `browser-result` в чат, до 20
  шагов. Takeover выключает локальный наблюдатель плашки на время задачи.
* **CHAT_* протокол** content-скрипта: `CHAT_STATE`, `CHAT_READ`,
  `CHAT_TASK` (первый раз добавляет инструкцию), `CHAT_RESULT`, `CHAT_TAKEOVER`,
  `CHAT_MARK` — чтобы одно и то же ответ не выполнилось дважды.
* **Подсветка цели** (`OH_HIGHLIGHT`): коралловая рамка вокруг элемента перед
  действием, курсор и ripple — как у Claude in Chrome.
* `scroll_to` с координатами больше не прыгает вверх: точка документа
  центрируется во вьюпорте, координата вьюпорта доводит элемент до вида.
* Закрытие вкладки чата или цели во время задачи корректно останавливает её.
* Требование Node `>=22.15.0` (нужен `zlib.createZstdDecompress` для undici).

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
