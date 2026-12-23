import { useEffect, useState } from 'react';
import type { ChatSnapshot } from '../../../server/types';
import { useWorkspace } from '../state';
import { Dialog } from './ApprovalDialog';

interface Checker { id: string; label: string; command: string }
const statusLabels: Record<string, string> = {
  running: 'Выполняется', clean: 'Проверки прошли', unresolved: 'Не все проблемы исправлены',
  unsupported: 'Нет доступных проверок', cancelled: 'Отменено', failed: 'Ошибка',
};

export function CleanseDialog({ chat, onClose }: { chat: ChatSnapshot; onClose(): void }) {
  const { connected, rpc, capture } = useWorkspace();
  const { id, sessionId, status } = chat.info;
  const ready = connected && status === 'ready';
  const running = chat.cleanse?.status === 'running';
  const [tests, setTests] = useState(false);
  const [checkers, setCheckers] = useState<Checker[]>();
  const [target, setTarget] = useState('all');
  const [request, setRequest] = useState('');
  const [agents, setAgents] = useState('');
  const [model, setModel] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!ready || running) return;
    let active = true;
    void rpc.request<{ checkers: Checker[] }>('get_cleanse_checkers', id, { sessionId, includeTests: tests }).then(result => {
      if (!active) return;
      setCheckers(result.checkers);
      setTarget(previous => previous.startsWith('checker:') && !result.checkers.some(item => 'checker:' + item.id === previous) ? 'all' : previous);
    }, error => { if (active) capture(error); });
    return () => { active = false; };
  }, [ready, running, rpc, id, sessionId, tests, capture]);

  const canStart = ready && !running && !sending && !chat.state?.isStreaming && !chat.state?.isCompacting &&
    (target === 'custom' ? !!request.trim() : !!checkers?.length);

  async function send(cancel: boolean) {
    if (!ready || sending || (cancel ? !running : !canStart)) return;
    if (!cancel && !window.confirm('Запустить Cleanse? OMP сможет изменять файлы проекта для исправления найденных проблем.')) return;
    setSending(true);
    try {
      if (cancel) await rpc.request('cleanse_cancel', id, { sessionId });
      else await rpc.request('cleanse_start', id, {
        sessionId, includeTests: tests, checker: target.startsWith('checker:') ? target.slice(8) : undefined,
        request: target === 'custom' ? request.trim() : undefined,
        maxAgents: agents ? Number(agents) : undefined, model: model.trim() || undefined,
      });
    } catch (error) { capture(error); }
    finally { setSending(false); }
  }

  return <Dialog title="Проверка и исправление (/cleanse)" onClose={onClose}>
    {!running && <form onSubmit={event => { event.preventDefault(); void send(false); }}>
      <label htmlFor="cleanse-target">Что проверить</label>
      <select id="cleanse-target" value={target} onChange={event => setTarget(event.target.value)}>
        <option value="all">Все настроенные проверки</option>
        {(checkers ?? []).map(checker => <option key={checker.id} value={'checker:' + checker.id} title={checker.command}>{checker.label}</option>)}
        <option value="custom">Задать проверку текстом</option>
      </select>
      {target === 'custom' ? <label>Задание <textarea required value={request} onChange={event => setRequest(event.target.value)} rows={2} /></label>
        : checkers?.length === 0 && <p className="muted">Настроенные проверки не найдены.</p>}
      <label><input type="checkbox" checked={tests} onChange={event => { setCheckers(undefined); setTests(event.target.checked); }} /> Включить тесты проекта</label>
      <label>Лимит агентов <input type="number" min="1" step="1" value={agents} onChange={event => setAgents(event.target.value)} placeholder="По умолчанию" /></label>
      <label>Модель <input value={model} placeholder="@smol" onChange={event => setModel(event.target.value)} /></label>
      <div className="dialog-actions"><button className="primary" disabled={!canStart}>Запустить</button></div>
    </form>}
    {chat.cleanse && <>
      <p role="status">{statusLabels[chat.cleanse.status] ?? chat.cleanse.status}</p>
      {chat.cleanse.lines.length > 0 && <pre className="cleanse-log" aria-label="Журнал Cleanse">{chat.cleanse.lines.join('\n')}</pre>}
    </>}
    {running && <div className="dialog-actions"><button className="outline" disabled={!ready || sending} onClick={() => void send(true)}>Отменить Cleanse</button></div>}
  </Dialog>;
}
