import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ChatSnapshot, ScheduledPrompt } from '../../../server/types';
import { useWorkspace } from '../state';
import { Dialog } from './ApprovalDialog';

export function AutomationDialog({ chat, close }: { chat: ChatSnapshot; close(): void }) {
  const { rpc } = useWorkspace();
  const [mode, setMode] = useState<'schedule' | 'loop'>('schedule');
  const [message, setMessage] = useState('');
  const [when, setWhen] = useState('');
  const [delay, setDelay] = useState('');
  const [reset, setReset] = useState(false);
  const [count, setCount] = useState('3');
  const [minutes, setMinutes] = useState('');
  const [gate, setGate] = useState('');
  const [command, setCommand] = useState('');
  const [jobs, setJobs] = useState<ScheduledPrompt[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const draftRevision = useRef(0);
  const listRevision = useRef(0);
  const mutating = useRef(false);
  const id = chat.info.id;
  const expectedSessionId = chat.info.sessionId;
  const loop = chat.promptLoop;
  useEffect(() => {
    if (mode !== 'schedule' || busy) return;
    let refreshing = false;
    async function refresh() {
      if (refreshing || mutating.current) return;
      refreshing = true;
      const revision = ++listRevision.current;
      try {
        const list = await rpc.request<ScheduledPrompt[]>('gui_schedule_list', id);
        if (revision === listRevision.current) setJobs(list);
      } catch (cause) {
        if (revision === listRevision.current) setError(cause instanceof Error ? cause.message : String(cause));
      } finally { refreshing = false; }
    }
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => { listRevision.current++; clearInterval(timer); };
  }, [rpc, id, mode, busy]);

  async function mutate(action: () => Promise<void>) {
    if (mutating.current) return;
    mutating.current = true;
    listRevision.current++;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { mutating.current = false; setBusy(false); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const condition = gate && command.trim();
    if (mode === 'loop' && condition && !window.confirm(`Запускать в рабочей папке OMP после каждой итерации?\n\n${condition}`)) return;
    const revision = draftRevision.current;
    await mutate(async () => {
      if (mode === 'schedule') setJobs(await rpc.request('gui_schedule_add', id, reset && chat.native?.schedule
        ? { message, expectedSessionId, when: 'reset' }
        : { message, expectedSessionId, dueAt: delay ? Date.now() + Number(delay) * 60_000 : new Date(when).getTime() }));
      else await rpc.request('gui_loop_start', id, {
        message, expectedSessionId, count: Number(count), minutes: Number(minutes), mode: gate,
        command: condition || undefined, confirmed: !!condition,
      });
      if (revision === draftRevision.current) setMessage('');
    });
  }
  function cancel(jobId: string) {
    return mutate(async () => { setJobs(await rpc.request('gui_schedule_cancel', id, { jobId, expectedSessionId })); });
  }
  const statuses = { running: 'выполняется', paused: 'на паузе', stopped: 'остановлен', completed: 'завершён', failed: 'ошибка' } as const;
  return <Dialog title="Автоматизация Relay" onClose={close}>
    <form className="new-form" onChange={() => { draftRevision.current++; }} onSubmit={event => void submit(event)}>
      <label>Действие <select value={mode} onChange={event => {
        listRevision.current++;
        setError('');
        setMode(event.target.value === 'loop' ? 'loop' : 'schedule');
      }}>
        <option value="schedule">Отложить отправку</option><option value="loop">Повторять запрос</option>
      </select></label>
      <label>Запрос <textarea required value={message} maxLength={32000} onChange={event => setMessage(event.target.value)} /></label>
      {mode === 'schedule' ? <>
        {chat.native?.schedule && <label><input type="checkbox" checked={reset} onChange={event => setReset(event.target.checked)} />
          После сброса лимита провайдера</label>}
        {!reset && <>
          <label>Местные дата и время <input required={!delay} type="datetime-local" value={when}
            onChange={event => { setDelay(''); setWhen(event.target.value); }} /></label>
          <label>Или через минут <input required={!when} type="number" min="1" max="525600" value={delay}
            onChange={event => { setWhen(''); setDelay(event.target.value); }} /></label>
        </>}
        {chat.native?.schedule && <p className="muted">OMP хранит новые запросы в сессии и отправит их, когда сессия открыта.</p>}
      </>
        : <>
          <label>Максимум итераций <input type="number" min="0" max="100" value={count} onChange={event => setCount(event.target.value)} /></label>
          <label>Максимум минут <input type="number" min="0" max="1440" value={minutes} onChange={event => setMinutes(event.target.value)} /></label>
          {chat.supportsBashExcludeFromContext && <>
            <label>Условие продолжения <select value={gate} onChange={event => setGate(event.target.value)}>
              <option value="">Без команды</option><option value="while">Продолжать при коде 0</option><option value="until">Остановить при коде 0</option>
            </select></label>
            {gate && <label>Команда Bash <input required value={command} onChange={event => setCommand(event.target.value)} /></label>}
          </>}
          {loop && <p role="status">Цикл {statuses[loop.status]} · итераций: {loop.iteration}{loop.error && ` · ${loop.error}`}</p>}
          {loop?.status === 'running' && <button type="button" onClick={() => void rpc.request('gui_loop_pause', id).catch(cause => setError(String(cause)))}>Приостановить после текущего ответа</button>}
          {loop?.status === 'paused' && <button type="button" onClick={() => void rpc.request('gui_loop_resume', id).catch(cause => setError(String(cause)))}>Возобновить цикл</button>}
          {(loop?.status === 'running' || loop?.status === 'paused') &&
            <button type="button" onClick={() => void rpc.request('gui_loop_stop', id).catch(cause => setError(String(cause)))}>Остановить цикл</button>}
        </>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      <button className="primary" disabled={busy || (mode === 'loop' && (loop?.status === 'running' || loop?.status === 'paused' || chat.state?.isStreaming))}>
        {mode === 'schedule' ? 'Запланировать' : 'Запустить цикл'}
      </button>
    </form>
    {mode === 'schedule' && jobs.map(job => <div key={job.id} className="workspace-file">
      <p>{new Date(job.dueAt).toLocaleString('ru-RU')} — {job.message}{job.id.startsWith('omp:') && ' · OMP'}</p>
      {job.status === 'sending' ? <span>Отправляется</span>
        : job.status === 'unknown' ? <>
          <span>Неизвестно, был ли запрос отправлен. Relay не повторит отправку автоматически.</span>
          <button type="button" disabled={busy} onClick={() => void cancel(job.id)}>Убрать запись</button>
        </> : <button type="button" disabled={busy} onClick={() => void cancel(job.id)}>{job.status === 'failed' ? 'Убрать' : 'Отменить'}</button>}
      {job.error && <p className="inline-error">{job.error}</p>}
    </div>)}
  </Dialog>;
}
