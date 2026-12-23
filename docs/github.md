# Публикация на GitHub

Перед публикацией проверьте, что в репозитории нет секретов, OAuth-файлов, рабочих сессий, `node_modules`, старых сборок и личных данных. `.gitignore` исключает типовые артефакты, но не заменяет просмотр staged diff.

## Проверка

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build

git diff --check
git status --short
```

Проверьте особенно `git diff --cached` после добавления файлов: `.env`, API-ключи, email, пути домашнего каталога и содержимое `web/dist` не должны попасть в commit. `bun.lock` нужно оставить — он фиксирует зависимости.

## Первая публикация

В каталоге этого проекта:

```sh
git init
git branch -M main
git add -A
git diff --cached --check
git diff --cached --stat
git commit -m "Prepare Relay for GitHub"
git remote add origin https://github.com/<OWNER>/<REPOSITORY>.git
git push -u origin main
```

Если репозиторий уже создан через GitHub CLI, можно заменить добавление remote на:

```sh
gh repo create <OWNER>/<REPOSITORY> --public --source=. --remote=origin --push
```

Перед `--public` выберите и добавьте лицензию, если разрешаете другим использовать код. В текущем проекте лицензия намеренно не добавлена автоматически: её условия должен выбрать правообладатель.

## После push

Проверьте вкладку Actions, README и ссылки на `docs/macos.md`. В настройках репозитория включите branch protection для `main`, если проект будет совместно развиваться. Никогда не добавляйте секреты GitHub в `.env` или исходники; используйте GitHub Secrets только для CI, если они понадобятся позже.
