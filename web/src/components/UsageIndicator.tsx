import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Gauge } from 'lucide-react';
import { isCodexProfile, type ProviderUsage, type ProviderUsageAccount, type ProviderUsageLimit } from '../../../server/types';

const CACHE_TTL_MS = 60_000;
export type UsageEntry = { usage?: ProviderUsage; error?: string; checkedAt?: number; restored?: boolean };
type UsagePolicy = { manual: boolean; generation?: string };
const automatic: UsagePolicy = { manual: false };
type UsageSnapshot = { entry?: UsageEntry; loading: boolean };
type UsageResource = {
  getSnapshot(): UsageSnapshot;
  subscribe(listener: () => void): () => void;
  afterAccountChange(): Promise<void> | undefined;
  read(refresh: boolean): Promise<UsageEntry>;
};
const idleSnapshot: UsageSnapshot = { loading: false };
const loadingSnapshot: UsageSnapshot = { loading: true };

class AccessDenied extends Error {}

async function requestUsage(provider: string, profile: string | undefined, refresh: boolean): Promise<ProviderUsage> {
  const params = new URLSearchParams({ provider });
  if (profile !== undefined) params.set('profile', profile);
  if (refresh) params.set('refresh', '1');
  const response = await fetch('/usage?' + params.toString(), { cache: 'no-store' });
  if (response.status === 401 || response.status === 403) throw new AccessDenied('Доступ к Relay закрыт.');
  const body = await response.json().catch(() => undefined) as ({ error?: string } & Partial<ProviderUsage>) | undefined;
  if (!response.ok || body?.error !== undefined || !Array.isArray(body?.accounts)) {
    throw new Error(body?.error ?? 'Не удалось получить лимиты провайдера.');
  }
  return body as ProviderUsage;
}

// Only anonymous window values survive F5, in this tab and server generation. Never
// serialize the actual report: it contains emails, organization names and account IDs.
function tabLimits({ manual, generation }: UsagePolicy, provider: string, profile?: string) {
  if (!manual || !generation || provider !== 'openai-codex' ||
    (profile && profile !== 'default' && !isCodexProfile(profile))) return;
  const key = 'relay.limits.v1.' + (profile || 'launch');
  return {
    read(): UsageEntry | undefined {
      try {
        const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null');
        if (saved?.generation !== generation || !Number.isFinite(saved.checkedAt) || !Array.isArray(saved.windows)) return;
        const accounts = saved.windows.map((row: { allowed?: boolean; limitReached?: boolean; limits: ProviderUsageLimit[] }, index: number) => ({
          // Negative placeholders cannot match an actual OMP credential in the accounts dialog.
          credentialId: -1 - index, allowed: row.allowed, limitReached: row.limitReached,
          limits: row.limits.map(({ windowId, remainingFraction, resetsAt, status }) => {
            if (typeof windowId !== 'string' || !Number.isFinite(remainingFraction)) throw new Error();
            return { windowId, label: windowId, remainingFraction, usedFraction: 1 - remainingFraction, resetsAt, status };
          }),
        }));
        return { usage: { provider, generatedAt: saved.checkedAt, accounts }, checkedAt: saved.checkedAt, restored: true };
      } catch { return; }
    },
    write(entry?: UsageEntry) {
      try {
        sessionStorage.removeItem(key);
        if (!entry?.usage?.accounts.length) return;
        const windows = entry.usage.accounts.map(({ allowed, limitReached, limits }) => ({
          allowed, limitReached,
          limits: limits.map(({ windowId, remainingFraction, resetsAt, status }) => ({ windowId, remainingFraction, resetsAt, status })),
        }));
        sessionStorage.setItem(key, JSON.stringify({ generation, checkedAt: entry.checkedAt, windows }));
      } catch { /* Storage is optional; the in-memory snapshot remains available. */ }
    },
  };
}

/** One request, snapshot and expiry timer per observed provider/profile, shared by every consumer. */
export function createProviderUsageStore(
  request = requestUsage,
  now = Date.now,
  schedule = (callback: () => void, delay: number) => {
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  },
  policy: UsagePolicy = automatic,
) {
  const resources = new Map<string, UsageResource>();

  function createResource(provider: string, profile?: string): UsageResource {
    const listeners = new Set<() => void>();
    const saved = tabLimits(policy, provider, profile);
    const initial: UsageSnapshot = policy.manual ? { loading: false, entry: saved?.read() } : loadingSnapshot;
    let snapshot = provider ? initial : idleSnapshot;
    let expiresAt = 0;
    let pending: Promise<void> | undefined;
    let cancelTimer: (() => void) | undefined;

    function publish(next: UsageSnapshot) {
      if (snapshot === next) return;
      snapshot = next;
      for (const listener of listeners) listener();
    }

    function scheduleReload() {
      cancelTimer?.();
      cancelTimer = policy.manual || listeners.size === 0 || pending !== undefined
        ? undefined
        : schedule(() => { cancelTimer = undefined; void load(false); }, Math.max(0, expiresAt - now()));
    }

    function settle(task: Promise<void>, entry: UsageEntry) {
      if (pending !== task) return;
      pending = undefined;
      if (!entry.error || !entry.usage) saved?.write(entry);
      expiresAt = now() + CACHE_TTL_MS;
      publish({ entry, loading: false });
      scheduleReload();
    }

    function load(refresh: boolean) {
      if (!provider || (!refresh && (policy.manual || pending !== undefined))) return pending;
      const previous = snapshot.entry;
      const task: Promise<void> = request(provider, profile, refresh).then(
        (usage) => settle(task, policy.manual ? { usage, checkedAt: now() } : { usage }),
        (cause: unknown) => settle(task, {
          ...(previous?.usage && !(cause instanceof AccessDenied) ? previous : {}),
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      );
      pending = task;
      scheduleReload();
      if (!snapshot.loading) publish({ entry: previous, loading: true });
      return task;
    }

    return {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener);
        if (provider && !policy.manual && listeners.size === 1) {
          if (snapshot.entry === undefined || now() >= expiresAt) void load(false);
          else scheduleReload();
        }
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) {
            cancelTimer?.();
            cancelTimer = undefined;
          }
        };
      },
      // Login/logout changes identity: discard old reports, including any late responses.
      afterAccountChange() {
        pending = undefined;
        saved?.write();
        publish(policy.manual ? idleSnapshot : loadingSnapshot);
        if (!policy.manual) return load(true);
      },
      async read(refresh) {
        if (refresh && !pending) await load(true);
        else if (!policy.manual && (!snapshot.entry || now() >= expiresAt)) await load(false);
        // A login/logout may have superseded the probe while we were waiting.
        while (pending) await pending;
        return snapshot.entry ?? {};
      },
    };
  }

  return (provider: string, profile?: string) => {
    const key = provider ? provider + '\n' + (profile ?? '') : '';
    let resource = resources.get(key);
    if (resource === undefined) {
      resource = createResource(provider, profile);
      resources.set(key, resource);
    }
    return resource;
  };
}

type UsageStore = ReturnType<typeof createProviderUsageStore>;
const UsageContext = createContext<{ manual: boolean; resource: UsageStore } | null>(null);
export const useUsageStore = () => useContext(UsageContext);

/** Resolve the local server policy before any component can start an OMP probe. */
export function UsageProvider({ children }: { children: ReactNode }) {
  const [store, setStore] = useState<{ manual: boolean; resource: UsageStore } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
    async function init() {
      let policy: UsagePolicy = { manual: true };
      try {
        const response = await fetch('/healthz', { cache: 'no-store', signal });
        const health = response.ok && await response.json();
        if (health?.app === 'omp-workspace') policy = { manual: health.manualUsage === true, generation: health.generation };
      } catch { /* No automatic probes if the policy is unknown. */ }
      if (!controller.signal.aborted) setStore({ manual: policy.manual,
        resource: createProviderUsageStore(requestUsage, Date.now, undefined, policy) });
    }
    void init();
    return () => controller.abort();
  }, []);
  return <UsageContext.Provider value={store}>{children}</UsageContext.Provider>;
}

export function usageTime(entry: UsageEntry): string {
  const at = entry.checkedAt ?? entry.usage?.generatedAt;
  return at ? new Date(at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
}

/** Only probe while the dropdown is open. A cold profile can start a full OMP process. */
export async function readCodexUsage(profiles: string[], refresh: boolean, signal: AbortSignal,
  onEntry: (profile: string, entry: UsageEntry) => void, resource: UsageStore) {
  const queue = new Set(profiles).values();
  async function worker() {
    for (const profile of queue) {
      if (signal.aborted) return;
      const entry = await resource('openai-codex', profile).read(refresh);
      if (signal.aborted) return;
      onEntry(profile, entry);
    }
  }
  await Promise.all([worker(), worker()]);
}

const idleResource = createProviderUsageStore()('');

/** An empty provider skips fetching while no provider row is expanded. */
export function useProviderUsage(provider: string, profile?: string) {
  const store = useUsageStore();
  const resource = useMemo(() => store?.resource(provider, profile) ?? idleResource, [store, provider, profile]);
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot);
  return { ...snapshot, manual: store?.manual, loading: !store || snapshot.loading, refresh: () => resource.read(true) };
}

/** Ticking clock for countdowns; each consumer owns its own interval so only it re-renders. */
export function useNow(tickMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), tickMs);
    return () => clearInterval(timer);
  }, [tickMs]);
  return now;
}

export function formatResetLeft(resetsAt: number | undefined, now: number): string {
  if (resetsAt === undefined) return '';
  const leftMs = resetsAt - now;
  if (leftMs <= 0) return 'срок прошёл';
  const totalMinutes = Math.floor(leftMs / 60_000);
  if (totalMinutes < 1) return 'меньше минуты';
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days} д ${hours} ч` : `${days} д`;
  if (hours > 0) return minutes > 0 ? `${hours} ч ${minutes} мин` : `${hours} ч`;
  return `${minutes} мин`;
}

const windowLabels: Record<string, string> = { '5h': '5 часов', '7d': '7 дней' };
const windowShort: Record<string, string> = { '5h': '5 ч', '7d': '7 д' };

export function windowLabel(limit: ProviderUsageLimit): string {
  return windowLabels[limit.windowId] ?? (limit.label || limit.windowId || 'окно');
}

export type UsageTone = 'ok' | 'low' | 'exhausted';

export function limitTone(limit: ProviderUsageLimit): UsageTone {
  if (limit.status === 'exhausted' || limit.remainingFraction <= 0) return 'exhausted';
  if (limit.remainingFraction <= 0.25) return 'low';
  return 'ok';
}

export function accountLabel(account: ProviderUsageAccount): string {
  return account.email ?? account.orgName ?? ('аккаунт ' + Math.abs(account.credentialId));
}

function accountRestriction(account: ProviderUsageAccount): string {
  if (account.limitReached) return 'лимит исчерпан';
  return account.allowed === false ? 'запросы недоступны' : '';
}

/** Rank usable accounts by the window with the least capacity; unknown limits rank below reported capacity. */
export function bestAccountUsage(accounts: ProviderUsageAccount[]) {
  let best: { account: ProviderUsageAccount; limit?: ProviderUsageLimit; unavailable: boolean } | undefined;
  let bestRemaining = 0;
  for (const account of accounts) {
    let limit: ProviderUsageLimit | undefined;
    let remaining = Infinity;
    for (const window of account.limits) {
      const capacity = window.status === 'exhausted' ? 0 : window.remainingFraction;
      if (capacity < remaining) {
        limit = window;
        remaining = capacity;
      }
    }
    const unavailable = account.allowed === false || account.limitReached === true || remaining <= 0;
    const capacity = unavailable || limit === undefined ? 0 : remaining;
    if (best === undefined || (best.unavailable && !unavailable) || capacity > bestRemaining) {
      best = { account, limit, unavailable };
      bestRemaining = capacity;
    }
  }
  return best;
}

/** Human reason for a revoked session row; OMP stores the raw refresh error in `disabled_cause`. */
export function deadAccountReason(cause: string): string {
  if (/refresh_token_invalidated|token_revoked|session has ended/i.test(cause)) return 'сессия завершена — нужен повторный вход';
  if (/\b401\b/.test(cause)) return 'токен отклонён (401) — нужен повторный вход';
  const firstLine = cause.split('\n')[0].trim();
  return firstLine.length > 0 ? firstLine.slice(0, 96) : 'сессия отозвана';
}

/** Compact header chip: the best available account's tightest window shows the remaining capacity. */
export function UsageChip({ provider = 'openai-codex', label = 'Codex', profile, onOpen }: {
  provider?: string;
  label?: string;
  profile?: string;
  onOpen(): void;
}) {
  const { entry, manual, loading } = useProviderUsage(provider, profile);
  const now = useNow(1000);
  const usage = entry?.usage;
  if (!entry || usage === undefined) {
    if (manual && !loading && !entry?.error) return <button className="usage-chip" onClick={onOpen}
      title="Автоопрос отключён. Откройте «Лимиты» и нажмите «Обновить лимиты»."><Gauge size={14} />{label} · вручную</button>;
    return entry?.error === undefined
      ? null
      : <button className="usage-chip" title={entry.error} onClick={onOpen}><Gauge size={14} /><span>{label} · лимиты недоступны</span></button>;
  }
  const dead = usage.deadAccounts ?? [];
  const rejected = usage.rejectedAccounts ?? [];
  const best = bestAccountUsage(usage.accounts);
  if (best === undefined) {
    if (dead.length === 0 && rejected.length === 0) return null;
    const deadValue = dead.length > 0 ? 'отозвано: ' + dead.length : 'лимиты отклонены: ' + rejected.length;
    const deadTooltip = [
      label + ' · нет аккаунтов с отчётом лимитов',
      ...dead.map((row) => (row.email ?? 'аккаунт ' + row.credentialId) + ': ' + deadAccountReason(row.disabledCause)),
      ...(rejected.length > 0 ? ['Без отчёта лимитов: ' + rejected.length] : []),
    ].join('\n');
    return <button className="usage-chip" title={deadTooltip} onClick={onOpen}>
      <Gauge size={14} />
      <span className="status-dot exhausted" aria-hidden="true" />
      <span>{label} · {deadValue}</span>
    </button>;
  }
  const { account, limit, unavailable } = best;
  const windowTone = limit === undefined ? 'ok' : limitTone(limit);
  const tone = unavailable ? 'exhausted' : windowTone;
  const reset = limit?.resetsAt !== undefined && (!unavailable || windowTone === 'exhausted')
    ? (limit.resetsAt <= now ? ' · обновите данные' : ' · сброс ' + formatResetLeft(limit.resetsAt, now)) : '';
  const value = unavailable
    ? (accountRestriction(account) || 'лимит исчерпан') + reset
    : limit === undefined ? 'лимиты не сообщены'
      : (windowShort[limit.windowId] ?? windowLabel(limit)) + ' ' + Math.round(limit.remainingFraction * 100) + '%' + reset;
  const tooltip = [
    ...(manual || entry?.error ? ['Последняя проверка: ' + usageTime(entry) + (entry?.error ? ' · не удалось обновить' : '')] : []),
    label + ' · ' + usage.accounts.length + ' аккаунт(ов)',
    ...usage.accounts.map((account) => {
      const windows = account.limits.map((row) => windowLabel(row) + ': ' + Math.round(row.remainingFraction * 100) + '%'
        + (row.resetsAt === undefined ? '' : row.resetsAt <= now ? ' · обновите данные' : ' · сброс через ' + formatResetLeft(row.resetsAt, now)));
      const restriction = accountRestriction(account);
      return accountLabel(account) + (account.planType ? ' (' + account.planType + ')' : '') + ': '
        + (restriction ? restriction + '; ' : '') + (windows.join('; ') || 'лимиты не сообщены');
    }),
    ...(dead.length > 0 ? ['Отозвано сессий: ' + dead.length + ' — войдите заново в «Провайдеры и аккаунты»'] : []),
    ...(rejected.length > 0 ? ['Без отчёта лимитов: ' + rejected.length] : []),
  ].join('\n');
  return <button className="usage-chip" title={tooltip} onClick={onOpen}>
    <Gauge size={14} />
    <span className={'status-dot ' + tone} aria-hidden="true" />
    <span>{label} · {value}{entry?.error ? ' · не обновлено' : manual ? ' · вручную' : ''}</span>
  </button>;
}

/** Per-account limit rows for the accounts dialog: remaining share, bar and live reset countdown. */
export function AccountUsage({ account, now }: { account: ProviderUsageAccount; now: number }) {
  const restriction = accountRestriction(account);
  return <div className="account-usage">
    {restriction && <span className="badge">{restriction}</span>}
    {account.limits.map((limit, index) => <div className="usage-window" key={limit.windowId || index}>
      <span className="usage-window-name">{windowLabel(limit)}</span>
      <span className="usage-bar"><span className={'usage-bar-fill ' + limitTone(limit)}
        style={{ width: Math.max(0, Math.min(100, Math.round(limit.remainingFraction * 100))) + '%' }} /></span>
      <span className={'usage-window-value ' + limitTone(limit)}>{Math.round(limit.remainingFraction * 100)}%</span>
      <span className="usage-window-reset">
        {limit.resetsAt === undefined ? '—' : limit.resetsAt <= now ? 'обновите данные' : 'сброс через ' + formatResetLeft(limit.resetsAt, now)}
      </span>
    </div>)}
    {(account.resetCredits ?? 0) > 0 && <span className="badge badge-on">доступен сброс лимита</span>}
  </div>;
}