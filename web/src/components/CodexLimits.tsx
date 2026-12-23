import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Gauge, RefreshCw, X } from 'lucide-react';
import { useWorkspace } from '../state';
import { AccountUsage, accountLabel, bestAccountUsage, limitTone, readCodexUsage, usageTime, useNow, useUsageStore, type UsageEntry } from './UsageIndicator';

export function CodexLimits({ profile }: { profile?: string }) {
  const { connected } = useWorkspace();
  const [open, setOpen] = useState(false);
  return <>
    <button className="outline limits-toggle" type="button" popoverTarget="codex-limits" disabled={!connected}
      aria-expanded={open} aria-controls="codex-limits" title="Лимиты всех подключённых аккаунтов Codex">
      <Gauge size={16} />Лимиты<ChevronDown size={13} />
    </button>
    <section className="limits-panel" id="codex-limits" popover="auto" aria-label="Лимиты Codex"
      onToggle={event => setOpen(event.newState === 'open')}>
      {open && <LimitsPanel profile={profile || 'default'} />}
    </section>
  </>;
}

type Sharing = { account: string; excluded: boolean };

function CodexSharing() {
  const { rpc } = useWorkspace();
  const [sharing, setSharing] = useState<Sharing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    let closed = false;
    void rpc.request<Sharing | null>('gui_codex_sharing', undefined, { action: 'status' })
      .then(result => { if (!closed) setSharing(result); })
      .catch(() => { if (!closed) setError(true); });
    return () => { closed = true; };
  }, [rpc]);

  if (error) return <p className="limits-error" role="alert">Не удалось проверить общий доступ. Откройте «Лимиты» ещё раз.</p>;
  if (!sharing?.account) return null;
  const { account, excluded } = sharing;
  const label = excluded ? 'Вернуть в общий доступ' : 'Исключить из общего доступа';
  async function change() {
    const detail = excluded
      ? 'Общий шлюз снова сможет отправлять запросы через этот аккаунт.'
      : 'Личные чаты Relay сохранят доступ. На устройствах, которым доступен только этот аккаунт, Codex станет недоступен.';
    if (!window.confirm(`${label}: ${account}?\n${detail} Уже начатые запросы продолжатся.`)) return;
    setBusy(true);
    try {
      const next = await rpc.request<Sharing>('gui_codex_sharing', undefined, { action: excluded ? 'include' : 'exclude' });
      if (next?.account !== account || next.excluded !== !excluded) throw new Error();
      setSharing(next);
    } catch { setError(true); }
    finally { setBusy(false); }
  }
  return <div className="limits-sharing">
    <div><strong>{account}</strong><p>{excluded ? 'Только личные чаты Relay' : 'В общем доступе'}</p></div>
    <button className="outline" type="button" disabled={busy} onClick={() => void change()}>{busy ? 'Сохраняем…' : label}</button>
    <p>Шлюз OMP применяет изменения в течение 10 секунд.</p>
  </div>;
}

function LimitsPanel({ profile }: { profile: string }) {
  const { rpc } = useWorkspace();
  const store = useUsageStore();
  const now = useNow(15_000);
  const [reports, setReports] = useState<Record<string, UsageEntry>>({});
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const refresh = useRef<() => void>(undefined);
  useEffect(() => {
    if (!store) return;
    const { manual, resource } = store;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let busy = false;
    async function load(force: boolean) {
      if (busy || signal.aborted) return;
      busy = true;
      clearTimeout(timer);
      setLoading(true);
      setFailed(false);
      try {
        const names = await rpc.request<string[]>('gui_codex_profiles');
        if (signal.aborted) return;
        const profiles = [profile, 'default', ...names];
        setReports(previous => Object.fromEntries(profiles.map(name => [name, previous[name] ?? {}])));
        await readCodexUsage(profiles, force, signal, (name, entry) => {
          setReports(previous => ({ ...previous, [name]: entry }));
        }, resource);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) {
          setLoading(false);
          busy = false;
          if (!manual) timer = window.setTimeout(() => void load(false), 60_000);
        }
      }
    }
    // Never replay a manual refresh on a tab/profile change or on reconnect.
    refresh.current = () => void load(true);
    void load(false);
    return () => { refresh.current = undefined; controller.abort(); clearTimeout(timer); };
  }, [rpc, profile, store]);

  const entries = Object.entries(reports);
  const accounts = entries.flatMap(([name, entry]) => (entry.usage?.accounts ?? []).map(account => ({
    name, entry, account, best: bestAccountUsage([account])!,
  })));
  const missing = entries.flatMap(([name, entry]) => (entry.usage?.rejectedAccounts ?? []).map(account => ({ name, account })));
  const errors = entries.filter(([, entry]) => entry.error && !entry.usage?.accounts.length);
  const unchecked = entries.filter(([, entry]) => !entry.usage && !entry.error).length;
  const manual = store?.manual;
  const profileLabel = (name: string) => name === 'default' ? 'Основной профиль' : name;
  const total = accounts.length + missing.length;
  const available = accounts.filter(({ best }) => !best.unavailable && best.limit).length;
  const status = total ? `Доступно ${available} из ${total} · ${manual ? 'ручное обновление' : 'остаток лимита'}`
    : loading ? 'Загружаем аккаунты…'
    : failed || errors.length ? 'Не удалось получить лимиты'
    : manual && unchecked ? 'Ручное обновление' : 'Нет данных о лимитах';
  return <>
    <div className="limits-head">
      <div><h2>Лимиты Codex</h2>
        <p role="status">{status}</p>
      </div>
      <button className="icon quiet" aria-label="Обновить лимиты" title="Обновить лимиты" disabled={loading}
        onClick={() => refresh.current?.()}><RefreshCw size={15} className={loading ? 'spinner' : undefined} /></button>
      <button className="icon quiet" aria-label="Закрыть лимиты" popoverTarget="codex-limits" popoverTargetAction="hide"><X size={17} /></button>
    </div>
    <CodexSharing />
    {failed && <p className="limits-error" role="alert">Не удалось обновить список профилей.</p>}
    {manual && !loading && unchecked > 0 && <p>Нажмите «Обновить лимиты» ↻, чтобы проверить профили без данных ({unchecked}).</p>}
    {accounts.map(({ name, entry, account, best }) => <div className="limits-row" key={`${name}:${account.credentialId}`}>
      <div className="limits-identity">
        <span className={'status-dot ' + (best.unavailable ? 'exhausted' : best.limit ? limitTone(best.limit) : 'low')} />
        <strong title={profileLabel(name)}>{entry.restored
          ? profileLabel(name) + ((entry.usage?.accounts.length ?? 0) > 1 ? ` · ${accountLabel(account)}` : '')
          : accountLabel(account)}</strong>
        {account.planType && <span className="badge">{account.planType}</span>}
      </div>
      <AccountUsage account={account} now={now} />
      {!account.limits.length && <p>Лимиты не сообщены</p>}
      {(manual || entry.error) && <p className={entry.error ? 'limits-error' : 'limits-stamp'}>
        {entry.error ? 'Не удалось обновить · ' : ''}Проверено: {usageTime(entry)}
      </p>}
    </div>)}
    {missing.map(({ name, account }, index) => <div className="limits-row" key={`${name}:missing:${index}`}>
      <strong>{account.email ?? name}</strong>
      <p className="limits-error">{account.usageAuthRejected ? `Нужен повторный вход (${account.usageAuthRejected})` : 'Нет отчёта о лимитах'}</p>
    </div>)}
    {errors.map(([name]) => <p key={name} className="limits-error">{profileLabel(name)} · лимиты недоступны</p>)}
    {!loading && !failed && !total && !errors.length && !unchecked && <p>Нет подключённых аккаунтов Codex.</p>}
  </>;
}
