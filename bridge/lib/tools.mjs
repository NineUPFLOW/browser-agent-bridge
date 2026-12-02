/**
 * The tool contract: one source of truth for names, descriptions and JSON
 * Schemas. The extension implements the handlers, the bridge exposes this list
 * over MCP and HTTP.
 *
 * Names and parameters follow Claude in Chrome where it makes sense
 * (read_page/find/form_input/computer/tabs_*), so an agent with an existing
 * prompt or habit keeps working. Everything is agent-neutral: no Anthropic
 * endpoint, no account, any model can call these over MCP or HTTP.
 */

const refProp = {
  type: ['string', 'number'],
  description: 'Ссылка на элемент из read_page или find, например "ref_12". Число 12 тоже принимается.'
};

const tabProp = {
  type: 'number',
  description: 'ID вкладки из tabs_context/tabs_list. Если не указан — активная вкладка.'
};

const coordinateProp = {
  type: 'array',
  items: { type: 'number' },
  minItems: 2,
  maxItems: 2,
  description: '[x, y] в пикселях CSS от левого верхнего угла вьюпорта — берите точки со screenshot.'
};

export const TOOL_DEFINITIONS = [
  {
    name: 'status',
    description: 'Состояние подключения: мост, режим подтверждений, активная вкладка. Вызывайте первым, если не уверены, что всё работает.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'tabs_context',
    description: 'Контекст вкладок: список tabId с url и заголовками. С него начинайте работу; createIfEmpty создаст отдельную группу вкладок для этой задачи.',
    inputSchema: {
      type: 'object',
      properties: {
        createIfEmpty: { type: 'boolean', description: 'Если группы ещё нет — создать новую вкладку и группу.' },
        title: { type: 'string', description: 'Название группы (по умолчанию "AI agent").' },
        includeAllTabs: { type: 'boolean', description: 'Показать все вкладки, а не только вкладки своей группы.' }
      }
    }
  },
  {
    name: 'tabs_list',
    description: 'Плоский список всех вкладок (упрощённый tabs_context, оставлен для совместимости).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'tabs_create',
    description: 'Открыть новую вкладку (синоним tab_open). С window:true — в отдельном параллельном окне.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Адрес. Можно без схемы; фраза без точки станет поиском.' },
        active: { type: 'boolean', description: 'Сделать активной (по умолчанию да).' },
        wait: { type: 'string', enum: ['load', 'none'] },
        window: { type: 'boolean', description: 'Параллельный просмотр: окно с чатом прижимается влево, рабочая вкладка открывается в правой половине экрана.' },
        split: { type: 'boolean', description: 'Штатный параллельный просмотр Chrome (Split View API, Chrome 155+): вкладка открывается рядом с текущей в одном окне.' },
        withTabId: { type: 'number', description: 'С какой вкладкой показать параллельно (по умолчанию — с активной).' },
        width: { type: 'number', description: 'Ширина параллельного окна (по умолчанию ~половина текущего).' },
        height: { type: 'number', description: 'Высота параллельного окна (по умолчанию как у текущего).' }
      }
    }
  },
  {
    name: 'tabs_close',
    description: 'Закрыть вкладку (синоним tab_close).',
    inputSchema: { type: 'object', properties: { tabId: tabProp } }
  },
  {
    name: 'tabs_select',
    description: 'Переключиться на вкладку (синоним tab_activate).',
    inputSchema: { type: 'object', properties: { tabId: tabProp }, required: ['tabId'] }
  },
  {
    name: 'tab_open',
    description: 'Открыть новую вкладку. url можно не указывать (пустая вкладка). С window:true вкладка откроется отдельным параллельным окном рядом с текущим.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Адрес. Можно без схемы: "example.com" станет https://example.com, а фраза без точки — поиском DuckDuckGo.' },
        active: { type: 'boolean', description: 'Сделать вкладку активной (по умолчанию да).' },
        wait: { type: 'string', enum: ['load', 'none'], description: 'Ждать загрузки (по умолчанию load).' },
        window: { type: 'boolean', description: 'Параллельный просмотр: окно с чатом прижимается в левую половину экрана, рабочая вкладка открывается в правой — обе видны одновременно.' },
        split: { type: 'boolean', description: 'Штатный параллельный просмотр Chrome (Split View API, Chrome 155+): вкладка открывается рядом с текущей в одном окне. Если API нет — откат на window.' },
        withTabId: { type: 'number', description: 'С какой вкладкой показать параллельно (по умолчанию — с активной).' },
        width: { type: 'number', description: 'Ширина параллельного окна (по умолчанию — правая половина).' },
        height: { type: 'number', description: 'Высота параллельного окна (по умолчанию как у текущего).' }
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
        color: { type: 'string', description: 'Цвет: blue, cyan, green, grey, orange, pink, purple, red, yellow.' }
      }
    }
  },
  {
    name: 'navigate',
    description: 'Перейти по адресу или по истории ("back"/"forward"). Ждёт загрузки страницы.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Адрес или "back"/"forward".' },
        tabId: tabProp,
        newTab: { type: 'boolean', description: 'Открыть в новой вкладке.' },
        wait: { type: 'string', enum: ['load', 'none'], description: 'Ждать полной загрузки (по умолчанию load).' },
        force: { type: 'boolean', description: 'Уйти со страницы, даже если она спрашивает «Покинуть сайт?» (нужна отладка страниц).' },
        timeoutMs: { type: 'number', description: 'Сколько ждать загрузки, мс (по умолчанию 30000).' }
      },
      required: ['url']
    }
  },
  {
    name: 'page_diff',
    description:
      'Что изменилось на странице с прошлого вызова: добавленные и исчезнувшие элементы, смена текста, URL и заголовка. Дешевле, чем читать страницу заново.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabProp,
        reset: { type: 'boolean', description: 'Забыть прошлый снимок и начать сравнение заново.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'read_page',
    description: 'Дерево доступности страницы: по строке на элемент, у интерактивных — ссылка вида [ref_12]. Так видит страницу скринридер, поэтому текст и роли надёжнее, чем у сырого HTML.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabProp,
        filter: { type: 'string', description: '«interactive» — только кнопки, ссылки и поля; любое другое значение — текстовый фильтр: оставить только строки с этим текстом и их предков; «all» — всё дерево (по умолчанию).' },
        depth: { type: 'number', description: 'Максимальная глубина дерева (по умолчанию 15).' },
        ref_id: { type: ['string', 'number'], description: 'Читать только поддерево элемента с этой ссылкой.' },
        format: { type: 'string', enum: ['tree', 'markdown'], description: 'tree (по умолчанию) или markdown с таблицами и списками.' },
        maxChars: { type: 'number', description: 'Лимит вывода, символов (по умолчанию 50000).' }
      }
    }
  },
  {
    name: 'get_page_text',
    description: 'Весь видимый текст страницы без разметки: быстрее и дешевле, чем read_page, когда нужны только слова.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabProp,
        maxChars: { type: 'number', description: 'Лимит символов (по умолчанию 50000).' }
      }
    }
  },
  {
    name: 'find',
    description: 'Найти элементы по описанию на естественном языке ("кнопка входа", "поле поиска"). До 20 совпадений со ссылками для click/form_input.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Что ищем.' },
        tabId: tabProp,
        role: { type: 'string', description: 'Ограничить ролью: button, link, textbox, checkbox, combobox, …' },
        limit: { type: 'number', description: 'Сколько вернуть (по умолчанию 20).' }
      },
      required: ['query']
    }
  },
  {
    name: 'record',
    description: 'Запись сессии в GIF: «start» — начать запись (кадры видимой области после каждого действия агента), «stop» — остановить, закодировать и сохранить файл в «Загрузки», «status» — состояние записи. Запись экрана требует подтверждения пользователя.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'status'], description: 'Что делать с записью.' },
        filename: { type: 'string', description: 'Имя GIF-файла для stop (по умолчанию browser-agent-<дата>.gif).' }
      },
      required: ['action']
    }
  },
  {
    name: 'screenshot',
    description: 'Снимок страницы. Возвращает PNG data URL. По умолчанию видимая область.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabProp,
        fullPage: { type: 'boolean', description: 'Вся страница целиком (нужна отладка страниц).' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
        quality: { type: 'number', description: 'Для jpeg: 0..100.' }
      }
    }
  },
  {
    name: 'zoom',
    description: 'Крупный снимок прямоугольной области: разглядеть мелкий текст или иконку, которую не видно на общем скриншоте.',
    inputSchema: {
      type: 'object',
      properties: {
        region: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: '[x0, y0, x1, y1] в пикселях CSS.' },
        scale: { type: 'number', description: 'Увеличение 1..4 (по умолчанию 2).' },
        tabId: tabProp
      },
      required: ['region']
    }
  },
  {
    name: 'computer',
    description: 'Мышь и клавиатура по координатам, как у человека: клик по точке со скриншота, двойной и тройной клик, правый клик, перетаскивание, колесо, клавиши. Координаты в пикселях CSS. Сначала screenshot, потом клик по центру элемента.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['left_click', 'right_click', 'double_click', 'triple_click', 'left_click_drag', 'hover', 'type', 'key', 'scroll', 'scroll_to', 'screenshot', 'zoom', 'wait'],
          description: 'Что сделать.'
        },
        coordinate: coordinateProp,
        start_coordinate: { type: 'array', items: { type: 'number' }, description: 'Для left_click_drag: откуда тащить.' },
        text: { type: 'string', description: 'Для type: что напечатать.' },
        key: { type: 'string', description: 'Для key: Enter, Tab, Escape, ArrowDown, Control+a.' },
        scroll_direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        scroll_amount: { type: 'number', description: '1 ≈ 120 px.' },
        duration: { type: 'number', description: 'Для wait: миллисекунды (до 10000).' },
        region: { type: 'array', items: { type: 'number' }, description: 'Для zoom: [x0, y0, x1, y1].' },
        scale: { type: 'number', description: 'Для zoom: увеличение 1..4.' },
        tabId: tabProp
      },
      required: ['action']
    }
  },
  {
    name: 'browser_batch',
    description: 'Несколько действий за один вызов — заметно быстрее, чем по одному. Шаги выполняются по порядку; при ошибке пакет останавливается (если continueOnError не true). Одобрение спрашивается один раз на пакет.',
    inputSchema: {
      type: 'object',
      properties: {
        actions: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', description: 'Имя инструмента.' },
              args: { type: 'object', description: 'Аргументы как при обычном вызове.' }
            },
            required: ['tool']
          }
        },
        continueOnError: { type: 'boolean', description: 'Продолжать после ошибки.' },
        tabId: tabProp
      },
      required: ['actions']
    }
  },
  {
    name: 'click',
    description: 'Клик по элементу: по ссылке из read_page/find или по CSS-селектору.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProp,
        selector: { type: 'string', description: 'CSS-селектор, если ссылки нет.' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'type',
    description: 'Напечатать текст в поле: по ссылке или селектору. submit=true отправит Enter.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProp,
        selector: { type: 'string' },
        text: { type: 'string', description: 'Что ввести.' },
        submit: { type: 'boolean', description: 'Нажать Enter после ввода.' },
        clear: { type: 'boolean', description: 'Очистить поле перед вводом (по умолчанию да).' },
        tabId: tabProp
      },
      required: ['text']
    }
  },
  {
    name: 'form_input',
    description: 'Задать значение в поле по ссылке: строка для текста, true/false для чекбокса, значение или подпись для select.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProp,
        selector: { type: 'string' },
        value: { type: ['string', 'number', 'boolean'], description: 'Что записать в поле.' },
        tabId: tabProp
      },
      required: ['value']
    }
  },
  {
    name: 'press_key',
    description: 'Нажать клавишу или сочетание в активной вкладке: Enter, Tab, Escape, ArrowDown, Control+a, Meta+Enter.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Enter, Tab, Escape, ArrowUp, PageDown, Control+a …' },
        tabId: tabProp
      },
      required: ['key']
    }
  },
  {
    name: 'select_option',
    description: 'Выбрать пункт в выпадающем списке по значению или подписи.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProp,
        selector: { type: 'string' },
        value: { type: 'string', description: 'Атрибут value или видимая подпись пункта.' },
        tabId: tabProp
      },
      required: ['value']
    }
  },
  {
    name: 'hover',
    description: 'Навести курсор на элемент (появляются подсказки и меню).',
    inputSchema: {
      type: 'object',
      properties: { ref: refProp, selector: { type: 'string' }, tabId: tabProp }
    }
  },
  {
    name: 'scroll',
    description: 'Прокрутить страницу. dy/dx в пикселях, либо to="top"/"bottom" для прыжка.',
    inputSchema: {
      type: 'object',
      properties: {
        dy: { type: 'number', description: 'Вертикально: плюс — вниз.' },
        dx: { type: 'number', description: 'Горизонтально.' },
        to: { type: 'string', enum: ['top', 'bottom'] },
        tabId: tabProp
      }
    }
  },
  {
    name: 'wait_for',
    description: 'Дождаться появления текста или элемента (или его исчезновения при gone=true).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        selector: { type: 'string' },
        gone: { type: 'boolean' },
        timeoutMs: { type: 'number', description: 'По умолчанию 10000.' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'resize_window',
    description: 'Изменить размер окна или вьюпорта. viewport=true эмулирует экран нужного размера (нужна отладка страниц), reset=true возвращает как было.',
    inputSchema: {
      type: 'object',
      properties: {
        width: { type: 'number' },
        height: { type: 'number' },
        viewport: { type: 'boolean', description: 'Менять вьюпорт, а не окно.' },
        reset: { type: 'boolean', description: 'Снять эмуляцию размера.' },
        left: { type: 'number', description: 'Переместить окно: координата X левого края.' },
        top: { type: 'number', description: 'Переместить окно: координата Y верхнего края.' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'page_logs',
    description: 'Консоль страницы и необработанные ошибки с момента установки расширения.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Сколько последних записей (по умолчанию 100).' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'read_console_messages',
    description: 'Синоним page_logs; onlyErrors=true оставит только ошибки.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number' },
        onlyErrors: { type: 'boolean' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'read_network_requests',
    description: 'Запросы, которые сделала страница: адрес, тип, длительность, размер. Без заголовков и тел.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Сколько последних (по умолчанию 30).' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'javascript_tool',
    description: 'Выполнить JS на странице и получить результат (синоним eval). Требует включённого eval в настройках.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Выражение или тело функции.' },
        tabId: tabProp
      },
      required: ['code']
    }
  },
  {
    name: 'eval',
    description: 'Выполнить JS на странице (включается в настройках расширения). Для чтения данных предпочитайте read_page.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        tabId: tabProp
      },
      required: ['code']
    }
  },
  {
    name: 'upload_file',
    description: 'Подставить файл в поле загрузки. files — [{name, mimeType, base64}]; paths — локальные пути, только с селектором и отладкой страниц.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: refProp,
        selector: { type: 'string' },
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              mimeType: { type: 'string' },
              base64: { type: 'string', description: 'Содержимое файла в base64.' }
            },
            required: ['name', 'base64']
          }
        },
        paths: { type: 'array', items: { type: 'string' }, description: 'Локальные пути (нужна отладка страниц).' },
        tabId: tabProp
      }
    }
  },
  {
    name: 'downloads',
    description: 'Последние скачанные файлы.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'По умолчанию 10.' } }
    }
  },
  {
    name: 'notify',
    description: 'Показать уведомление пользователю: «готово», «нужен ввод» и т.п.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        message: { type: 'string' }
      },
      required: ['message']
    }
  },
  {
    name: 'workflow_save',
    description: 'Сохранить именованный workflow: список шагов {tool, args}, которые можно запустить одной командой (workflow_run) или по расписанию (schedule_add). Шаги не могут быть workflow_run/schedule_* (без рекурсии).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Имя workflow (1–64 символа).' },
        steps: {
          type: 'array',
          description: 'Шаги в порядке выполнения.',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', description: 'Имя инструмента.' },
              args: { type: 'object', description: 'Аргументы инструмента.' }
            },
            required: ['tool']
          }
        }
      },
      required: ['name', 'steps']
    }
  },
  {
    name: 'workflow_run',
    description: 'Выполнить сохранённый workflow по имени. Каждый шаг проходит обычную проверку политики; ошибки шагов не прерывают остальные и попадают в отчёт.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Имя workflow.' } },
      required: ['name']
    }
  },
  {
    name: 'workflow_list',
    description: 'Список сохранённых workflow: имя, число шагов, дата сохранения.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'workflow_delete',
    description: 'Удалить сохранённый workflow.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Имя workflow.' } },
      required: ['name']
    }
  },
  {
    name: 'schedule_add',
    description: 'Добавить расписание: периодический запуск шагов или workflow по таймеру chrome.alarms. Без пользователя выполняются только шаги, разрешённые политикой (mode auto или policy allow); остальные пропускаются с пометкой. Итог приходит уведомлением.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Имя расписания (1–64 символа).' },
        workflow: { type: 'string', description: 'Имя сохранённого workflow (вместо steps).' },
        steps: {
          type: 'array',
          description: 'Шаги {tool, args} — если workflow не указан.',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string' },
              args: { type: 'object' }
            },
            required: ['tool']
          }
        },
        every_minutes: { type: 'number', description: 'Повторять каждые N минут (≥1).' },
        daily_at: { type: 'string', description: 'Ежедневно в ЧЧ:ММ (например 09:30).' }
      },
      required: ['name']
    }
  },
  {
    name: 'schedule_list',
    description: 'Список расписаний: имя, шаги, период, последний запуск.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'schedule_remove',
    description: 'Удалить расписание и снять таймер.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Имя расписания.' } },
      required: ['name']
    }
  },
  {
    name: 'memory_set',
    description: 'Сохранить заметку в память проекта: ключ → значение (до 4000 символов). Используй для решений, настроек сайта, имен и того, что понадобится в следующих сессиях.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Ключ (1–80 символов), например site:github.com/канал.' },
        value: { type: 'string', description: 'Значение (до 4000 символов).' }
      },
      required: ['key', 'value']
    }
  },
  {
    name: 'memory_get',
    description: 'Прочитать память проекта: с ключом — одна запись, без ключа — краткий список всех записей.',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Ключ записи. Пусто — список всех.' } },
      additionalProperties: false
    }
  },
  {
    name: 'memory_clear',
    description: 'Очистить память: с ключом — одну запись, без ключа — всё.',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Ключ записи. Пусто — очистить всё.' } },
      additionalProperties: false
    }
  },
  {
    name: 'workflow_record',
    description: 'Запись workflow «с натуры»: start — начало записи (осмысленные действия становятся шагами; чтение и статусы не записываются), stop — остановить, save — сохранить как workflow, status — состояние, discard — выкинуть запись. Переживает перезапуск service worker.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'save', 'status', 'discard'], description: 'Что сделать с записью.' },
        name: { type: 'string', description: 'Имя workflow (для start и save).' }
      },
      required: ['action']
    }
  }
];

/**
 * MCP tool annotations (readOnlyHint/destructiveHint/idempotentHint/openWorldHint).
 * Hosts use them to warn before a call, and directories such as OpenAI's reject
 * tools that omit any of the four. Every tool is classified here, once; a test
 * fails if a tool is missing from all three sets, so a new tool cannot slip in
 * unclassified.
 */
const READ_ONLY = new Set([
  'status', 'tabs_context', 'tabs_list', 'read_page', 'get_page_text', 'find',
  'screenshot', 'zoom', 'page_logs', 'read_console_messages',
  'read_network_requests', 'downloads',
  'workflow_list', 'schedule_list', 'memory_get'
]);

// Writes that do not destroy anything: a scroll can be undone, a hover cannot
// press a button, a tab switch keeps every tab open.
const SAFE_WRITES = new Set([
  'tab_activate', 'tabs_select', 'tab_group', 'scroll', 'hover', 'wait_for',
  'resize_window', 'notify', 'page_diff',
  // Recording observes; stopping a recording keeps what was captured.
  'record', 'workflow_record'
]);

// Everything else can submit a form, buy something, close a tab or run code.
const DESTRUCTIVE = new Set([
  'tabs_create', 'tabs_close', 'tab_open', 'tab_close', 'navigate', 'computer',
  'browser_batch', 'click', 'type', 'form_input', 'press_key', 'select_option',
  'javascript_tool', 'eval', 'upload_file',
  // These replace or delete something the user saved, or run saved steps that do.
  'workflow_save', 'workflow_run', 'workflow_delete',
  'schedule_add', 'schedule_remove',
  'memory_set', 'memory_clear'
]);

// Repeating these leaves the page in the same place; the rest are one-shot.
const IDEMPOTENT_WRITES = new Set([
  'tab_activate', 'tabs_select', 'tab_group', 'scroll', 'hover', 'wait_for',
  'resize_window', 'notify', 'navigate',
  'workflow_save', 'workflow_delete', 'schedule_remove', 'memory_set', 'memory_clear'
]);

for (const tool of TOOL_DEFINITIONS) {
  const readOnly = READ_ONLY.has(tool.name);
  const safe = SAFE_WRITES.has(tool.name);
  tool.annotations = {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && !safe,
    idempotentHint: readOnly || IDEMPOTENT_WRITES.has(tool.name),
    // A browser tool always talks to whatever the user has open.
    openWorldHint: true
  };
}

export const ANNOTATION_GROUPS = { READ_ONLY, SAFE_WRITES, DESTRUCTIVE, IDEMPOTENT_WRITES };

export const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.name);

export function toolByName(name) {
  return TOOL_DEFINITIONS.find((t) => t.name === name) || null;
}
