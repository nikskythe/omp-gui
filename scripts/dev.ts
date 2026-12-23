import { resolve } from 'node:path';
import { RESTART_MESSAGE, SHUTDOWN_MESSAGE } from '../server/lifecycle';

const viteEnv = { ...process.env };
delete viteEnv.OMP_GUI_TOKEN;
const vite = Bun.spawn([process.execPath, resolve(import.meta.dir, '../node_modules/vite/bin/vite.js')], {
  env: viteEnv, stdout: 'inherit', stderr: 'inherit', stdin: 'ignore',
});

const MAX_RETRIES = 6;
const STABLE_MS = 30_000;
const STOP_GRACE_MS = 8_000;
let server: Bun.Subprocess | undefined;
let stopping = false;
let failures = 0;
let retry: ReturnType<typeof setTimeout> | undefined;

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  clearTimeout(retry);
  const current = server;
  const deadline = setTimeout(() => {
    if (current?.exitCode === null) current.kill('SIGKILL');
    if (vite.exitCode === null) vite.kill('SIGKILL');
  }, STOP_GRACE_MS);
  if (current?.exitCode === null) {
    try { current.send(SHUTDOWN_MESSAGE); } catch { /* the child may already be exiting */ }
  }
  if (vite.exitCode === null) vite.kill();
  await Promise.all([current?.exited, vite.exited]);
  clearTimeout(deadline);
  process.exit(code);
}

function startServer() {
  const started = Date.now();
  let restartRequested = false;
  let restartDeadline: ReturnType<typeof setTimeout> | undefined;
  const current = Bun.spawn([process.execPath, resolve(import.meta.dir, '../server/index.ts')], {
    stdout: 'inherit', stderr: 'inherit', stdin: 'ignore',
    ipc(message, child) {
      if (message !== RESTART_MESSAGE || stopping || restartRequested) return;
      restartRequested = true;
      // Relay closes its own listener and children. Only force termination if that hangs.
      restartDeadline = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, STOP_GRACE_MS);
    },
  });
  server = current;
  void current.exited.then(code => {
    clearTimeout(restartDeadline);
    server = undefined;
    if (stopping) return;
    if (restartRequested && code === 0) {
      failures = 0;
      startServer();
      return;
    }
    if (Date.now() - started >= STABLE_MS) failures = 0;
    if (failures >= MAX_RETRIES) {
      console.error(`Relay завершился (код ${code}). Попытки перезапуска исчерпаны; Vite продолжает работать.`);
      return;
    }
    const delay = Math.min(250 * 2 ** failures++, 4000);
    console.error(`Relay завершился (код ${code}); повторный запуск через ${delay} мс.`);
    retry = setTimeout(startServer, delay);
  });
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
if (typeof process.send === 'function') {
  process.on('message', message => { if (message === SHUTDOWN_MESSAGE) void shutdown(); });
  process.on('disconnect', () => void shutdown());
}
startServer();
await shutdown(await vite.exited);
