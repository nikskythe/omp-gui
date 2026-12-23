# Устройство Oh My Pi (OMP) 19.4.11

OMP — среда выполнения для агента, который работает с кодом. В каждом чате есть основной агент. Он получает сообщения и контекст проекта, обращается к выбранной модели, вызывает инструменты и при необходимости делегирует работу подагентам. Здесь описана установленная на Windows версия `@oh-my-pi/pi-coding-agent` **19.4.11**. Ссылки на исходники и документацию закреплены за коммитом релиза. [Пакет CLI](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/package.json) · [Релиз v19.4.11](https://github.com/can1357/oh-my-pi/tree/v19.4.11)

## Слои OMP

```text
Терминал (TUI) / пакетный запуск / RPC-клиент / редактор (ACP) / SDK
                                  │
                          AgentSession (coding-agent)
          настройки, контекст, история, модель, инструменты, расширения
                                  │
           pi-agent-core ── цикл модели и выполнение вызовов
               ├── pi-ai ── модели, провайдеры и поток ответов
               ├── tools / pi-natives ── работа с проектом и окружением
               └── task ── дочерние сессии подагентов
```

| Слой | Что делает |
| --- | --- |
| `packages/coding-agent` | Команда `omp`, SDK `createAgentSession()`, системный промпт, настройки, история, встроенные инструменты, расширения и режимы запуска. [SDK](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/sdk.md) · [Сборка сессии](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/sdk.ts) |
| `packages/agent` (`pi-agent-core`) | Агентный цикл, состояние, вызовы инструментов и события. [Пакеты монорепозитория](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/README.md#monorepo-packages) |
| `packages/ai` (`pi-ai`) | Общий интерфейс к моделям и провайдерам, потоковая выдача. [Провайдеры](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/providers.md) |
| `packages/tui`, `packages/natives`, `packages/utils` | Компоненты терминального интерфейса, нативные операции на Rust и общие функции для путей, процессов и потоков. [Пакеты монорепозитория](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/README.md#monorepo-packages) · [Нативный слой](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/natives-architecture.md) |

## Основной агент и подагенты

Основной агент живёт в `AgentSession` чата. Инструмент `task` создаёт дочернюю сессию с заданием, своим системным промптом и набором инструментов, а результат возвращает родителю. Запуск может быть блокирующим или фоновым. Поддерживаются параллельные задания. При включённой `task.isolation.enabled` задание может получить отдельную рабочую копию. Способ её создания зависит от `isolation.backend`, платформы и окружения, один из вариантов — Git worktree. В терминале `/agents` открывает настройки определений, включая модель, переключение модели перед правками (prewalk) и советника. `/hub` показывает запущенных и завершившихся подагентов. [Инструмент task](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/task/index.ts) · [Настройки изоляции](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/task/settings.ts) · [Agent Hub](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/agent-hub.md) · [Настройки агента](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/task-agent-discovery.md)

### Пять агентов, встроенных в 19.4.11

| Агент | Назначение | Модель из определения |
| --- | --- | --- |
| `scout` | Быстро изучает код, ищет файлы и закономерности, возвращает краткую выжимку. [Промпт](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/prompts/agents/scout.md) | `@smol` |
| `reviewer` | Ревью кода со структурированными замечаниями и итоговым вердиктом. Может делегировать поиск `scout`. [Промпт](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/prompts/agents/reviewer.md) | `@slow` |
| `security-reviewer` | Проверяет репозиторий на проблемы безопасности в режиме чтения, возвращает находки с доказательствами. [Промпт](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/prompts/agents/security-reviewer.md) | Определяется общими правилами выбора модели подагента |
| `task` | Универсальный исполнитель многошаговых задач. Определение допускает вложенное делегирование. [Встроенное определение](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/task/agents.ts) | `@task` |
| `sonic` | Простые механические изменения или сбор данных. [Встроенное определение](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/task/agents.ts) | `@smol` |

**Роль модели** — привязка задачи к конкретной модели в настройках `modelRoles`. Например, `@default` задаёт общую модель, `@smol` — быструю, `@slow` — модель для задач с рассуждением, `@task` — модель для делегирования. Есть роли для планирования, советника, работы с изображениями, поиска и других функций. `task` как инструмент запускает дочернюю сессию, `task` как имя агента выбирает её инструкции, `@task` как роль участвует в выборе модели. Реальный выбор зависит от настроек, доступных провайдеров и правил подстановки. [Реестр ролей](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/config/model-roles.ts) · [Выбор модели подагента](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/task-agent-discovery.md)

**Свой агент** описывается Markdown-файлом с YAML-шапкой. В ней задаются имя, описание и при необходимости модель, инструменты, разрешённые дочерние агенты и схема ответа. Текст файла задаёт системные инструкции. Источники в порядке убывания приоритета — ближайшая проектная `.omp/agents/`, `agents/` активного профиля, подключённые расширения OMP, агенты поддерживаемых marketplace-плагинов и встроенные определения. При совпадении имени действует первое найденное определение. [Формат и приоритеты](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/task-agent-discovery.md) · [Код поиска](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/task/discovery.ts)

## Инструменты и способы запуска

| Группа | Что входит в поставку |
| --- | --- |
| Работа с файлами и кодом | `read`, `edit`, `write`, `grep`, `glob`, поиск по описанию `find`, анализ и правки AST, запросы к LSP |
| Выполнение | `bash` для команд в оболочке, `eval` для Python/JS с помощниками для браузера и рабочего стола, `debug` для DAP |
| Координация и поиск | `task`, `wait`, `todo`, `ask`, `web_search` |
| Дополнительные возможности | Работа с GitHub и GitLab, контрольные точки, заметки контекста, память и управление навыками |

Каталог включает возможности, зависящие от настроек, платформы, модели или доступного сервиса. Набор конкретной сессии ограничивают режим запуска, настройки профиля и проекта, `--tools` или `--no-tools`. Расширения и MCP-серверы могут зарегистрировать свои инструменты. Политика подтверждений отдельно решает, требуется ли согласие на конкретный вызов. [Каталог инструментов](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/tools/builtin-names.ts) · [Как формируется набор сессии](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/tools/registry.ts) · [Подтверждения](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/approval-mode.md)

| Интерфейс | Как используется |
| --- | --- |
| Терминальный интерфейс (TUI) | Обычный запуск `omp` в терминале. Интерактивный чат, выбор модели, команды с `/`, дерево истории и подтверждения. |
| Одноразовый запуск | `omp -p` или `--mode text` — текстовый результат. `--mode json` — события в машинно-читаемом виде. |
| RPC по stdin/stdout | `--mode rpc` и `--mode rpc-ui` для программного управления. Вариант `rpc-ui` также передаёт UI-события для приложения-клиента. |
| ACP | `omp acp` или `--mode acp` для редактора, поддерживающего Agent Client Protocol. |
| SDK | Программное создание сессии через `createAgentSession()` и подписка на её события. |

[Режимы CLI](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/cli-reference.md#output-modes---mode) · [RPC и форматы сообщений](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/rpc.md) · [SDK](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/sdk.md)

В TUI `/plan` включает подготовку плана перед изменениями, `/goal` сохраняет цель и позволяет продолжать работу над ней, а `/loop` повторяет запрос с ограничением по числу повторов, времени или условию. `/vibe` открывает прямое общение с сохраняемыми сессиями подагентов с набором инструментов для чтения. Advisor при включении наблюдает за ходом работы и может дать основному агенту рекомендации через отдельную модель. [Режимы чата](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/slash-commands/builtin-modes.ts) · [Vibe mode](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/vibe-mode.md) · [Советник](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/advisor-watchdog.md)

### Что было доступно при запуске из `omp-gui`

В свежей сессии `omp --mode rpc-ui --no-session --approval-mode always-ask --model experiential/qwen4-35b-a3b-uncensored` ответ `get_state` показал 12 инструментов в `dumpTools` — `read`, `bash`, `edit`, `ask`, `eval`, `glob`, `grep`, `task`, `wait`, `todo`, `web_search`, `write`. На момент запроса `get_subagents` список запущенных подагентов был пуст. [Запрос состояния и список подагентов](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/rpc.md)

В этом же запуске `get_available_commands` вернул 57 доступных через RPC команд. В списке — 51 встроенная команда, навык `/skill:autopilot`, команда расширения `/autoresearch`, пользовательские `/green`, `/review`, `/annotate` и файловая `/init`. Каталог `get_available_models` для проверенного профиля содержал 78 записей. Для выбранной модели Experiential интерфейс перечислил уровни рассуждения `off`, `auto`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Это снимок для конкретной папки, профиля и режима запуска. В терминале свой набор команд, в том числе `/agents`, `/hub`, `/tree` и `/plan`. [Команды RPC](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/rpc.md#available-commands) · [Команды сессии в TUI](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/slash-commands/builtin-session.ts) · [Команды режимов в TUI](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/src/slash-commands/builtin-modes.ts)

## Настройки, контекст и история

Типовые пользовательские пути относятся к профилю по умолчанию. Именованный профиль `omp --profile <имя>` использует `~/.omp/profiles/<имя>/agent/`. Переопределения корня тоже учитываются. Проектные настройки ищутся относительно рабочей папки. Профильные и проектные настройки объединяются с CLI-слоями `--config`, настройками текущего процесса и переменными окружения, которые объявлены для отдельных параметров. [Правила поиска и приоритеты](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/config-usage.md)

| Где | Что хранится или загружается |
| --- | --- |
| `~/.omp/agent/config.yml`, `.omp/config.yml` | Параметры OMP на уровне пользователя и проекта. Дополнительные источники настроек зависят от включённых провайдеров обнаружения. [Настройки](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/config-usage.md#4-settings-resolution-model-srcconfigsettingsts) |
| `~/.omp/agent/models.yml` | Пользовательские провайдеры и модели, включая локальные и OpenAI-совместимые серверы. [Конфигурация моделей](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/models.md) |
| `AGENTS.md`, `.omp/AGENTS.md` | Инструкции для сессии, обнаруживаемые по её рабочей папке. [Контекст проекта](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/context-files.md) |
| `agents/*.md`, `skills/*/SKILL.md` | Определения подагентов и повторяемые инструкции для самой модели. [Подагенты](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/task-agent-discovery.md) · [Навыки](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/skills.md) |
| `commands/`, `prompts/`, `tools/`, `hooks/`, расширения | Команды человека, шаблоны, пользовательские инструменты, обработчики событий и расширения API. Пакеты расширений могут поставлять эти ресурсы вместе. [Загрузка расширений](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/extension-loading.md) · [API расширений](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/extensions.md) |
| `~/.omp/agent/mcp.json`, `.omp/mcp.json` | Подключения к MCP-серверам, которые предоставляют внешние инструменты и ресурсы. [MCP](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/mcp-config.md) |
| `~/.omp/agent/sessions/<encoded-cwd>/*.jsonl` | Сохранённые чаты по рабочим папкам. Записи образуют дерево с ветками и содержат, среди прочего, сообщения, смену модели и итоги сжатия контекста. Крупные объекты могут храниться в `blobs/`. [Формат сессии](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/session.md) |

Сжатие контекста подставляет сводку в запросы к модели вместо части старых сообщений. Навигация по дереву, продолжение, ответвление и экспорт работают с сохранённой сессией. Отдельная долговременная память имеет собственные настройки и по умолчанию выключена. [Сжатие](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/compaction.md) · [Операции с сессиями](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/session-operations-export-share-fork-resume.md) · [Память](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/packages/coding-agent/README.md#memory-backends)

## Команды для ориентации

| Где | Команды |
| --- | --- |
| Оболочка | `omp --version`, `omp --help`, `omp --list-models`, `omp --continue`. Подкоманды `omp config`, `omp models`, `omp plugin`, `omp skill`, `omp stats` и `omp worktree` имеют собственные разделы справки. [CLI](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/cli-reference.md) |
| В чате TUI | `/model`, `/settings`, `/agents`, `/hub`, `/skills`, `/mcp`, `/plan`, `/resume`, `/tree`, `/compact`, `/export`. [Справка проекта](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/README.md) · [Реестр slash-команд](https://github.com/can1357/oh-my-pi/blob/466650e50829dfbc461ec28540dc2394d9cabe0f/docs/slash-command-internals.md) |

## Как с этим связан Relay

Relay — веб-клиент в этой папке. Его сервер на Bun запускает отдельный `omp --mode rpc-ui` для каждой вкладки чата и передаёт события в React по WebSocket. Инструменты, подагенты и сессии обслуживает запущенный OMP. При настройках по умолчанию клиент пытается выбрать указанную модель Experiential для нового чата, когда модель доступна. Веб-клиент предоставляет свои меню и действия через RPC, а полный терминальный интерфейс открывается командой `omp`. [README Relay](README.md) · [Запуск процесса](server/omp-process.ts) · [Управление чатами и выбор модели](server/chats.ts) · [WebSocket](server/index.ts)
