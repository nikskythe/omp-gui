import { useCallback, useEffect, useMemo, useState } from 'react';
import { KeyRound, LogIn, LogOut, RefreshCw } from 'lucide-react';
import { activeProfileOf, isCodexLogin, type ChatInfo, type ChatSnapshot, type LoginProvider, type LogoutAccount, type Model } from '../../../server/types';
import { useWorkspace } from '../state';
import { Dialog } from './ApprovalDialog';
import { AccountUsage, deadAccountReason, useUsageStore, useNow, useProviderUsage, usageTime } from './UsageIndicator';

const whenFormatter = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

type ProviderRow = { id: string; connected: boolean; login?: LoginProvider };

export function AccountsDialog({ chat, onClose }: { chat: ChatSnapshot; onClose(): void }) {
  const { rpc, capture, toast, activate } = useWorkspace();
  const id = chat.info.id;
  const profile = activeProfileOf(chat.info);
  const usageStore = useUsageStore();
  const expectedProfile = profile ?? '';
  const [providers, setProviders] = useState<LoginProvider[]>();
  const [modelProviders, setModelProviders] = useState<Set<string>>();
  const [open, setOpen] = useState<string>();
  const [accounts, setAccounts] = useState<Record<string, LogoutAccount[]>>({});
  const [busy, setBusy] = useState<string>();
  const [loginError, setLoginError] = useState('');
  const [modelsError, setModelsError] = useState('');
  const now = useNow(1000);
  const { entry: usageEntry, loading: usageLoading, refresh: refreshUsage } = useProviderUsage(open ?? '', profile);
  const deadAccounts = usageEntry?.usage?.deadAccounts ?? [];
  const rejectedAccounts = usageEntry?.usage?.rejectedAccounts ?? [];

  const refresh = useCallback(() => {
    void rpc.request<{ providers: LoginProvider[] }>('get_login_providers', id)
      .then(({ providers }) => { setProviders(providers); setLoginError(''); })
      .catch((cause) => setLoginError(cause instanceof Error ? cause.message : String(cause)));
    void rpc.request<{ models: Model[] }>('get_available_models', id)
      .then(({ models }) => {
        const ids = new Set<string>();
        for (const model of models) ids.add(model.provider);
        setModelProviders(ids);
        setModelsError('');
      })
      .catch((cause) => setModelsError(cause instanceof Error ? cause.message : String(cause)));
  }, [rpc, id]);
  useEffect(refresh, [refresh]);

  async function login(providerId: string) {
    setBusy(providerId);
    try {
      if (isCodexLogin(providerId)) {
        const created = await rpc.request<ChatInfo>('gui_codex_login', id, { providerId, expectedProfile });
        activate(created.id);
        onClose();
        return;
      }
      await rpc.request('login', id, { providerId, expectedProfile }, 610_000);
      void usageStore?.resource(providerId, profile).afterAccountChange();
      refresh();
      await reloadAccounts(providerId);
      toast('Вход выполнен');
    } catch (cause) { capture(cause); }
    finally { setBusy(undefined); }
  }

  async function reloadAccounts(providerId: string) {
    const { accounts: rows } = await rpc.request<{ accounts: LogoutAccount[] }>('get_logout_accounts', id, { providerId }, 30_000);
    setAccounts((current) => ({ ...current, [providerId]: rows }));
  }

  async function toggleAccounts(providerId: string) {
    if (open === providerId) { setOpen(undefined); return; }
    setOpen(providerId);
    if (!accounts[providerId]) {
      try {
        await reloadAccounts(providerId);
      } catch (cause) { capture(cause); }
    }
  }

  async function logout(providerId: string, account: LogoutAccount) {
    const { credentialId } = account;
    if (!window.confirm('Отключить аккаунт «' + account.label + '»?')) return;
    setBusy(providerId + ':' + credentialId);
    try {
      const { signOutError } = await rpc.request<{ signOutError?: string }>('logout', id, { providerId, credentialId, expectedProfile }, 60_000);
      void usageStore?.resource(providerId, profile).afterAccountChange();
      toast(signOutError ? 'Аккаунт удалён локально; ошибка выхода: ' + signOutError : 'Аккаунт отключён');
      refresh();
      await reloadAccounts(providerId);
    } catch (cause) { capture(cause); }
    finally { setBusy(undefined); }
  }

  const { connected, disconnected } = useMemo(() => {
    const connected: ProviderRow[] = [];
    const disconnected: ProviderRow[] = [];
    const loginIds = new Set<string>();
    for (const login of providers ?? []) {
      loginIds.add(login.id);
      const row = { id: login.id, connected: login.authenticated || !!modelProviders?.has(login.id), login };
      (row.connected ? connected : disconnected).push(row);
    }
    if (modelProviders) {
      for (const id of modelProviders) {
        if (!loginIds.has(id)) connected.push({ id, connected: true });
      }
    }
    return { connected, disconnected };
  }, [providers, modelProviders]);

  const renderRow = (provider: ProviderRow) => <div className="provider-row" key={provider.id}>
    <div className="provider-main">
      {provider.connected && <span className="status-dot" aria-hidden="true" />}
      <strong>{provider.login?.name ?? provider.id}</strong>
      {provider.login && <small>{provider.id}</small>}
      <span className="provider-badges">
        <span className="badge">{provider.login ? (provider.login.available ? 'доступен' : 'недоступен') : 'модели доступны'}</span>
      </span>
    </div>
    <div className="provider-actions">
      {provider.login?.available &&
        <button className="outline" disabled={!!busy} onClick={() => void login(provider.id)}><LogIn size={14} />
          {isCodexLogin(provider.id) ? 'Войти в новом профиле' : provider.login.authenticated ? 'Добавить аккаунт' : 'Войти'}
        </button>}
      <button className="outline" disabled={!provider.login?.available && !provider.connected} onClick={() => void toggleAccounts(provider.id)}>
        {open === provider.id ? 'Скрыть аккаунты' : 'Аккаунты'}
      </button>
    </div>
    {open === provider.id && <div className="provider-accounts">
      {usageStore?.manual && <p className="muted">{usageEntry?.usage && !usageEntry.restored
        ? 'Последняя проверка: ' + usageTime(usageEntry)
        : 'Нажмите «Обновить лимиты», чтобы получить данные по аккаунтам.'}</p>}
      {(accounts[provider.id] ?? []).map((account) => {
        const usageAccount = usageEntry?.usage?.accounts.find((row) => row.credentialId === account.credentialId);
        return <div className="provider-account" key={account.credentialId}>
          <div className="provider-account-main">
            <span className="provider-account-label">
              <strong>{account.label}</strong>
              <small>{account.detail || account.type}</small>
              {account.active && <span className="badge badge-on">текущий</span>}
            </span>
            <button className="icon quiet" title="Отключить аккаунт" aria-label={'Отключить аккаунт ' + account.label}
              disabled={!!busy} onClick={() => void logout(provider.id, account)}><LogOut size={14} /></button>
          </div>
          {usageAccount !== undefined && <AccountUsage account={usageAccount} now={now} />}
        </div>;
      })}
      {accounts[provider.id] && !accounts[provider.id].length && <p className="muted">Сохранённых аккаунтов нет.</p>}
      {deadAccounts.length > 0 && <div className="dead-accounts">
        <h4 className="provider-group">Отозванные сессии · {deadAccounts.length}</h4>
        {deadAccounts.map((dead) => <div className="dead-account" key={dead.credentialId}>
          <span className="provider-account-label">
            <strong>{dead.email ?? 'аккаунт ' + dead.credentialId}</strong>
            <small>{whenFormatter.format(dead.disabledAt)} · {deadAccountReason(dead.disabledCause)}</small>
          </span>
          <button className="outline" disabled={!!busy} onClick={() => void login(provider.id)}>
            <LogIn size={14} /> {isCodexLogin(provider.id) ? 'Новый профиль' : 'Перелогиниться'}
          </button>
        </div>)}
      </div>}
      {rejectedAccounts.length > 0 &&
        <p className="muted">Без отчёта лимитов: {rejectedAccounts.map((row) =>
          (row.email ?? row.accountId ?? 'аккаунт') + (row.usageAuthRejected !== undefined ? ' (HTTP ' + row.usageAuthRejected + ')' : ''),
        ).join(', ')}</p>}
      {usageEntry?.error !== undefined && <p className="error-text" role="alert">Лимиты: {usageEntry.error}</p>}
    </div>}
  </div>;

  return <Dialog title="Провайдеры и аккаунты" icon={<KeyRound size={19} />} onClose={onClose}>
    <div className="new-form">
      <p className="muted">Профиль: <strong>{profile || 'профиль запуска Relay (OMP)'}</strong>. Новый вход Codex откроет отдельную вкладку.
        Чтобы сменить аккаунт в этом чате без повторного входа, нажмите «Профиль Codex» в шапке после завершения ответа.</p>
      {loginError && <p className="error-text" role="alert">Список входа: {loginError}</p>}
      {modelsError && <p className="error-text" role="alert">Каталог моделей: {modelsError}</p>}
      {((!providers && !loginError) || (!modelProviders && !modelsError)) && <p className="muted">Загружаем…</p>}
      {providers?.length === 0 && modelProviders?.size === 0 && !loginError && !modelsError && <p className="muted">Провайдеры не найдены.</p>}
      {connected.length > 0 && <h3 className="provider-group">Подключённые · {connected.length}</h3>}
      {connected.map(renderRow)}
      {disconnected.length > 0 && <h3 className="provider-group">Не подключённые · {disconnected.length}</h3>}
      {disconnected.map(renderRow)}
      <div className="dialog-actions">
        {open !== undefined && <button className="outline" disabled={usageLoading} onClick={refreshUsage}>
          <RefreshCw size={14} /> {usageLoading ? 'Обновляем…' : 'Обновить лимиты'}
        </button>}
        <button className="outline" onClick={onClose}>Закрыть</button>
      </div>
    </div>
  </Dialog>;
}