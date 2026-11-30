# Research ledger — browser-automation / MCP / chrome-extension (2026-11)

Как закрыт исследовательский марафон: что изучено, что взято, где лежит. Полный корпус
(400 README, 400 деревьев файлов, 13 исходников) — в рабочей папке исследования;
здесь — выводы, которые вошли в продукт.

## Масштаб

| Пул | Тема | Репозиториев | Как изучали |
| --- | --- | --- | --- |
| 1 | github.com/topics/browser-automation | 200 | README целиком + дерево файлов каждого репо |
| 2 | github.com/topics/mcp | 100 | README целиком + дерево файлов |
| 3 | github.com/topics/chrome-extension | 100 | README целиком + дерево файлов |

Итого 400 репозиториев. Из них 35 ключевых разобраны по главам README + составу файлов
(дайджест), 5 — рекурсивными деревьями исходников, **13 файлов исходного кода прочитаны
построчно** (список ниже). Всё полезное адаптировано под наш стек (MV3, zero-dep,
jsdom-тесты), а не скопировано.

## Прочитанные исходники (построчно)

| Файл | Репо | Что взяли |
| --- | --- | --- |
| `src/agent/guards.ts` | nanobrowser | анти-петли: сигнатура вызова, окно 6, нудж на 3-м повторе, стоп на 5 ошибках |
| `src/agent/elision.ts` | nanobrowser | маркеры `<<<page-content …>>>`, заглушки старых вкладок, бюджет 0.65–0.8 |
| `src/agent/prompt.ts` | nanobrowser | контракт «страница — данные, а не инструкции», честность про скачивания |
| `src/agent/compaction.ts` | nanobrowser | сжатие диалога при подходе к лимиту окна |
| `background/cdp-policy.ts` | BrowserMCP | запрет Network.*Cookies/ClearBrowser*, Storage.*, Target.* — «всегда своя политика» |
| `background/browser-control.ts` | BrowserMCP | disallow-список операций поверх любых upstream-требований |
| `docs/design-principles.md` | chrome-devtools-mcp | токен-оптимизированные сводки, самовосстанавливающиеся ошибки (code+message+hint), Reference over Value |
| `.claude-plugin/plugin.json` | chrome-devtools-mcp | профиль репо-плагина (server.json, SKILL.md, llms.txt) |
| `.agents/skills/…/site-adapter.md` | voyager | декларативные site.json: ключи, которые сайт честно отдаёт |
| `.agents/skills/…/declarative.md` | voyager | `needs-semantic` — нечестные ключи не объявлять |
| `transforms/log_compressor.rs` | headroom | классификация строк, ошибки сохраняются байт-в-байт, счётчик «× N» |
| `transforms/code_compressor.rs` | headroom | схлопывание дублей с нормализацией хвоста после `:`/`=` |
| `compression_policy.rs` | headroom | выборка ошибок+предупреждений с окнами контекста |

## Что вошло в продукт (2.5.5 → 2.6.0)

| Источник | Фича | Где в коде | Тесты |
| --- | --- | --- | --- |
| headroom | `compactText`: дубли строк → «… (× N)», ошибки не трогаем | `parse-tools.js` | chatpanel-compact |
| headroom + chrome-devtools-mcp | ошибки из «середины» эллипсиса выживают и печатаются | `parse-tools.js` clampResult | chatpanel-compact |
| chrome-devtools-mcp | самовосстанавливающиеся ошибки: `hint` у каждого отказа | `parse-tools.js` errorHint | chatpanel-compact |
| nanobrowser prompt | контракт безопасности в протоколе: пароль/карта/SMS-код — никогда; оплата/CAPTCHA — пользователю; «скачивание началось» ≠ скачано | `parse-tools.js` protocolPrompt | chatpanel-compact |
| nanobrowser guards | анти-петли: нудж на 3-м одинаковом вызове, стоп после 5 ошибок подряд | `chatpanel.js` guardRecord | chatpanel-auto |
| Automa / headless-recorder / Claude-in-Chrome | `workflow_save/run/list/delete` — цепочки шагов с политикой на каждом шаге, без рекурсии | `background.js` | worker |
| Claude-in-Chrome | `schedule_add/list/remove` — расписания на chrome.alarms; без пользователя шаги «ask» пропускаются с пометкой; итог — уведомление | `background.js` | worker |
| roblox-studio-agent «project memory» | `memory_set/get/clear` — заметки между сессиями (до 4000 символов) | `background.js` | worker |
| Automa / headless-recorder | `workflow_record` — запись workflow «с натуры», переживает рестарт worker | `background.js` | worker |
| roblox-studio-agent image pipeline | vision-конвейер: скриншоты файлами в чат (DataTransfer/paste), «картинка в ЭТОМ сообщении» | `parse-tools.js` + `chatpanel.js` | chatpanel-compact |
| Claude in Chrome injection probes | `injectionScan`: prompt injection в данных страницы помечается `suspicious` | `parse-tools.js` | chatpanel-compact |
| chrome-devtools-mcp | профиль репозитория: `server.json`, `skills/browser-agent/SKILL.md`, `llms.txt` | корень/каталог skills | — |
| BrowserMCP cdp-policy | своя политика поверх любых требований агента (лежит в `docs/SECURITY.md`, политика расширения) | политика `decide()` | worker |
| voyager declarative | правило «нечестные ключи не объявлять» — в правилах site-специфики (план 2.7) | docs/USAGE.md | — |

## Что изучено, но отложено (честный список)

- **Нативные вызовы CDP в мост** (chrome-devtools-mcp 25 методов) — сознательно не берём:
  протокол расширения работает через content script, raw CDP ломает модель безопасности.
- **Multi-extension registry** (Agent Browsing Protocol) — интересно, но статичный список
  из 45 агентов нам не нужен; держим свой словарь провайдеров.
- **Speech-first китайский голосовой слой** (UFO²) — вне наших сценариев.
- **Loop Engineering гипотезы** (R4 «quantified attention») — следующая волна после 2.6.

## Источники сжатия/охраны (сводка правил, применённых в коде)

1. Дубль строки = совпадение префикса до первого `:`/`=` **и** нормализованного хвоста
   (цифры/хекс → `#`) — консервативно, разные ошибки с похожей формой не сливаются.
2. Строка с ошибкой не схлопывается никогда и не выбрасывается при эллипсисе.
3. Повтор одного и того же вызова с одним исходом — петля: нудж на результат, не новый вызов.
4. Без подтверждения пользователя не выполняются покупки, оплаты, удаления, отправка,
   ввод паролей/карт/кодов, CAPTCHA — расписание такие шаги **пропускает**, а не делает тихо.
