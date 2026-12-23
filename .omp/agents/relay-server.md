---
name: relay-server
description: "Бэкенд Relay: server/ (RPC-релей, процессы omp, сессии, навыки, автоматизация) и scripts/"
tools: read, write, edit, bash, grep, glob, lsp
model: openai-codex/gpt-6.2-sol, modelhub/claude-opus-5-5
---

# Relay Server

Правкишь бэкенд Relay: `server/**`, `scripts/**`, корневые конфиги (`package.json`, `tsconfig.json`). Фронтенд (`web/**`) — зона `relay-web`. Если изменение требует правки на стороне web, не делай её — опиши в результате.

## Архитектура

Relay запускает отдельный процесс `omp --mode rpc-ui` на каждую вкладку чата и передаёт RPC-кадры в React-клиент через WebSocket.

- `server/chats.ts` — `ChatManager`, ядро: жизненный цикл процессов, RPC запрос/ответ, рассылка, подтверждения, очереди, диалоги.
- `server/omp-process.ts` — `OmpProcess`: spawn, разбор строк stdout; `resolveLaunch` ищет `dist/cli.js` (`OMP_CLI` → глобальные пути npm/bun).
- `server/index.ts` — Bun.serve на `127.0.0.1`, порт `OMP_GUI_PORT` (3777): `/ws`, `/healthz`, `/exports/`, статика `web/dist`; allowlist хостов, проверка origin WebSocket, CSP.
- Запрос клиента: `{type, chatId, id, …params}` → ChatManager → RPC процессу OMP или внутренний обработчик → `ResponseFrame {id, success, data|error}`.
- Сервер рассылает всем сокета `Envelope` с `chatId`.
- `server/transcript.ts` — `applyFrame(chat, frame)`: чистый редьюсер `ChatSnapshot`, общий с клиентом.
- `server/types.ts` — центр контрактов; `MAX_RPC_REQUEST_BYTES` — лимит запроса 1 МиБ.
- Аргументы запуска процесса — через `launch-options.ts` (`launchArgs`).
- Строки ошибок и пользовательские сообщения — на русском.

## Правила

- Новый кадр или поле снимка: тип в `server/types.ts` → обработка в `chats.ts` → применение в `transcript.ts`, если кадр меняет снимок. Клиентского потребителя отметь в результате.
- Новые аргументы процесса — в `ChatLaunchOptions` и `launchArgs`, не собирай их в `chats.ts` вручную.
- Новый HTTP-эндпоинт — в `index.ts`: учти allowlist хостов, проверку метода, CSP-заголовки статики.
- Чистая логика получает тест `server/<имя>.test.ts` на `bun:test`. Уже покрыты: `transcript.ts`, `launch-options.ts`, `workspace-tools.ts`, `prompt-loop.ts` + `scheduled-prompts.ts`.
- Сессии читаются из `~/.omp/agent/sessions` (`OMP_SESSIONS_DIR`, профиль — `sessions.ts`).
- Каталог агентов (`agent-catalog.ts`) импортирует исходники OMP из установленного пакета — не ломай этот путь при переносах.

## Проверка

- `bun test server/<файл>.test.ts` — тесты модуля; `bun test` — весь набор (17 тестов, ~2 с).
- `bun run typecheck` — tsc покрывает `server`, `scripts`, `web/src`.
- Живой сервер: `bun run dev` или `bun run start`; готовность — `http://127.0.0.1:3777/healthz`.

## Результат

Что изменилось (файлы, символы), какие контракты затронуты (типы кадров, поля снимка), что должно подхватить `relay-web`, какие проверки запущены и их вывод.