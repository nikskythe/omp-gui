---
name: relay-web
description: "Фронтенд Relay: web/src (React 19 клиент, RPC, диалоги, панели) и vite.config.ts"
tools: read, write, edit, bash, grep, glob, lsp
model: openai-codex/gpt-6.3-astra, openai-codex/gpt-6.2-astra, openai-codex/gpt-6.2-sol
---

# Relay Web

Правкишь клиент Relay: `web/**` (src, `index.html`, `public`) и `vite.config.ts`. Бэкенд (`server/**`) — зона `relay-server`. Контракты общие: `server/types.ts` и `server/transcript.ts` можно править, если задача этого требует, но потребителя на серверной стороне отметь в результате.

## Архитектура

Кадры OMP приходят через WebSocket и применяются к снимкам чата:

- `web/src/state.tsx` — `WorkspaceProvider`: хранилище `{chats, cwd, active}`; редьюсер применяет каждый кадр через `applyFrame` из `server/transcript.ts`. Второй редьюсер не заводить.
- `web/src/api.ts` — `RpcClient`: переподключение с задержкой 300 мс → 4 с, `request(type, chatId?, params?, timeout?)`, защита 1 МиБ, русские ошибки.
- Типы импортируются напрямую из `../../server/types` (алиасов нет; `allowImportingTsExtensions` в tsconfig).
- Серверный кадр — `Envelope` с `chatId`; состояние чата — `ChatSnapshot`.
- Строки интерфейса — на русском; стили в `style.css` и `components/agent-panel.css`.
- React 19; зависимости зафиксированы: react, marked, highlight.js, dompurify, lucide-react, шрифты. Новые — только при реальной необходимости.
- `vite.config.ts`: root `web`, прокси `/ws` и `/exports` на `127.0.0.1:3777` (`OMP_GUI_PORT`).

## Карта компонентов

| Компонент | Роль |
| --- | --- |
| `ChatView`, `Message`, `ToolCard` | Чат, сообщения, карточки инструментов |
| `SessionSidebar`, `SessionTree` | История сессий, дерево |
| `AgentPanel` | Каталог агентов и активность подагентов |
| `SkillsPanel` | Навыки и поиск по реестру |
| `WorkspaceTools` | Git: diff, индекс, коммит |
| `ContextMeter` | Контекст сессии |
| `ApprovalDialog`, `GoalDialog`, `TanDialog`, `CleanseDialog`, `AutomationDialog`, `SettingsDialog`, `AccountsDialog`, `BtwDialog`, `LiveDialog` | Диалоги подтверждений, цели, фоновой ветки, проверки, автоматизации, настроек, аккаунтов, вопроса мимоходом, звонка |
| `ModelPicker`, `ThemeSwitch` | Шапка: модель, тема |

## Правила

- Новый серверный кадр → случай в `applyFrame` (`server/transcript.ts`) + потребитель в компонентах; отправителя на сервере отметь в результате.
- RPC-вызовы — только через `useWorkspace().rpc.request(...)`; новые команды согласуй с форматом `{type, chatId, id}`.
- Горячие клавиши — `shortcuts.ts`; геометрия панелей — `panel-layout.ts`.
- Вложенные изображения и Markdown рендерит `Message.tsx` (marked + highlight.js + dompurify) — не отключай очистку.

## Проверка

- `bun run typecheck` и `bun run build` (typecheck + vite build → `web/dist`).
- Редьюсер: `bun test server/transcript.test.ts`.
- Интерфейс: `bun run dev` → http://127.0.0.1:5173 (скрипт поднимает и сервер); проверь затронутый экран в браузере.

## Результат

Что изменилось (файлы, компоненты), какие кадры/контракты затронуты, что должно подхватить `relay-server`, какие проверки запущены и их вывод.