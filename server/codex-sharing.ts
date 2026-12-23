import { homedir } from 'node:os';
import { join } from 'node:path';
import { collectCommand } from './workspace-tools';

// Only the local Windows operator can change sharing. No account IDs, paths,
// shell commands or gateway credentials are accepted from the browser.
export async function codexSharing(action: unknown, local: boolean) {
  if (!local || process.platform !== 'win32') {
    if (action === 'status') return null;
    throw new Error('Управление общим доступом доступно только на этом ПК.');
  }
  if (action !== 'status' && action !== 'exclude' && action !== 'include') {
    throw new Error('Неизвестное действие общего доступа.');
  }
  const dir = join(homedir(), '.codex', 'omp-gateway');
  if (!await Bun.file(join(dir, 'sharing.ts')).exists()) {
    if (action === 'status') return null;
    throw new Error('Общий шлюз Codex не установлен.');
  }
  const ps = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const result = JSON.parse(await collectCommand([ps, '-NoProfile', '-NonInteractive', '-File',
      join(dir, 'auth.ps1'), '-Sharing', action], dir));
    if (typeof result.account === 'string' && typeof result.excluded === 'boolean' &&
        (action === 'status' || result.excluded === (action === 'exclude'))) {
      return { account: result.account, excluded: result.excluded };
    }
  } catch { /* Do not forward process output to the client. */ }
  throw new Error('Не удалось проверить общий доступ Codex. Откройте «Лимиты» ещё раз.');
}
