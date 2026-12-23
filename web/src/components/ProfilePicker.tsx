import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, LoaderCircle, UserRound } from 'lucide-react';
import { activeProfileOf, isCodexProfile, type ChatInfo } from '../../../server/types';
import { useWorkspace } from '../state';
import { accountLabel, bestAccountUsage, limitTone, useProviderUsage, usageTime, windowLabel } from './UsageIndicator';

// A cold usage report may launch OMP. Subscribe only to the visible page, never the entire catalog.
const PAGE_SIZE = 3;

function ProfileUsage({ profile }: { profile: string }) {
  const { entry, loading, manual } = useProviderUsage('openai-codex', profile || undefined);
  const usage = entry?.usage;
  if (manual && !loading && !usage && !entry?.error) return <small>Проверка вручную в меню «Лимиты»</small>;
  if (!entry || !usage) return <small title={entry?.error}>{entry?.error ? 'Лимиты недоступны' : 'Загружаем лимиты…'}</small>;
  const best = bestAccountUsage(usage.accounts);
  if (!best) {
    const rejected = usage.rejectedAccounts?.[0];
    const dead = usage.deadAccounts?.[0];
    return <small>{rejected ? `${rejected.email ?? rejected.accountId ?? 'Аккаунт'} · нет отчёта о лимитах`
      : dead ? `${dead.email ?? 'Аккаунт'} · сессия отозвана` : 'Нет данных об аккаунте'}</small>;
  }
  const { account } = best;
  return <>
    <small>{accountLabel(account)}{account.planType && ' · ' + account.planType}
      {(manual || entry?.error) && ` · ${entry?.error ? 'не обновлено · ' : ''}${usageTime(entry)}`}
      {usage.accounts.length > 1 && ' · ещё ' + (usage.accounts.length - 1)}</small>
    <span className="profile-limits">
      {best.unavailable && <span className="error-text">{account.allowed === false ? 'Запросы недоступны' : 'Лимит исчерпан'}</span>}
      {!best.unavailable && !account.limits.length && <small>Лимиты не сообщены</small>}
      {account.limits.map((limit, index) => <span key={limit.windowId || index}>{windowLabel(limit)} · <span className={'usage-window-value ' + limitTone(limit)}>{Math.round(limit.remainingFraction * 100)}%</span></span>)}
    </span>
  </>;
}

function ProfileMenu({ info, select }: { info: ChatInfo; select(profile: string): void }) {
  const { rpc } = useWorkspace();
  const active = activeProfileOf(info) ?? '';
  const [profiles, setProfiles] = useState<string[]>();
  const [error, setError] = useState('');
  const [page, setPage] = useState(0);
  useEffect(() => {
    let current = true;
    void rpc.request<string[]>('gui_codex_profiles').then(names => {
      if (current) setProfiles([...new Set([active, info.profile ?? '', '', ...names])]);
    }, cause => { if (current) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { current = false; };
  }, [rpc, active, info.profile]);
  const pages = profiles && Math.ceil(profiles.length / PAGE_SIZE);
  return <section className="menu popover profile-menu" aria-label="Профили Codex">
    <p className="menu-stats">При следующем запросе выбранный аккаунт увидит контекст этого чата. Вкладка и история сохранятся.</p>
    {error ? <p className="error-text" role="alert">{error}</p> : !profiles && <p className="muted">Загружаем профили…</p>}
    {profiles?.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(profile =>
      <button className="profile-option" key={profile} aria-pressed={profile === active} disabled={profile === active} onClick={() => select(profile)}>
        <span className="profile-name">{profile || 'Профиль запуска Relay (OMP)'}
          {profile === active && <span className="badge badge-on"><Check size={12} /> Активен</span>}
        </span>
        <ProfileUsage profile={profile} />
      </button>)}
    {profiles?.length === 1 && <p className="muted">Других профилей Codex нет.</p>}
    {pages && pages > 1 && <div className="profile-pages">
      <button className="icon quiet" aria-label="Предыдущие профили" disabled={!page} onClick={() => setPage(page - 1)}><ChevronLeft size={15} /></button>
      {page + 1} / {pages}
      <button className="icon quiet" aria-label="Следующие профили" disabled={page + 1 === pages} onClick={() => setPage(page + 1)}><ChevronRight size={15} /></button>
    </div>}
  </section>;
}

export function ProfilePicker({ info, disabled, switching, onSelect }: {
  info: ChatInfo; disabled: boolean; switching: boolean; onSelect(profile: string): void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const active = activeProfileOf(info);
  if (open && disabled) setOpen(false);
  const pending = switching || info.status === 'starting';
  const title = 'Профиль Codex: ' + (active || 'профиль запуска Relay (OMP)');
  return <div className="header-menu" onKeyDown={event => {
    if (open && event.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
  }} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button ref={trigger} className="control profile-button" disabled={disabled} aria-label="Профиль Codex" aria-expanded={open}
      title={disabled && !pending && info.status === 'ready' ? title + ' · переключение доступно после завершения работы' : title}
      onClick={() => setOpen(!open)}>
      {pending ? <LoaderCircle className="spinner" size={15} /> : <UserRound size={15} />}
      <span>{switching ? 'Переключаем…' : 'Профиль Codex · ' + (isCodexProfile(active) ? active.slice(-8) : active || 'OMP')}</span>
      <ChevronDown size={13} />
    </button>
    {open && <>
      <button className="menu-backdrop" tabIndex={-1} aria-label="Закрыть список профилей" onClick={() => setOpen(false)} />
      <ProfileMenu info={info} select={profile => { setOpen(false); onSelect(profile); }} />
    </>}
  </div>;
}
