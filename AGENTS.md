# Relay (omp-gui) — карта кода и агенты

Локальный веб-интерфейс для oh-my-pi: Bun-сервер запускает отдельный процесс `omp --mode rpc-ui` на вкладку чата и передаёт RPC-кадры React-клиенту через WebSocket. Продукт — `README.md`; устройство самого OMP — `OMP-STRUCTURE.md`; здесь — карта репозитория, проверки и система агентов `.omp/agents/`.

## Команды

| Команда | Действие |
| --- | --- |
| `bun install` | Зависимости |
| `bun run dev` | Сервер 3777 + Vite 5173 (`scripts/dev.ts`) |
| `bun run typecheck` | `tsc --noEmit` по `server`, `scripts`, `web/src` |
| `bun test` | Тесты `server/*.test.ts` (bun:test, ~2 с) |
| `bun run build` | typecheck + vite build → `web/dist` |
| `bun run start` | Готовая сборка на `127.0.0.1:3777` |
| `bun run probe` | Обнаружение модели Experiential через установленный OMP |

## Архитектура

```text
процесс OMP stdout → OmpProcess (server/omp-process.ts)
  → ChatManager (server/chats.ts) → рассылка Envelope {chatId}
  → WebSocket /ws → RpcClient (web/src/api.ts)
  → редьюсер web/src/state.tsx → applyFrame (server/transcript.ts)
  → ChatSnapshot → компоненты React
```

Контракт живёт в `server/types.ts`; web-клиент импортирует его напрямую (`../../server/types`), а `applyFrame` — единственный редьюсер снимка на обеих сторонах.

Инварианты:

- Процесс `omp --mode rpc-ui` на каждую вкладку; аргументы — через `launch-options.ts`.
- Запрос клиента `{type, chatId, id, …params}` → `ResponseFrame {id, success, data|error}`; лимит запроса `MAX_RPC_REQUEST_BYTES` = 1 МиБ (проверка на обеих сторонах).
- Сервер на `127.0.0.1`, порт `OMP_GUI_PORT` (3777); allowlist хостов, origin-проверка WebSocket и CSP — `server/index.ts`.
- Строки интерфейса и ошибок — на русском.

## Карта файлов

| Область | Файлы |
| --- | --- |
| HTTP/WS-оболочка | `server/index.ts` (`/ws`, `/healthz`, `/exports/`, статика, CSP) |
| Ядро чатов | `server/chats.ts` (процессы, RPC, рассылка, подтверждения, очереди, диалоги) |
| Процессы OMP | `server/omp-process.ts`, `server/launch-options.ts` |
| Контракт и редьюсер | `server/types.ts`, `server/transcript.ts` |
| Сессии и каталоги | `server/sessions.ts`, `server/agent-catalog.ts`, `server/agent-events.ts`, `server/agent-history.ts`, `server/agent-settings.ts`, `server/skills.ts` |
| Автоматизация | `server/prompt-loop.ts`, `server/scheduled-prompts.ts` |
| Прочее серверу | `server/workspace-tools.ts` (git), `server/diagnostics.ts` (`/stats`, `/perf`) |
| Клиент: состояние | `web/src/state.tsx`, `web/src/api.ts`, `web/src/main.tsx`, `web/src/App.tsx` |
| Клиент: компоненты | `web/src/components/` (чат, панели, диалоги), `web/src/style.css` |
| Клиент: утилиты | `web/src/shortcuts.ts`, `web/src/panel-layout.ts`, `web/src/images.ts` |
| Скрипты | `scripts/dev.ts`, `scripts/probe.ts`, `scripts/drop-session.ts`, `scripts/launch-windows.ps1` |
| Тесты | `server/transcript.test.ts`, `server/launch-options.test.ts`, `server/workspace-tools.test.ts`, `server/automation.test.ts` |

## Агенты

Проектные определения — `.omp/agents/*.md` (обнаруживаются OMP и каталогом агентов самого Relay для папки репозитория). Приоритет: проектные > пользовательские (`~/.omp/agent/agents/`) > встроенные.

| Агент | Роль | Модель (первая — основная, остальные — запас) | Зона |
| --- | --- | --- | --- |
|`relay-architect`|Декомпозиция задачи на срезы, карта контрактов (только чтение)|`modelhub/claude-opus-5-5` → `openai-codex/gpt-6.3-astra`|—|
| `relay-server` | Бэкенд | `openai-codex/gpt-6.2-sol` → `modelhub/claude-opus-5-5` | `server/**`, `scripts/**`, корневые конфиги |
|`relay-web`|Фронтенд|`openai-codex/gpt-6.3-astra` → `openai-codex/gpt-6.2-astra`|`web/**`, `vite.config.ts`|
| `relay-integrator` | Сквозные задачи, общие контракты, слияние срезов | `modelhub/claude-opus-5-5` → `openai-codex/gpt-6.2-sol` | `server/types.ts`, `server/transcript.ts`, `web/src/api.ts`, `web/src/state.tsx` |
| `relay-qa` | Проверка и регрессионные тесты | `deepseek/deepseek-flash` → `experiential/qwen4-35b-a3b-uncensored` | `server/*.test.ts`, прогон команд |

Модель задаётся полем `model:` в шапке `.omp/agents/*.md`: точные селекторы `provider/model`, список — цепочка на случай недоступности; переопределить можно в каталоге агентов GUI (`task.agentModelOverrides`).

Встроенные агенты OMP не дублируются: `task` (универсальный исполнитель), `scout` (разведка), `reviewer` (ревью), `security-reviewer` (безопасность), `sonic` (механические правки). В текущем профиле `task.disabledAgents` исключает `task`, `scout`, `reviewer`, `sonic`; `security-reviewer` и `task` закреплены за `experiential/qwen4-…`. Этап ревью в оркестрации требует включённого `reviewer`.

## Оркестрация

- Задача в одном дереве → один исполнитель: `relay-server` или `relay-web`.
- Контракт или обе стороны → `relay-integrator`.
- Крупная задача → `relay-architect` (план срезов) → параллельно `relay-server` ∥ `relay-web` → `relay-integrator` (слияние) → `relay-qa` → `reviewer`.
- Изменение контракта — полный цикл: тип в `types.ts` → отправитель в `chats.ts` → `applyFrame` → потребитель в web.
- После любых правок: `bun run typecheck` + затронутые тесты; поведение — `bun run build` и проверка экрана через `bun run dev`.