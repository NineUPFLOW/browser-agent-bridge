/**
 * The tool contract: one source of truth for names, descriptions and JSON
 * Schemas. The extension implements the handlers, the bridge exposes this list
 * over MCP and HTTP.
 *
 * Descriptions are written for a model: what the tool does, when to use it and
 * what the refs mean.
 */

const refProp = {
  type: 'number',
  description: 'Номер элемента из read_page/find, например 12 (передавайте именно число, не "#12").'
};

const tabProp = {
  type: 'number',
  description: 'ID вкладки из tabs_list. Если не указан — активная вкладка.'
};

export const TOOL_DEFINITIONS = [
  {
    name: 'status',
    description: 'Состояние подключения: мост, режим подтверждений, активная вкладка. Вызывайте первым, если не уверены, что всё работает.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'tabs_list',
    description: 'Список всех открытых вкладок: tabId, url, title, active, группа. Начните с него, чтобы понять, где работать.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'tab_open',
    description: 'Открыть новую вкладку. url можно не указывать (пустая вкладка).',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Адрес. Можно без схемы: "example.com" станет https://example.com, а фраза без точки — поиском DuckDuckGo.' },
        active: { type: 'boolean', description: 'Сделать вкладку активной (по умолчанию да).' },
        wait: { type: 'string', enum: ['load', 'none'], description: 'Ждать загрузки (по умолчанию load).' }
      }
    }
  },
  {
    name: 'tab_close',
    description: 'Закрыть вкладку по tabId (по умолчанию активную).',
    inputSchema: { type: 'object', properties: { tabId: tabProp } }
  },
  {
    name: 'tab_activate',
    description: 'Переключиться на вкладку и сфокусировать окно.',
    inputSchema: { type: 'object', properties: { tabId: tabProp }, required: ['tabId'] }
  },
  {
    name: 'tab_group',
    description: 'Собрать вкладки в группу (как вкладки одной задачи).',
    inputSchema: {
      type: 'object',
      properties: {
        tabIds: { type: 'array', items: { type: 'number' }, description: 'Список tabId. Если пусто — текущая вкладка.' },
        title: { type: 'string', description: 'Название группы.' },
        color: { type: 'string', enum: ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'], description: 'Цвет группы.' },
        collapsed: { type: 'boolean', description: 'Свернуть группу.' }
      }
    }
  },
  {
    name: 'navigate',
    description: 'Перейти по адресу в текущей (или новой) вкладке и дождаться загрузки.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Адрес или поисковый запрос.' },
        tabId: tabProp,
        newTab: { type: 'boolean', description: 'Открыть в новой вкладке.' },
        wait: { type: 'string', enum: ['load', 'none'], description: 'Ждать полной загрузки (по умолчанию load).' },
        timeoutMs: { type: 'number', description: 'Сколько ждать загрузку, мс (по умолчанию 30000).' }
      },
      required: ['url']
    }
  },
  {
    name: 'read_page',
    description: 'Прочитать страницу как компактный Markdown. Каждый интерактивный элемент помечен как [button "Текст"](#12) — этот номер передавайте в click/type/select_option. Вызывайте после каждого перехода и после действий, которые меняют страницу.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabProp,
        maxChars: { type: 'number', description: 'Лимит символов текста (по умолчанию 60000). Для длинных страниц читайте частями с помощью scroll.' },
        maxRefs: { type: 'number', description: 'Лимит элементов с номерами (по умолчанию 1500).' }
      }
    }
  },
  {
    name: 'find',
    description: 'Найти на странице элементы по тексту (или роли) и получить их номера. Дешевле, чем read_page, когда известно, что искать.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Подстрока текста/имени элемента, без учёта регистра.' },
        role: { type: 'string', description: 'Ограничить ролью: link, button, textbox, checkbox, select, heading…' },
        limit: { type: 'number', description: 'Сколько результатов вернуть (по умолчанию 20).' },
        tabId: tabProp
      },
      required: ['query']
    }
  },
  {
    name: 'screenshot',
    description: 'Скриншот страницы (PNG по умолчанию). Возвращает dataUrl. fullPage работает, если включена «Отладка страниц» (CDP).',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabProp,
        fullPage: { type: 'boolean', description: 'Снять всю страницу, а не видимую область.' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Формат (jpeg меньше по размеру).' },
        quality: { type: 'number', description: 'Качество JPEG 1..100.' }
      }
    }
  },
  {
    name: 'click',
    description: 'Клик по элементу: по номеру из read_page (ref) или по CSS-селектору. С включённым CDP отправляются настоящие события мыши.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProp,
        selector: { type: 'string', description: 'CSS-селектор, если нет ref.' },
        button: { type: 'string', enum: ['left', 'right'], description: 'Кнопка мыши (по умолчанию left).' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'type',
    description: 'Ввести текст в поле (по ref или селектору). clear=false дописывает в конец. submit=true нажимает Enter/отправляет форму.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProp,
        selector: { type: 'string' },
        text: { type: 'string', description: 'Что ввести.' },
        clear: { type: 'boolean', description: 'Очистить поле перед вводом (по умолчанию да).' },
        submit: { type: 'boolean', description: 'Отправить после ввода (Enter / submit формы).' },
        tabId: tabProp
      },
      required: ['text']
    }
  },
  {
    name: 'press_key',
    description: 'Нажать клавишу: Enter, Tab, Escape, ArrowDown, PageDown, Backspace… Можно указать ref, чтобы сначала сфокусировать элемент.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Имя клавиши, например Enter или Escape.' },
        ref: refProp,
        selector: { type: 'string' },
        tabId: tabProp
      },
      required: ['key']
    }
  },
  {
    name: 'select_option',
    description: 'Выбрать вариант в <select> по value или по видимому тексту (label).',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProp,
        selector: { type: 'string' },
        value: { type: 'string', description: 'Значение option.' },
        label: { type: 'string', description: 'Видимый текст option, если value неизвестен.' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'hover',
    description: 'Навести курсор на элемент (раскрывает меню и подсказки).',
    inputSchema: {
      type: 'object',
      properties: { ref: refProp, selector: { type: 'string' }, tabId: tabProp }
    }
  },
  {
    name: 'scroll',
    description: 'Прокрутить страницу: на элемент (ref/selector), на dy пикселей, или в начало/конец (to: "top" | "bottom").',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProp,
        selector: { type: 'string' },
        dx: { type: 'number' },
        dy: { type: 'number', description: 'Смещение по вертикали, по умолчанию 600.' },
        to: { type: 'string', enum: ['top', 'bottom'] },
        tabId: tabProp
      }
    }
  },
  {
    name: 'wait_for',
    description: 'Дождаться появления текста или элемента (или их исчезновения при gone=true). Возвращает found/timedOut.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Подстрока в тексте страницы.' },
        selector: { type: 'string', description: 'CSS-селектор.' },
        gone: { type: 'boolean', description: 'Ждать исчезновения, а не появления.' },
        timeoutMs: { type: 'number', description: 'Таймаут, мс (по умолчанию 10000).' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'page_logs',
    description: 'Последние сообщения консоли страницы и необработанные ошибки. Помогает понять, почему действие не сработало.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Сколько записей вернуть (по умолчанию 50).' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'eval',
    description: 'Выполнить JavaScript на странице и получить результат (должен быть сериализуемым в JSON). Требует разрешения в настройках; без CDP может блокироваться CSP сайта.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Выражение или инструкции. Возвращается значение последнего выражения.' },
        tabId: tabProp
      },
      required: ['code']
    }
  },
  {
    name: 'downloads',
    description: 'Список последних скачиваний или ожидание завершения: {waitForNew: true} — ждать следующего файла, {waitForId: N} — конкретного.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Сколько записей вернуть (по умолчанию 10).' },
        waitForNew: { type: 'boolean', description: 'Ждать завершения ближайшего скачивания.' },
        waitForId: { type: 'number', description: 'Ждать завершения скачивания с этим id.' },
        timeoutMs: { type: 'number', description: 'Таймаут ожидания, мс (по умолчанию 60000).' }
      }
    }
  },
  {
    name: 'notify',
    description: 'Показать пользователю системное уведомление Chrome. Используйте, когда нужно привлечь внимание человека.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        message: { type: 'string' }
      },
      required: ['message']
    }
  }
];

export const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.name);
