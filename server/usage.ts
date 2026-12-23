import { Database } from 'bun:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveLaunch } from './omp-process';
import { agentDirectory } from './profile';
import { collectCommand } from './workspace-tools';
import type { ProviderDeadAccount, ProviderRejectedAccount, ProviderUsage, ProviderUsageAccount } from './types';

/** Server-side cache: the OMP usage reports carry their own ~5-minute TTL, this one only dampens spawns. */
const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { at: number; usage: ProviderUsage }>();
const pending = new Map<string, Promise<ProviderUsage>>();

interface RawUsageLimit {
  label?: string;
  scope?: { windowId?: string };
  window?: { id?: string; label?: string; resetsAt?: number };
  amount?: { usedFraction?: number; remainingFraction?: number };
  status?: string;
}

interface RawUsageReport {
  fetchedAt?: number;
  limits?: RawUsageLimit[];
  resetCredits?: { availableCount?: number };
  metadata?: {
    credentialId?: number;
    email?: string;
    planType?: string;
    orgName?: string;
    allowed?: boolean;
    limitReached?: boolean;
  };
}

/** Converts the `omp usage --json` document into the relay contract, dropping everything the UI does not read. */
export function mapUsageReports(provider: string, parsed: unknown): ProviderUsage {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Некорректный ответ omp usage.');
  const { generatedAt, reports, accountsWithoutUsage } = parsed as { generatedAt?: number; reports?: unknown; accountsWithoutUsage?: unknown };
  if (!Array.isArray(reports)) throw new Error('Некорректный ответ omp usage: нет отчётов.');
  const accounts: ProviderUsageAccount[] = [];
  for (const raw of reports as RawUsageReport[]) {
    if (typeof raw !== 'object' || raw === null) continue;
    const meta = raw.metadata ?? {};
    accounts.push({
      credentialId: meta.credentialId ?? 0,
      ...(meta.email !== undefined ? { email: meta.email } : {}),
      ...(meta.planType !== undefined ? { planType: meta.planType } : {}),
      ...(meta.orgName !== undefined ? { orgName: meta.orgName } : {}),
      ...(meta.allowed !== undefined ? { allowed: meta.allowed } : {}),
      ...(meta.limitReached !== undefined ? { limitReached: meta.limitReached } : {}),
      ...(typeof raw.resetCredits?.availableCount === 'number' ? { resetCredits: raw.resetCredits.availableCount } : {}),
      ...(typeof raw.fetchedAt === 'number' ? { fetchedAt: raw.fetchedAt } : {}),
      limits: (raw.limits ?? []).map((limit) => ({
        windowId: limit.scope?.windowId ?? limit.window?.id ?? '',
        label: limit.window?.label ?? limit.label ?? '',
        usedFraction: limit.amount?.usedFraction ?? 0,
        remainingFraction: limit.amount?.remainingFraction ?? 0,
        ...(typeof limit.window?.resetsAt === 'number' ? { resetsAt: limit.window.resetsAt } : {}),
        status: limit.status ?? '',
      })),
    });
  }
  const rejectedAccounts: ProviderRejectedAccount[] = [];
  if (Array.isArray(accountsWithoutUsage)) {
    for (const entry of accountsWithoutUsage as { email?: unknown; accountId?: unknown; usageAuthRejected?: unknown }[]) {
      if (typeof entry !== 'object' || entry === null) continue;
      const email = typeof entry.email === 'string' ? entry.email : undefined;
      const accountId = typeof entry.accountId === 'string' ? entry.accountId : undefined;
      const usageAuthRejected = typeof entry.usageAuthRejected === 'number' ? entry.usageAuthRejected : undefined;
      if (email === undefined && accountId === undefined && usageAuthRejected === undefined) continue;
      rejectedAccounts.push({
        ...(email !== undefined ? { email } : {}),
        ...(accountId !== undefined ? { accountId } : {}),
        ...(usageAuthRejected !== undefined ? { usageAuthRejected } : {}),
      });
    }
  }
  return { provider, generatedAt: typeof generatedAt === 'number' ? generatedAt : Date.now(), accounts, rejectedAccounts };
}

/** Returns true only when an account report does not show a hard quota stop. */
export function hasAvailableProviderLimit(account: ProviderUsageAccount): boolean {
  if (account.allowed === false || account.limitReached === true) return false;
  return account.limits.length === 0 || account.limits.every(limit =>
    limit.remainingFraction > 0 && !/exhausted|quota|limit.?reached|blocked|denied/i.test(limit.status));
}

async function runUsageCli(provider: string, profile: string | undefined): Promise<ProviderUsage> {
  const argv = resolveLaunch();
  if (profile !== undefined) argv.push('--profile', profile);
  argv.push('usage', '--provider', provider, '--json', '--no-extensions');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await collectCommand(argv, tmpdir()));
  } catch (cause) {
    if (cause instanceof SyntaxError) throw new Error('Не удалось разобрать ответ omp usage.', { cause });
    throw cause;
  }
  return mapUsageReports(provider, parsed);
}

export async function providerUsage(
  provider: string,
  profile?: string,
  refresh = false,
  run: (provider: string, profile: string | undefined) => Promise<ProviderUsage> = runUsageCli,
): Promise<ProviderUsage> {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(provider)) throw new Error('Неизвестный провайдер.');
  const key = provider + '\n' + agentDbPath(profile);
  const active = pending.get(key);
  if (refresh) {
    cache.delete(key);
  } else {
    if (active !== undefined) return active;
    const cached = cache.get(key);
    if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.usage;
  }
  // An explicit refresh must read after the preceding probe, not re-use it.
  // Serialize probes for the same credentials: OMP may rotate OAuth tokens.
  const load = () => run(provider, profile);
  const request: Promise<ProviderUsage> = (active === undefined ? load() : active.then(load, load))
    .then((usage) => {
      if (pending.get(key) === request) cache.set(key, { at: Date.now(), usage });
      return usage;
    })
    .finally(() => { if (pending.get(key) === request) pending.delete(key); });
  pending.set(key, request);
  return request;
}

/** The credential store of the default or a named profile — the agent.db OMP writes disabled rows into. */
export function agentDbPath(profile?: string): string {
  return join(agentDirectory(profile), 'agent.db');
}

function queryCredentials(dbPath: string, where: string, provider: string): { id: number; identity_key: string | null; disabled_cause: string | null; updated_at: number }[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    // bun:sqlite keeps the file lock until prepared statements are finalized, not merely closed.
    const statement = db.prepare(
      `SELECT id, identity_key, disabled_cause, updated_at FROM auth_credentials WHERE provider = ? AND ${where}`,
    );
    try {
      return statement.all(provider) as { id: number; identity_key: string | null; disabled_cause: string | null; updated_at: number }[];
    } finally {
      statement.finalize();
    }
  } finally {
    db.close();
  }
}

/** Splits an `email:<address>|org:<id>` identity key into its parts. */
function parseIdentityKey(identityKey: string | null): { email?: string; accountId?: string } {
  const parsed: { email?: string; accountId?: string } = {};
  for (const part of (identityKey ?? '').split('|')) {
    if (part.startsWith('email:')) parsed.email = part.slice('email:'.length);
    else if (part.startsWith('org:')) parsed.accountId = part.slice('org:'.length);
  }
  return parsed;
}

/**
 * Stored credentials the server has already revoked: OMP disables the row after a refresh or a live call
 * reports an invalidated token, and the account then disappears from every active listing but this table.
 */
export function readDeadAccounts(provider: string, profile?: string, dbPath: string = agentDbPath(profile)): ProviderDeadAccount[] {
  try {
    return queryCredentials(dbPath, "disabled_cause IS NOT NULL AND disabled_cause != ''", provider).map((row) => ({
      credentialId: row.id,
      ...parseIdentityKey(row.identity_key),
      disabledCause: row.disabled_cause ?? '',
      disabledAt: row.updated_at * 1000,
    }));
  } catch {
    return [];
  }
}

/** Providers with at least one stored OAuth credential — the usage heartbeat probes each of them. */
export function listOauthProviders(dbPath: string = agentDbPath()): string[] {
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      const statement = db.prepare("SELECT DISTINCT provider FROM auth_credentials WHERE credential_type = 'oauth'");
      try {
        return (statement.all() as { provider: string }[]).map((row) => row.provider);
      } finally {
        statement.finalize();
      }
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}