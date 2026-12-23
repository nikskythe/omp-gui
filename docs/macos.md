# Relay на macOS

Relay — локальный веб-интерфейс для установленного [oh-my-pi](https://github.com/can1357/oh-my-pi). Он не включает OMP и не хранит ключи провайдеров в репозитории.

## Требования

- macOS с поддерживаемой Bun архитектурой (Apple Silicon или Intel);
- [Bun](https://bun.sh/);
- установленный OMP CLI `@oh-my-pi/pi-coding-agent`;
- браузер с поддержкой WebSocket.

Для функций видео дополнительно нужны `ffmpeg` и `ffprobe`; для режима «кадры + речь» нужна команда `whisper` и модель Whisper.

## Установка

Установите инструменты:

```sh
xcode-select --install
curl -fsSL https://bun.sh/install | bash
```

Перезапустите Terminal или загрузите профиль shell, чтобы команда `bun` появилась в `PATH`. Затем установите OMP именно как Bun-пакет:

```sh
bun install -g @oh-my-pi/pi-coding-agent
omp --version
```

Relay запускает `dist/cli.js` через Bun. Установка OMP готовым бинарником может не содержать этот файл; в таком случае используйте установку выше или явно задайте `OMP_CLI`:

```sh
export OMP_CLI="$HOME/.bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js"
```

Проверьте, что путь существует:

```sh
test -f "$OMP_CLI" && echo "OMP_CLI OK"
```

## Запуск готовой сборки

```sh
git clone <URL-РЕПОЗИТОРИЯ> omp-gui
cd omp-gui
bun install --frozen-lockfile
bun run build
bun run start
```

Откройте <http://127.0.0.1:3777/>. Остановить сервер можно `Ctrl+C`.

## Разработка

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
bun run dev
```

В режиме разработки интерфейс Vite доступен на <http://127.0.0.1:5173/>. Сервер Relay остаётся на порту `3777`.

## Настройка

Переменные можно экспортировать в текущем shell или хранить в локальном `.env`, который не коммитится:

```sh
export OMP_WORKSPACE="$HOME/Projects"
export OMP_GUI_PORT=3777
# Для доступа не только с localhost используйте HTTPS reverse proxy и длинный токен.
export OMP_GUI_TOKEN="replace-with-a-long-random-value"
```

Полный список переменных — в корневом `README.md`; безопасный шаблон — в `.env.example`. Не вставляйте API-ключи, OAuth-файлы, сессии OMP или реальные email в Git.

## Решение проблем

- `Не найден dist/cli.js OMP`: проверьте `OMP_CLI` и наличие файла по указанному пути.
- `bun: command not found`: перезапустите shell после установки Bun или добавьте `~/.bun/bin` в `PATH`.
- Порт занят: задайте другой `OMP_GUI_PORT`, например `OMP_GUI_PORT=3778 bun run start`.
- Браузер не подключается: проверьте `/healthz`, что сервер слушает `127.0.0.1`, и что другой процесс не занял порт.
- Функции OMP отсутствуют: Relay использует возможности версии установленного OMP. Запустите `omp --version` и обновите пакет при необходимости.

Windows-лаунчер `Start Relay.cmd` на macOS не используется; запускайте команды Bun из Terminal.
