import { Database } from 'bun:sqlite';
import { rm, writeFile } from 'node:fs/promises';
import { homedir, uptime } from 'node:os';
import { join } from 'node:path';
import { ompFeature } from './omp-feature';
import { resolveLaunch } from './omp-process';
import { agentDirectory, codexProfiles } from './profile';

interface Sealed { data: string; salt: string }
interface Cipher { seal(value: string): Sealed; open(value: Sealed): string }

export async function requireVault(cli: string, create: boolean) {
  const { external } = ompFeature(cli, 'шифрование входов Codex');
  const { loadCredentialCipher } = await external<{
    loadCredentialCipher(options: { create: boolean }): Promise<Cipher | undefined>;
  }>('@oh-my-pi/pi-ai/auth/credential-cipher', 'loadCredentialCipher');
  const cipher = await loadCredentialCipher({ create });
  if (!cipher) throw new Error('Недоступно системное хранилище ключей OMP. Запись без шифрования запрещена.');
  return cipher;
}

// Change only the representation, not the login, revision, disable reason or refresh owner.
// A concurrent opener sees either the whole old profile or the whole sealed profile.
export function sealCodexRows(path: string, cipher: Cipher) {
  const db = new Database(path, { readwrite: true, create: false });
  try {
    db.run('PRAGMA busy_timeout = 5000');
    db.run('PRAGMA secure_delete = ON');
    const count = db.transaction(() => {
      const rows = db.query<{ id: number; data: string }, []>(`SELECT id, data FROM auth_credentials
        WHERE provider = 'openai-codex' AND credential_type = 'oauth' AND salt IS NULL`).all();
      const save = db.query('UPDATE auth_credentials SET data = ?, salt = ? WHERE id = ? AND salt IS NULL');
      for (const row of rows) {
        const sealed = cipher.seal(row.data);
        if (cipher.open(sealed) !== row.data) throw new Error('Не удалось проверить шифрование OMP.');
        save.run(sealed.data, sealed.salt, row.id);
      }
      return rows.length;
    }).immediate();
    if (count) db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    return count;
  } finally { db.close(); }
}

// A store opened before migration may have no cipher. Defer until a new boot,
// before either Relay or the desktop gateway opens a long-lived OMP process.
const marker = join(homedir(), process.env.PI_CONFIG_DIR || '.omp', '.relay-seal-codex');
export async function migrateOnColdStart() {
  const pending = Bun.file(marker);
  if (!await pending.exists()) return;
  const scheduled = Number(await pending.text());
  if (!Number.isFinite(scheduled) || Date.now() - uptime() * 1000 <= scheduled) return;
  const cipher = await requireVault(resolveLaunch()[1], false);
  const names = ['default', ...await codexProfiles()];
  for (const name of names) {
    const path = join(agentDirectory(name), 'agent.db');
    if (await Bun.file(path).exists()) sealCodexRows(path, cipher);
  }
  await rm(marker, { force: true });
}

if (import.meta.main) {
  try {
    if (process.argv[2] === '--schedule') {
      await requireVault(resolveLaunch()[1], false);
      await writeFile(marker, String(Date.now()), { mode: 0o600 });
    } else await migrateOnColdStart();
  } catch {
    console.error('Не удалось защитить хранилище Codex. Проверьте доступ к системному хранилищу OMP.');
    process.exitCode = 1;
  }
}
