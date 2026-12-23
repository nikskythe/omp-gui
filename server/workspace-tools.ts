import { open, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { resolveLaunch } from './omp-process';
import { activeProfileOf, type ChatSnapshot, type Frame } from './types';

export async function collectCommand(argv: string[], cwd: string, input?: string) {
  const child = Bun.spawn(argv, {
    cwd, windowsHide: true, stdout: 'pipe', stderr: 'pipe',
    stdin: input === undefined ? 'ignore' : new Blob([input]),
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const timer = setTimeout(() => child.kill(), 15_000);
  async function collect(stream: ReadableStream<Uint8Array>) {
    let size = 0;
    let text = '';
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 512 * 1024) { child.kill(); throw new Error('Вывод превышает 512 КиБ.'); }
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  }
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, collect(child.stdout), collect(child.stderr)]);
    if (code !== 0) throw new Error(stderr.trim() || `Команда завершилась с кодом ${code}.`);
    return stdout;
  } finally { clearTimeout(timer); }
}

export async function ompWorkspaceTool(frame: Frame, chat: ChatSnapshot) {
  const { cwd } = chat.info;
  const profile = activeProfileOf(chat.info);
  const argv = resolveLaunch();
  if (profile) argv.push('--profile', profile);
  if (frame.action === 'config') {
    if (frame.scope !== undefined && frame.scope !== 'global' && frame.scope !== 'project') throw new Error('Неизвестный уровень настроек.');
    argv.push('config', 'list', '--json');
    if (frame.scope) argv.push('--scope', String(frame.scope));
    return JSON.parse(await collectCommand(argv, cwd));
  }
  if (frame.action === 'edit_config') {
    const configDir = (await collectCommand([...argv, 'config', 'path'], cwd)).trim();
    const file = frame.scope === 'project' ? join(cwd, '.omp', 'config.yml')
      : join(configDir, frame.scope === 'models' ? 'models.yml' : 'config.yml');
    if (!isAbsolute(file) || !await Bun.file(file).exists()) throw new Error('Файл не найден: ' + file);
    const editor = process.platform === 'win32' ? 'notepad.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = Bun.spawn([editor, file], { cwd, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    child.unref();
    return file;
  }
  if (frame.action === 'config_set' && typeof frame.key === 'string' && /^[\w.-]+$/.test(frame.key) && !frame.key.startsWith('-') &&
    typeof frame.value === 'string' && !frame.value.includes('\0') && !frame.value.startsWith('-')) {
    // Do not return CLI output: `config set` may echo a credential.
    await collectCommand([...argv, 'config', 'set', frame.key, frame.value], cwd).catch(() => {
      throw new Error('OMP не сохранил настройку. Проверьте ключ и формат значения.');
    });
    return;
  }
  if (frame.action === 'plugins') return collectCommand([...argv, 'plugin', 'list'], cwd);
  if ((frame.action === 'enable' || frame.action === 'disable') && typeof frame.name === 'string' &&
    /^[\w@][\w@./-]*$/.test(frame.name)) return collectCommand([...argv, 'plugin', frame.action, frame.name], cwd);
  if (frame.action === 'models') return JSON.parse(await collectCommand([...argv, 'models', '--json'], cwd));
  if (frame.action === 'secrets_list') {
    const [storage, ...entries] = (await collectCommand([...argv, 'secrets', 'list'], cwd)).trimEnd().split(/\r?\n/);
    return { storage, names: entries.map(entry => entry.split('\t', 1)[0]) };
  }
  if ((frame.action === 'secrets_add' || frame.action === 'secrets_rm') && typeof frame.name === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(frame.name)) {
    const adding = frame.action === 'secrets_add';
    const value = adding && typeof frame.value === 'string' ? frame.value : undefined;
    if (adding && !value) throw new Error('Введите значение секрета.');
    await collectCommand([...argv, 'secrets', adding ? 'add' : 'rm', frame.name, ...(adding ? ['--stdin'] : [])], cwd, value)
      .catch(() => { throw new Error('OMP не изменил секрет. Проверьте имя и доступность хранилища.'); });
    return;
  }
  throw new Error('Неизвестное действие OMP.');
}

function within(root: string, path: string) {
  const rel = relative(root, path);
  return rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

export async function localArtifact(chat: ChatSnapshot, name: unknown) {
  const file = chat.state?.sessionFile;
  const id = chat.info.sessionId;
  if (!file?.endsWith('.jsonl') || !/^[\w-]+$/.test(id)) throw new Error('У сессии нет каталога артефактов.');
  const native = resolve(file.slice(0, -6), 'local');
  const path = process.platform === 'win32' && native.length >= 180 ? join(tmpdir(), 'omp-local', id) : native;
  if (name === undefined) {
    try {
      return (await readdir(path, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
  if (typeof name !== 'string' || name.includes('\0') || /[/\\:]/.test(name) || name === '.' || name === '..') throw new Error('Недопустимое имя файла.');
  const root = await realpath(path);
  const expected = join(await realpath(dirname(path)), basename(path));
  if (relative(expected, root)) throw new Error('Каталог артефактов перенаправлен.');
  const target = await realpath(join(root, name));
  if (!within(root, target)) throw new Error('Файл находится вне каталога артефактов.');
  const handle = await open(target, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('Можно открыть только текстовый файл до 256 КиБ.');
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytes.subarray(0, bytesRead).includes(0)) throw new Error('Двоичный файл нельзя открыть как текст.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
  } finally { await handle.close(); }
}

export async function gitWorkspace(frame: Frame, chat: ChatSnapshot): Promise<string> {
  const cwd = chat.info.cwd;
  const root = (await collectCommand(['git', 'rev-parse', '--show-toplevel'], cwd)).trimEnd();
  const run = (args: string[], input?: string) => collectCommand(['git', '--literal-pathspecs', ...args], root, input);
  if (frame.action === 'status') return run(['status', '--porcelain=v2', '--branch', '--no-renames', '-z']);
  const file = frame.file;
  if (frame.action === 'diff') {
    if (typeof file !== 'string' || !within(root, resolve(root, file))) throw new Error('Недопустимый путь Git.');
    return run(['diff', '--no-ext-diff', '--no-textconv', ...(frame.staged === true ? ['--cached'] : []), '--', file]);
  }
  if (chat.state?.isStreaming || chat.state?.isCompacting) throw new Error('Дождитесь завершения работы агента.');
  const conflictError = 'Сначала разрешите конфликты и добавьте результат в индекс.';
  if (frame.action === 'commit' && typeof frame.message === 'string' && frame.message.trim() && !frame.message.includes('\0')) {
    if (await run(['ls-files', '--unmerged', '-z'])) throw new Error(conflictError);
    return run(['commit', '-F', '-'], frame.message);
  }
  if (typeof file !== 'string' || !within(root, resolve(root, file))) throw new Error('Недопустимый путь Git.');
  const unmerged = await run(['ls-files', '--unmerged', '-z', '--', file]);
  if (frame.action === 'resolve') {
    // A displayed path can become a directory. Do not mark unrelated descendants as resolved.
    if (!unmerged || !unmerged.split('\0').every(record => !record || record.slice(record.indexOf('\t') + 1) === file)) {
      throw new Error('Список конфликтов изменился. Обновите статус Git.');
    }
    // Unmerged paths are already tracked; do not stage new files if a directory took its place.
    return run(['add', '-u', '--', file]);
  }
  if (unmerged) throw new Error(conflictError);
  if ((frame.action === 'hunk' || frame.action === 'undo_hunk') && typeof frame.index === 'number' &&
    Number.isInteger(frame.index) && frame.index >= 0 && typeof frame.version === 'string') {
    const staged = frame.staged === true;
    const diff = await run(['diff', '--no-ext-diff', '--no-textconv', ...(staged ? ['--cached'] : []), '--', file]);
    if (createHash('sha256').update(diff).digest('hex') !== frame.version) throw new Error('Diff изменился. Откройте его заново.');
    const [header, ...hunks] = diff.split(/(?=^@@ -\d)/m);
    if (!hunks[frame.index] || !/^diff --git /.test(header) || /^(?:new file mode|deleted file mode|old mode|new mode)/m.test(header)) {
      throw new Error('Этот фрагмент нельзя перенести отдельно.');
    }
    if (frame.action === 'undo_hunk') {
      if (staged || frame.confirmed !== true || (header.match(/^diff --git /gm)?.length ?? 0) !== 1 ||
        /^diff --git /m.test(hunks.join('')) || /^(?:rename|copy|similarity|dissimilarity) /m.test(header)) {
        throw new Error('Отменять можно только подтверждённый фрагмент рабочей копии.');
      }
      const patch = header + hunks[frame.index];
      await run(['apply', '--reverse', '--check', '-'], patch);
      return run(['apply', '--reverse', '-'], patch);
    }
    return run(['apply', '--cached', ...(staged ? ['--reverse'] : []), '-'], header + hunks[frame.index]);
  }
  if (frame.action === 'stage' || frame.action === 'unstage') {
    return run(frame.action === 'stage' ? ['add', '--', file] : ['reset', '-q', '--', file]);
  }
  throw new Error('Неизвестное действие Git.');
}
