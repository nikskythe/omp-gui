import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { errorText } from './omp-process';

const DEFAULT_PORT = 4317;
const STARTUP_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 2_000;

export interface CouncilProcess {
  close(): Promise<void>;
}

function portOf() {
  const value = Number(process.env.OMP_COUNCIL_PORT ?? DEFAULT_PORT);
  return Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : DEFAULT_PORT;
}

function directories() {
  const configured = process.env.OMP_COUNCIL_DIR?.trim();
  if (configured) return [resolve(process.cwd(), configured)];
  return [
    resolve(process.cwd(), '../council'),
    resolve(homedir(), 'Desktop/relay/council'),
  ];
}

async function reachable(url: string) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(500) });
    return response.status < 500;
  } catch {
    return false;
  }
}

async function waitFor(url: string, child: Bun.Subprocess) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return false;
    if (await reachable(url)) return true;
    const delay = Promise.withResolvers<void>();
    setTimeout(delay.resolve, 250);
    await delay.promise;
  }
  return false;
}

async function stopChild(child: Bun.Subprocess) {
  if (child.exitCode !== null) return;
  try { child.kill('SIGTERM'); } catch { return; }
  const deadline = new Promise<void>(resolve => setTimeout(resolve, STOP_TIMEOUT_MS));
  await Promise.race([child.exited.then(() => undefined), deadline]);
  if (child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch { /* the process may have exited between checks */ }
  }
  await child.exited.catch(() => {});
}

/** Starts the separate Council app when its project is available next to Relay. */
export async function startCouncil(): Promise<CouncilProcess | undefined> {
  if (process.env.OMP_COUNCIL_AUTO_START === '0') return;
  const port = portOf();
  const url = `http://127.0.0.1:${port}/`;
  if (await reachable(url)) {
    console.log(`Relay Council уже запущен на ${url}`);
    return;
  }

  const candidates = directories();
  let directory: string | undefined;
  let packageData: { scripts?: Record<string, string> } | undefined;
  for (const candidate of candidates) {
    const packageFile = join(candidate, 'package.json');
    if (!await Bun.file(packageFile).exists()) continue;
    try {
      packageData = await Bun.file(packageFile).json() as { scripts?: Record<string, string> };
      directory = candidate;
      break;
    } catch (error) {
      console.warn(`Relay Council: не удалось прочитать ${packageFile}: ${errorText(error)}`);
    }
  }
  if (!directory || !packageData) {
    console.warn(`Relay Council не запущен: проект не найден. Проверены: ${candidates.join(', ')}. Укажите OMP_COUNCIL_DIR или отключите автозапуск через OMP_COUNCIL_AUTO_START=0.`);
    return;
  }

  const script = packageData.scripts?.start ? 'start' : packageData.scripts?.dev ? 'dev' : undefined;
  if (!script) {
    console.error(`Relay Council не запущен: в ${join(directory, 'package.json')} нет scripts.start или scripts.dev.`);
    return;
  }
  const bun = process.env.OMP_BUN ?? process.execPath;
  const args = ['run', script];
  if (script === 'dev') args.push('--', '--host', '127.0.0.1', '--port', String(port));
  const child = Bun.spawn([bun, ...args], {
    cwd: directory,
    env: { ...process.env, RELAY_PORT: String(port) },
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    windowsHide: true,
  });
  if (!await waitFor(url, child)) {
    await stopChild(child);
    console.error(`Relay Council не запустился на ${url}. Проект: ${directory}, команда: bun ${args.join(' ')}`);
    return;
  }
  console.log(`Relay Council запущен на ${url}`);
  void child.exited.then(code => {
    if (code !== 0) console.error(`Relay Council завершился (код ${code}).`);
  });
  return { close: () => stopChild(child) };
}
