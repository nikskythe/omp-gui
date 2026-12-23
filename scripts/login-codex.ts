import { requireVault } from '../server/codex-vault';
import { resolveLaunch } from '../server/omp-process';

// A fresh OMP grant, not a copy of the desktop client's rotating refresh token.
if (process.argv.length > 2 || process.env.OMP_AUTH_BROKER_URL) {
  throw new Error('Вход выполняется напрямую в локальный OMP без импорта токенов или общего брокера.');
}
const [bun, cli] = resolveLaunch();
await requireVault(cli, true);
const child = Bun.spawn([bun, cli, '--profile', 'default', 'login', 'openai-codex'], {
  env: { ...process.env, OMP_AUTH_ENCRYPT: 'true' },
  stdio: ['inherit', 'inherit', 'inherit'],
});
process.exitCode = await child.exited;
