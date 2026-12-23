import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { ompFeature, OmpFeatureUnavailableError } from '../server/omp-feature';

async function dropSession(cli: string, root: string, candidate: string, id: string, profile?: string) {
  const { internal: load, external } = ompFeature(cli, 'безопасное удаление сессии');
  if (profile) {
    const { setProfile } = await external<{ setProfile(profile?: string): void }>('@oh-my-pi/pi-utils/dirs', 'setProfile');
    setProfile(profile === 'default' ? undefined : profile);
  }
  const { FileSessionStorage, tryAcquireSessionLease } = await load<{
    FileSessionStorage: new () => { deleteSessionWithArtifacts(path: string): Promise<void> };
    tryAcquireSessionLease(id: string): { release(): void } | null;
  }>('src/session/session-storage.ts', 'FileSessionStorage', 'FileSessionStorage.prototype.deleteSessionWithArtifacts', 'tryAcquireSessionLease');
  const { readSessionHeaderIdSync } = await load<{ readSessionHeaderIdSync(path: string): string | undefined }>(
    'src/session/session-header-id.ts', 'readSessionHeaderIdSync',
  );
  const lease = tryAcquireSessionLease(id);
  if (!lease) throw new Error('Сессию держит другой процесс OMP.');
  try {
    const path = await realpath(candidate);
    const rel = relative(await realpath(root), path);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || dirname(rel) === '.' ||
      dirname(dirname(rel)) !== '.' || !path.endsWith('.jsonl') || !(await lstat(candidate)).isFile()) {
      throw new Error('Файл сессии находится вне каталога истории.');
    }
    if (readSessionHeaderIdSync(path) !== id) throw new Error('Файл сессии изменился. Обновите историю.');
    await new FileSessionStorage().deleteSessionWithArtifacts(path);
  } finally { lease.release(); }
}

const [, , cli, root, candidate, id, profile] = process.argv;
try {
  await dropSession(cli, root, candidate, id, profile);
} catch (error) {
  if (!(error instanceof OmpFeatureUnavailableError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
