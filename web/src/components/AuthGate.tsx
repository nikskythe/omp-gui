import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { KeyRound } from 'lucide-react';

const SESSION = '/auth/session';
const RETRY_MS = 2000;
const RelayAccessCheck = createContext<(() => void) | undefined>(undefined);

export function useRelayAccessCheck() {
  return useContext(RelayAccessCheck);
}

export function AuthGate({ children }: { children: ReactNode }) {
  const [access, setAccess] = useState<'checking' | 'offline' | 'locked' | 'ready'>('checking');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const recheck = useRef<(afterLogin?: boolean) => Promise<void>>(undefined);
  const checkAccess = useCallback(() => { void recheck.current?.(); }, []);

  useEffect(() => {
    let timer: number;
    let pending: AbortController | undefined;
    let deadline: number | null | undefined;
    async function check(afterLogin = false) {
      if (pending && !afterLogin) return;
      window.clearTimeout(timer);
      pending?.abort();
      const attempt = new AbortController();
      pending = attempt;
      try {
        const response = await fetch(SESSION, {
          cache: 'no-store', signal: AbortSignal.any([attempt.signal, AbortSignal.timeout(3000)]),
        });
        const expiresAt = response.ok ? (await response.json()).expiresAt : undefined;
        if (attempt.signal.aborted) return;
        if (response.status === 401) {
          if (afterLogin) setError('Браузер не сохранил сеанс входа. Проверьте настройки cookie.');
          else if (deadline !== undefined) setError('Сеанс входа закончился. Введите токен снова.');
          deadline = undefined;
          setAccess('locked');
          return;
        }
        if (expiresAt !== null && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))) throw new Error();
        const serverTime = Date.parse(response.headers.get('date') ?? '');
        deadline = expiresAt === null ? null : Date.now() + expiresAt - (Number.isNaN(serverTime) ? Date.now() : serverTime);
        setError('');
        setAccess('ready');
        if (deadline !== null) timer = window.setTimeout(check, Math.max(100, deadline - Date.now()));
      } catch {
        if (attempt.signal.aborted) return;
        if (deadline === undefined || (deadline !== null && deadline <= Date.now())) setAccess('offline');
        timer = window.setTimeout(check, RETRY_MS);
      } finally {
        if (pending === attempt) pending = undefined;
      }
    }
    function onReturn() {
      if (document.visibilityState === 'visible') void check();
    }
    recheck.current = check;
    void check();
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    window.addEventListener('online', onReturn);
    return () => {
      pending?.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
      window.removeEventListener('online', onReturn);
    };
  }, []);

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const form = event.currentTarget;
    const input = form.elements.namedItem('token') as HTMLInputElement;
    setSubmitting(true);
    setError('');
    try {
      const response = await fetch(SESSION, {
        method: 'POST', body: input.value, mode: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      if (response.status === 401) {
        setError('Неверный токен. Попробуйте ещё раз.');
        input.focus();
        input.select();
      } else if (response.ok) {
        form.reset();
        await recheck.current?.(true);
      } else {
        setError(response.status === 403 ? 'Relay отклонил вход с этого адреса.' : 'Не удалось войти. Попробуйте ещё раз.');
      }
    } catch {
      setError('Сервер Relay недоступен. Попробуйте ещё раз.');
    } finally {
      setSubmitting(false);
    }
  }

  if (access === 'ready') return <RelayAccessCheck.Provider value={checkAccess}>{children}</RelayAccessCheck.Provider>;
  return <main className="overlay">
    <section className="dialog" aria-labelledby="relay-auth-heading">
      <header className="dialog-head"><h2 id="relay-auth-heading"><KeyRound size={17} /> Вход в Relay</h2></header>
      {access === 'locked' ? <form className="new-form" method="post" action={SESSION} onSubmit={unlock}>
        <label htmlFor="relay-token">Токен доступа</label>
        <input id="relay-token" name="token" type="password" autoComplete="current-password" required />
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions"><button className="primary" disabled={submitting}>{submitting ? 'Вход…' : 'Войти'}</button></div>
      </form> : <>
        <p role="status">{access === 'checking' ? 'Проверяем доступ…' : 'Сервер Relay недоступен. Повторяем подключение…'}</p>
        {access === 'offline' && <div className="dialog-actions"><button className="outline" onClick={checkAccess}>Повторить сейчас</button></div>}
      </>}
    </section>
  </main>;
}
