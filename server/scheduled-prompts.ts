import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { RPC_OUTCOME_UNKNOWN } from './rpc-policy';
import { effectiveSessionStorageIdentity, listSessions } from './sessions';
import type { ChatLaunchOptions, ScheduledPrompt } from './types';

interface StoredPrompt extends ScheduledPrompt { launchJson: string }

type OwnedPrompt = ScheduledPrompt & { owner: string | null };
type Completion = 'sent'
  | { status: 'failed' | 'unknown'; error: string }
  | { status: 'pending'; sessionId: string; storage: string };
type SessionScope = [sessionId: string, storage: string, profile: string | null, inherited: string | null, defaultProfile: string | null];
const localHost = hostname() + ':';
const maxDeliveries = 4;
const retryDelay = 5_000;
const sessionScope = 'sessionId = ? AND (storage = ? OR (storage IS NULL AND (profile IS ? OR profile IS ? OR profile IS ?)))';
const promptColumns = 'id, sessionId, profile, message, dueAt, status, error';

function scopeOf(sessionId: string, profile?: string): SessionScope {
  const storage = effectiveSessionStorageIdentity(profile);
  const own = profile ?? null;
  return [sessionId, storage, own, storage === effectiveSessionStorageIdentity() ? null : own,
    storage === effectiveSessionStorageIdentity('default') ? 'default' : own];
}

function ownerIsAlive(owner: string | null) {
  // Rows written before ownership was recorded have no verifiable sender.
  if (!owner) return false;
  // A local process probe cannot establish death on another host.
  if (!owner.startsWith(localHost)) return true;
  const pid = Number(owner.slice(localHost.length, owner.indexOf(':', localHost.length)));
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A permissions error (or any inconclusive probe) does not prove death.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export class ScheduledPrompts {
  private db?: Database;
  private closed = false;
  private active = 0;
  private readonly completions = new Map<string, Completion>();
  private legacyMigration?: Promise<void>;
  private nextLegacyScan = 0;
  private readonly owner = `${localHost}${process.pid}:${crypto.randomUUID()}`;
  private readonly timer;

  constructor(private readonly deliver: (job: StoredPrompt) => Promise<boolean>,
    private readonly path = join(process.env.LOCALAPPDATA || homedir(), 'OMP Workspace', 'schedule.sqlite')) {
    this.timer = setInterval(() => void this.tick().catch(error => console.error('Relay schedule:', String(error))), 1000);
    this.timer.unref();
  }

  private open(create = false) {
    if (this.closed) return;
    if (this.db) return this.db;
    if (!create && !existsSync(this.path)) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const db = new Database(this.path, { create: true });
    db.exec('PRAGMA busy_timeout = 1000');
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS schedule (
          id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, profile TEXT, message TEXT NOT NULL,
          dueAt INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT, launchJson TEXT NOT NULL,
          owner TEXT, storage TEXT, nextAttempt INTEGER NOT NULL DEFAULT 0
        ); CREATE INDEX IF NOT EXISTS schedule_due ON schedule (status, dueAt);`);
        const columns = new Set(db.query<{ name: string }, []>('PRAGMA table_info(schedule)').all().map(column => column.name));
        if (!columns.has('owner')) db.exec('ALTER TABLE schedule ADD COLUMN owner TEXT');
        if (!columns.has('storage')) db.exec('ALTER TABLE schedule ADD COLUMN storage TEXT');
        if (!columns.has('nextAttempt')) db.exec('ALTER TABLE schedule ADD COLUMN nextAttempt INTEGER NOT NULL DEFAULT 0');
        db.exec(`CREATE INDEX IF NOT EXISTS schedule_session ON schedule (sessionId, storage, status);
          CREATE INDEX IF NOT EXISTS schedule_storage_due ON schedule (status, profile, storage, dueAt);`);
      }).immediate();
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
    return db;
  }

  private recover(db: Database, id: string, owner: string | null) {
    return !ownerIsAlive(owner) && db.run(
      "UPDATE schedule SET status = 'unknown', owner = NULL WHERE id = ? AND status = 'sending' AND owner IS ?",
      [id, owner],
    ).changes > 0;
  }

  list(sessionId: string, profile?: string) {
    const db = this.open();
    if (!db) return [];
    return db.query<OwnedPrompt, SessionScope>(
      `SELECT ${promptColumns}, owner FROM schedule WHERE ${sessionScope} ORDER BY dueAt`,
    ).all(...scopeOf(sessionId, profile)).map(({ owner, ...job }) => {
      if (job.status === 'sending' && this.recover(db, job.id, owner)) job.status = 'unknown';
      return job;
    });
  }

  add(sessionId: string, launch: ChatLaunchOptions, dueAt: unknown, raw: unknown) {
    const profile = launch.profile;
    if (typeof dueAt !== 'number' || !Number.isSafeInteger(dueAt) || dueAt <= Date.now()) throw new Error('Укажите будущее время.');
    const message = typeof raw === 'string' ? raw.trim() : '';
    if (!message || message.startsWith('/') || message.length > 32_000) throw new Error('Введите текст запроса, не команду (до 32 000 знаков).');
    const db = this.open(true);
    if (!db) throw new Error('Relay завершает работу.');
    const scope = scopeOf(sessionId, profile);
    db.transaction(() => {
      const row = db.query<{ count: number }, typeof scope>(`SELECT count(*) AS count FROM schedule WHERE ${sessionScope}`).get(...scope);
      if (row && row.count >= 100) throw new Error('В сессии уже 100 отложенных запросов.');
      db.run('INSERT INTO schedule (id, sessionId, profile, message, dueAt, launchJson, storage) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [crypto.randomUUID(), sessionId, profile ?? null, message, dueAt, JSON.stringify(launch), scope[1]]);
    }).immediate();
    return this.list(sessionId, profile);
  }

  cancel(sessionId: string, profile: string | undefined, id: unknown) {
    if (typeof id !== 'string') throw new Error('Укажите отложенный запрос.');
    const db = this.open();
    if (!db) return [];
    const scope: [string, ...SessionScope] = [id, ...scopeOf(sessionId, profile)];
    const sending = db.query<Pick<OwnedPrompt, 'owner'>, typeof scope>(
      `SELECT owner FROM schedule WHERE id = ? AND ${sessionScope} AND status = 'sending'`,
    ).get(...scope);
    if (sending) this.recover(db, id, sending.owner);
    db.run(`DELETE FROM schedule WHERE id = ? AND ${sessionScope} AND status <> 'sending'`, scope);
    return this.list(sessionId, profile);
  }

  removeSession(sessionId: string, profile?: string) {
    this.open()?.run(`DELETE FROM schedule WHERE ${sessionScope}`, scopeOf(sessionId, profile));
  }

  private resolveLegacy(db: Database, now: number) {
    if (this.legacyMigration) return this.legacyMigration;
    if (now < this.nextLegacyScan) return;
    const profiles = db.query<{ profile: string | null }, [number]>(`SELECT DISTINCT profile FROM schedule
      WHERE storage IS NULL AND ((status = 'pending' AND dueAt <= ?) OR (status = 'sending' AND owner IS NOT NULL))`).all(now);
    if (!profiles.length) return;
    this.nextLegacyScan = now + retryDelay;
    // A legacy row has no record of the environment that created it. Only bind
    // rows whose actual sessions exist in this Relay's effective history.
    this.legacyMigration = (async () => {
      for (const { profile } of profiles) {
        const storage = effectiveSessionStorageIdentity(profile ?? undefined);
        const sessions = await listSessions(profile ?? undefined).catch(error => {
          console.error('Relay schedule:', String(error));
          return [];
        });
        if (this.closed) return;
        if (!sessions.length) continue;
        const ids = new Set(sessions.map(session => session.id));
        const unresolved = db.query<{ sessionId: string }, [string | null]>(
          'SELECT DISTINCT sessionId FROM schedule WHERE profile IS ? AND storage IS NULL',
        ).all(profile).filter(job => ids.has(job.sessionId));
        if (!unresolved.length) continue;
        const update = db.query('UPDATE schedule SET storage = ? WHERE sessionId = ? AND profile IS ? AND storage IS NULL');
        db.transaction(() => {
          for (const { sessionId } of unresolved) update.run(storage, sessionId, profile);
        }).immediate();
      }
    })().finally(() => {
      this.legacyMigration = undefined;
      this.closeDatabase();
    });
    return this.legacyMigration;
  }

  private dispatch(db: Database, now: number): Promise<void>[] {
    const slots = maxDeliveries - this.active;
    if (!slots) return [];
    const profiles = db.query<{ profile: string | null }, [number, number]>(`SELECT DISTINCT profile FROM schedule
      WHERE status = 'pending' AND storage IS NOT NULL AND dueAt <= ? AND nextAttempt <= ?`).all(now, now);
    if (!profiles.length) return [];
    const scopes = profiles.map(({ profile }) => ({ profile, storage: effectiveSessionStorageIdentity(profile ?? undefined) }));
    const sending = db.query<Pick<OwnedPrompt, 'id' | 'owner'>, [string]>(`SELECT id, owner FROM schedule
      WHERE status = 'sending' AND storage = ?`);
    for (const storage of new Set(scopes.map(scope => scope.storage))) {
      for (const job of sending.all(storage)) this.recover(db, job.id, job.owner);
    }
    const candidate = db.query<{ id: string; dueAt: number }, [string | null, string, number, number]>(`SELECT s.id, s.dueAt
      FROM schedule s WHERE s.status = 'pending' AND s.profile IS ? AND s.storage = ? AND s.dueAt <= ? AND s.nextAttempt <= ?
      AND NOT EXISTS (SELECT 1 FROM schedule sending WHERE sending.sessionId = s.sessionId
        AND sending.storage = s.storage AND sending.status = 'sending')
      ORDER BY s.dueAt, s.id LIMIT 1`);
    const claim = db.query<StoredPrompt & { storage: string }, [string, string]>(`UPDATE schedule SET status = 'sending', owner = ?
      WHERE id = ? RETURNING id, sessionId, profile, message, dueAt, 'pending' AS status, error, launchJson, storage`);
    const due = db.transaction(() => {
      const jobs: (StoredPrompt & { storage: string })[] = [];
      while (jobs.length < slots) {
        let next: { id: string; dueAt: number } | null = null;
        for (const { profile, storage } of scopes) {
          const job = candidate.get(profile, storage, now, now);
          if (job && (!next || job.dueAt < next.dueAt || (job.dueAt === next.dueAt && job.id < next.id))) next = job;
        }
        if (!next) break;
        jobs.push(claim.get(this.owner, next.id)!);
      }
      return jobs;
    }).immediate();
    this.active += due.length;
    return due.map(({ storage, ...job }) => this.attempt(db, job, storage));
  }

  private persistCompletion(db: Database, id: string, completion: Completion) {
    const owned = "id = ? AND status = 'sending' AND owner = ?";
    const key = [id, this.owner];
    try {
      if (completion === 'sent') {
        db.run(`DELETE FROM schedule WHERE ${owned}`, key);
      } else if (completion.status === 'pending') {
        const now = Date.now();
        db.transaction(() => {
          if (db.run(`UPDATE schedule SET status = 'pending', owner = NULL WHERE ${owned}`, key).changes) {
            db.run(`UPDATE schedule SET nextAttempt = max(nextAttempt, ?) WHERE sessionId = ? AND storage = ?
              AND status = 'pending' AND dueAt <= ?`, [now + retryDelay, completion.sessionId, completion.storage, now]);
          }
        }).immediate();
      } else {
        db.run(`UPDATE schedule SET status = ?, error = ?, owner = NULL WHERE ${owned}`,
          [completion.status, completion.error, ...key]);
      }
      return true;
    } catch (error) {
      console.error('Relay schedule: не удалось сохранить результат отложенного запроса:', String(error));
      return false;
    }
  }

  private async attempt(db: Database, job: StoredPrompt, storage: string) {
    try {
      let completion: Completion;
      try {
        completion = await this.deliver(job) ? 'sent' : { status: 'pending', sessionId: job.sessionId, storage };
      } catch (error) {
        const status = error instanceof Error && error.cause === RPC_OUTCOME_UNKNOWN ? 'unknown' : 'failed';
        completion = { status, error: error instanceof Error ? error.message : String(error) };
      }
      // Повторяем только запись результата, не саму доставку.
      if (!this.persistCompletion(db, job.id, completion)) this.completions.set(job.id, completion);
    } finally {
      this.active--;
      this.closeDatabase();
    }
  }

  async tick() {
    const db = this.db ?? this.open();
    if (!db) return;
    for (const [id, completion] of this.completions) {
      if (this.persistCompletion(db, id, completion)) this.completions.delete(id);
    }
    if (this.closed) {
      this.closeDatabase();
      return;
    }
    const now = Date.now();
    const attempts = this.dispatch(db, now);
    const migration = this.resolveLegacy(db, now);
    if (migration) attempts.push(migration.then(async () => {
      if (!this.closed) await Promise.all(this.dispatch(db, Date.now()));
    }));
    await Promise.all(attempts);
  }

  private closeDatabase() {
    if (!this.closed || this.active || this.legacyMigration || this.completions.size) return;
    clearInterval(this.timer);
    this.db?.close();
    this.db = undefined;
  }

  close() {
    this.closed = true;
    // После закрытия таймер сохраняет только результаты начатых попыток.
    // Если процесс завершится раньше, другой Relay не станет повторять эти отправки.
    this.closeDatabase();
  }
}
