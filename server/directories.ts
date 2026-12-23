import { mkdir, readdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export interface DirectoryListing {
  /** Существующая папка; при несуществующем запросе — ближайший существующий предок. */
  path: string;
  parent?: string;
  dirs: string[];
  /** Запрошенная папка, которой ещё нет, если `path` остановился на предке. */
  missing?: string;
}

export async function listDirectories(requested?: string): Promise<DirectoryListing> {
  const requestedPath = resolve(requested?.trim() || (process.env.OMP_WORKSPACE ?? process.cwd()));
  let target = requestedPath;
  for (;;) {
    const info = await stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
      throw new Error(`Не удалось открыть папку: ${target}. ${error.message}`, { cause: error });
    });
    if (info) {
      if (!info.isDirectory()) throw new Error('Это не папка: ' + target);
      break;
    }
    const parent = parentOf(target);
    if (!parent) throw new Error('Папка не найдена: ' + requestedPath);
    target = parent;
  }
  const entries = await readdir(target, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`Не удалось прочитать содержимое папки: ${target}. ${error.message}`, { cause: error });
  });
  return {
    path: target,
    parent: parentOf(target),
    dirs: entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b, 'ru', { numeric: true })),
    ...(target === requestedPath ? {} : { missing: requestedPath }),
  };
}

export async function createDirectory(requested?: string, name?: string): Promise<{ path: string }> {
  if (!requested?.trim() && !name?.trim()) throw new Error('Укажите путь новой папки.');
  const target = resolve(requested?.trim() || (process.env.OMP_WORKSPACE ?? process.cwd()), name?.trim() ?? '');
  try {
    await mkdir(target, { recursive: true });
  } catch (error) {
    throw new Error('Не удалось создать папку: ' + (error instanceof Error ? error.message : String(error)));
  }
  return { path: target };
}

function parentOf(path: string): string | undefined {
  const parent = dirname(path);
  return parent === path ? undefined : parent;
}