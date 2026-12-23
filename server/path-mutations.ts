import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

// Даже ещё не созданный файл может находиться в каталоге, доступном через ссылку.
async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = dirname(path);
    return parent === path ? path : join(await canonicalPath(parent), basename(path));
  }
}

const mutations = new Map<string, Promise<unknown>>();

export async function serializePathMutation<T>(path: string, action: () => Promise<T>): Promise<T> {
  const canonical = await canonicalPath(resolve(path));
  const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  const previous = mutations.get(key);
  const pending = previous ? previous.then(action, action) : action();
  mutations.set(key, pending);
  try {
    return await pending;
  } finally {
    if (mutations.get(key) === pending) mutations.delete(key);
  }
}
