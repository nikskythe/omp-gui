import { once } from 'node:events';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ompFeature } from './omp-feature';
import { requireVault } from './codex-vault';
import { resolveLaunch } from './omp-process';
import { agentDirectory } from './profile';
import { isCodexLogin, isCodexProfile, type Frame } from './types';

export interface CodexLogin {
  completed: Promise<void>;
  respond(frame: Frame): void;
  close(): void;
}

// A fresh profile may have no model yet. OMP's non-interactive RPC mode requires one,
// so run the installed OMP login controller first, in its own profile-bound process.
export function startCodexLogin(profile: string, providerId: string, notify: (frame: Frame) => void): CodexLogin {
  const [bun, cli] = resolveLaunch();
  const directory = agentDirectory(profile);
  let failure = 'Вход Codex прерван.';
  const child = Bun.spawn([bun, import.meta.path, cli, profile, providerId], {
    cwd: import.meta.dir, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'],
    env: { ...process.env, OMP_PROFILE: profile, PI_PROFILE: profile, PI_CODING_AGENT_DIR: directory },
    ipc(message) {
      const frame = message as Frame;
      if (frame.type === 'extension_ui_request') notify(frame);
      if (frame.type === 'login_error') failure = String(frame.message);
    },
  });
  const timeout = setTimeout(() => {
    failure = 'Истекло время входа в Codex.';
    child.kill('SIGKILL');
  }, 600_000);
  const completed = child.exited.then(async code => {
    if (code !== 0 || !await Bun.file(join(dirname(directory), '.relay-codex')).exists()) throw new Error(failure);
  }).finally(() => clearTimeout(timeout));
  return {
    completed,
    respond(frame: Frame) { child.send({ id: frame.id, value: frame.cancelled ? '' : frame.value }); },
    close() { if (child.exitCode === null) child.kill('SIGKILL'); },
  };
}

interface LoginStorage {
  oauth: {
    login(provider: string, callbacks: {
      onAuth(info: { url: string; launchUrl?: string; instructions?: string }): void;
      onManualCodeInput(signal: AbortSignal): Promise<string>;
      onPrompt(prompt: { message: string; placeholder?: string; riskAcknowledgement?: boolean }): Promise<string>;
    }): Promise<{ type: string } | undefined>;
  };
  close(): void;
}

async function login() {
  const [, , cli, profile, provider] = process.argv;
  if (!process.send || !isCodexProfile(profile) || !isCodexLogin(provider)) throw new Error('Недопустимый профиль Codex.');
  const { external } = ompFeature(cli, 'изолированный вход Codex');
  const dirs = await external<{ setProfile(name: string): void; getAgentDbPath(): string }>(
    '@oh-my-pi/pi-utils/dirs', 'setProfile', 'getAgentDbPath');
  dirs.setProfile(profile);
  const directory = agentDirectory(profile);
  const db = join(directory, 'agent.db');
  if (resolve(dirs.getAgentDbPath()) !== db) throw new Error('OMP выбрал другое хранилище. Вход отменён.');
  await mkdir(directory, { recursive: true });
  // Refuse to open any pre-existing auth database, even an apparently empty one.
  const file = await open(db, 'wx', 0o600);
  await file.close();
  // AuthStorage.create(path) opens the bare SQLite store without enabling encryption.
  // Check the OS vault before issuing a grant: OMP otherwise falls back to plaintext.
  await requireVault(cli, true);
  const { AuthStorage, SqliteAuthCredentialStore } = await external<{
    SqliteAuthCredentialStore: { open(path: string, options: { encrypt: true }): Promise<unknown> };
    AuthStorage: new (store: unknown) => LoginStorage;
  }>('@oh-my-pi/pi-ai/auth-storage', 'AuthStorage', 'SqliteAuthCredentialStore.open');
  const storage = new AuthStorage(await SqliteAuthCredentialStore.open(db, { encrypt: true }));
  try {
    let issuedLink = false;
    const result = await storage.oauth.login(provider, {
      onAuth({ url, launchUrl, instructions }) {
        issuedLink = true;
        process.send!({ type: 'extension_ui_request', id: crypto.randomUUID(), method: 'open_url',
          title: 'Вход в Codex', url, launchUrl, instructions: instructions || 'Войдите в нужный аккаунт в отдельном профиле браузера.' });
      },
      // OMP races the browser callback against an optional paste prompt. Rejecting that
      // prompt immediately also cancels the browser flow. Leave code handling to OMP.
      async onManualCodeInput(signal) {
        if (!signal.aborted) await once(signal, 'abort');
        throw signal.reason;
      },
      async onPrompt(prompt) {
        if (!prompt.riskAcknowledgement) throw new Error('Этот способ входа требует терминала OMP.');
        const id = crypto.randomUUID();
        const reply = Promise.withResolvers<string>();
        process.once('message', (answer: Frame) => reply.resolve(answer.id === id ? String(answer.value ?? '') : ''));
        process.send!({ type: 'extension_ui_request', id, method: 'input', title: prompt.message, placeholder: prompt.placeholder });
        return reply.promise;
      },
    });
    if (!issuedLink || result?.type !== 'oauth') throw new Error('Вход не завершён.');
  } finally { storage.close(); }
  await writeFile(join(dirname(directory), '.relay-codex'), '', { flag: 'wx' });
}

if (import.meta.main) {
  process.on('disconnect', () => process.exit(1));
  try {
    await login();
    process.exit(0);
  } catch (error) {
    // Do not forward provider payloads, callback URLs or credentials to a chat.
    const code = (error as NodeJS.ErrnoException).code;
    process.send?.({ type: 'login_error', message: code === 'EEXIST' ? 'Хранилище уже существует. Вход отменён.'
      : 'Не удалось завершить вход Codex в новом профиле. Проверьте версию OMP и повторите вход.' });
    process.exit(1);
  }
}
