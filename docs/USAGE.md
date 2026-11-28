# Как пользоваться

Четыре пути. Выберите один — они не конфликтуют.

## Путь 1. Чат (ничего не ставить, кроме расширения)

1. Распакуйте `browser-agent-2.1.0.zip`, `chrome://extensions` → «Режим
   разработчика» → «Загрузить распакованное» → папка `extension`.
2. Откройте ChatGPT / Claude / Gemini / DeepSeek / Kimi / Qwen / Grok / Copilot /
   Arena / OpenHands / lovable / bolt / v0 / replit.
3. Внизу справа плашка **Browser Agent**:
   * «работаю в браузере» — можно работать;
   * «нужно разрешение» — **Разрешить управление** (Chrome спросит один раз).
4. Вставьте в чат инструкцию ниже — один раз на диалог.

Модель не может сама вызвать инструмент (у неё нет доступа к вашему браузеру),
поэтому она пишет блок, а панель его выполняет и возвращает результат в чат.
Цикл идёт сам: ответ → блоки выполнены → результат отправлен → следующий шаг.

### Инструкция для вставки в чат

Нажмите **Вставить инструкцию** в плашке — панель положит текст в поле ввода
сама. Ничего копировать не нужно, и кавычки при копировании не потеряются.

Если вставляете вручную, копируйте блок ниже целиком (он обёрнут тильдами,
поэтому внутренние обратные кавычки не ломаются):

~~~text
Ты управляешь моим браузером. Действия записывай блоком:

```browser-tool
{"tool": "read_page", "args": {"filter": "interactive"}}
```

Правила:
1. Перед действием — read_page, чтобы получить ref элементов (ref_12 и т.п.).
2. Клик и ввод только по ref, не по координатам.
3. После клика/ввода проверяй результат: page_diff или read_page.
4. Если пришёл STALE_REF — прочитай страницу заново.
5. Не заявляй об успехе, пока не увидел подтверждение в результате.
~~~

Если не хотите, чтобы панель действовала без спроса, снимите галочку
**без подтверждений**: каждое действие покажет карточку «Разрешить / Всегда /
Отклонить».

## Путь 2. CLI (агенту достаточно shell)

```bash
git clone https://github.com/NineUPFLOW/browser-agent-bridge
cd browser-agent-bridge && npm install     # Node 22+
npm run bridge                             # 127.0.0.1:8765, печатает токен
```

Во втором терминале:

```bash
npm run cli -- status
npm run cli -- page --filter interactive
npm run cli -- click --ref ref_12
npm run cli -- type --ref ref_4 --text "ноутбук" --submit
npm run cli -- wait --text "Готово"
npm run cli -- shot --out page.png
npm run cli -- call read_page '{"maxChars":2000}'
npm run cli -- doctor
```

Коды выхода: `0` ок, `1` ошибка инструмента, `2` неверные аргументы, `3` мост
недоступен. Любой агент, умеющий вызывать команды, работает через это.

## Путь 3. SDK (свой код)

```js
import { BrowserAgentClient } from './sdk/browser-agent-client.mjs';

const browser = new BrowserAgentClient();      // адрес и токен берёт сам
await browser.connect();

const page = await browser.getPage({ maxChars: 4000 });
await browser.click({ ref: 'ref_12' });
await browser.type({ ref: 'ref_4', text: 'ноутбук' });
await browser.pressKey('Enter');
await browser.waitForText({ text: 'Найдено', timeoutMs: 5000 });
```

Отмена — `AbortSignal`, ошибки — `BrowserAgentError` с `.code`.

## Путь 4. MCP (Claude Code, VS Code, Cursor)

```bash
npm run agent      # вписывает конфиг MCP в найденный клиент
npm run mcp        # или запускает сервер вручную
```

Дальше инструменты видны агенту как обычные MCP-tools.

## Windows без порта (native messaging)

```bash
npm run native:install            # покажет, что изменит
npm run native:install -- --yes   # запишет HKCU-ключ и обёртку
```

Дальше агент говорит с расширением через Chrome, без слушающего 127.0.0.1.

## Если что-то не работает

`npm run doctor` проверяет по порядку: мост → протокол → расширение →
content script → права. Он же называет сломанное звено.
Остальное — `TROUBLESHOOTING.md`.

## Чего этим не сделать

- Достать куки, пароли, заголовки авторизации, тела запросов — их просто нет в
  ответах инструментов.
- Пробить закрытый shadow DOM или чужой iframe — расширение отказывает
  (`UNSUPPORTED`, `PERMISSION_DENIED`), а не обходит защиту браузера.
- Работать на странице, которой нет в `content_scripts` манифеста, — добавьте
  хост двумя строками и перезагрузите расширение.
