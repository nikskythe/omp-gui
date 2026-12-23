import { useState } from 'react';
import { Settings, Square } from 'lucide-react';
import type { ChatSnapshot } from '../../../server/types';
import { useWorkspace } from '../state';
import { Dialog } from './ApprovalDialog';

export function SettingsDialog({ chat, onClose }: { chat: ChatSnapshot; onClose(): void }) {
  const { rpc, capture, toast } = useWorkspace();
  const id = chat.info.id;
  const state = chat.state;
  const [pending, setPending] = useState(false);
  const [lease, setLease] = useState<{ sessionId: string; label: string }>();
  const { autoRetry, cacheWarming, compactEvents, hostTools, hostUris } = chat.sessionOptions ?? {};

  async function set(type: string, params: Record<string, unknown>) {
    if (pending) return;
    setPending(true);
    try {
      await rpc.request(type, id, params, 30_000);
      if (type === 'abort_retry') toast('Запрос на отмену повтора отправлен');
    } catch (cause) { capture(cause); }
    finally { setPending(false); }
  }

  async function checkLease() {
    const sessionId = state?.sessionId;
    if (!sessionId || pending) return;
    setPending(true);
    setLease(undefined);
    try {
      const { held, unknown } = await rpc.request<{ held: string[]; unknown: string[] }>(
        'get_session_lease', id, { sessionIds: [sessionId] },
      );
      setLease({ sessionId, label: held.includes(sessionId) ? 'Занята процессом OMP'
        : unknown.includes(sessionId) ? 'Не удалось определить' : 'Свободна' });
    } catch (cause) { capture(cause); }
    finally { setPending(false); }
  }

  return <Dialog title="Настройки сессии" icon={<Settings size={19} />} onClose={onClose}>
    {chat.protocolVersion !== undefined && <p className="muted">OMP RPC v{chat.protocolVersion}</p>}
    <div className="settings-list">
      <label className="settings-row">
        <span>Режим скорости</span>
        <select className="control" value={state?.fastModeEnabled ? 'fast' : 'normal'} disabled={!state || pending}
          onChange={(event) => void set('set_fast_mode', { enabled: event.target.value === 'fast' })}>
          <option value="normal">Обычный</option>
          <option value="fast">Быстрый</option>
        </select>
      </label>
      {state?.slowModeSupported && <label className="settings-row">
        <span>Подробный режим{state.slowModeScope === 'global' ? ' (глобально)' : ''}</span>
        <select className="control" value={state.slowModeEnabled ? 'on' : 'off'} disabled={pending}
          onChange={(event) => void set('set_slow_mode', { enabled: event.target.value === 'on' })}>
          <option value="off">Выключен</option>
          <option value="on">Включен</option>
        </select>
      </label>}
      <label className="settings-row">
        <span>Уточнения во время ответа</span>
        <select className="control" value={state?.steeringMode ?? 'one-at-a-time'} disabled={!state || pending}
          onChange={(event) => void set('set_steering_mode', { mode: event.target.value })}>
          <option value="one-at-a-time">По одному</option>
          <option value="all">Все сразу</option>
        </select>
      </label>
      <label className="settings-row">
        <span>Сообщения после ответа</span>
        <select className="control" value={state?.followUpMode ?? 'all'} disabled={!state || pending}
          onChange={(event) => void set('set_follow_up_mode', { mode: event.target.value })}>
          <option value="all">Все сразу</option>
          <option value="one-at-a-time">По одному</option>
        </select>
      </label>
      <label className="settings-row">
        <span>Прерывание ответа</span>
        <select className="control" value={state?.interruptMode ?? 'immediate'} disabled={!state || pending}
          onChange={(event) => void set('set_interrupt_mode', { mode: event.target.value })}>
          <option value="immediate">Сразу</option>
          <option value="wait">После tool-call</option>
        </select>
      </label>
      <label className="settings-row">
        <span>Авто-сжатие контекста</span>
        <select className="control" value={state?.autoCompactionEnabled === false ? 'off' : 'on'} disabled={!state || pending}
          onChange={(event) => void set('set_auto_compaction', { enabled: event.target.value === 'on' })}>
          <option value="on">Включено</option>
          <option value="off">Выключено</option>
        </select>
      </label>
      <label className="settings-row">
        <span>Авто-повтор при ошибках</span>
        <select className="control" value={autoRetry === undefined ? '' : autoRetry ? 'on' : 'off'} disabled={!state || pending}
          onChange={(event) => void set('set_auto_retry', { enabled: event.target.value === 'on' })}>
          <option value="" disabled>Настройка OMP</option>
          <option value="on">Включен</option>
          <option value="off">Выключен</option>
        </select>
      </label>
      <label className="settings-row">
        <span>Прогрев кэша</span>
        <select className="control" value={cacheWarming ?? ''} disabled={!state || pending}
          onChange={(event) => void set('set_cache_warming', { mode: event.target.value })}>
          <option value="" disabled>Настройка OMP</option>
          <option value="off">Выключен</option>
          <option value="streaming">Во время стрима</option>
          <option value="idle">В простое</option>
        </select>
      </label>
      <div className="settings-row">
        <span>Прервать текущий повтор</span>
        <button className="outline" disabled={!state || pending} onClick={() => void set('abort_retry', {})}>
          <Square size={14} /> Прервать
        </button>
      </div>
      <div className="settings-section">
        <strong>Протокол Relay</strong>
        <div className="settings-row">
          <span>Блокировка сессии{lease && lease.sessionId === state?.sessionId && <small className="settings-hint" role="status"> — {lease.label}</small>}</span>
          <button type="button" className="outline" disabled={!state || pending} onClick={() => void checkLease()}>Проверить</button>
        </div>
        <label className="settings-row">
          <span>Сокращённый поток <small className="settings-hint">(без частичного текста и вывода инструментов)</small></span>
          <input type="checkbox" checked={!!compactEvents} disabled={!state || pending}
            onChange={(event) => void set('set_event_filter', { enabled: event.target.checked })} />
        </label>
        <label className="settings-row">
          <span>Инструмент <code>relay_session</code></span>
          <input type="checkbox" checked={!!hostTools} disabled={!state || pending}
            onChange={(event) => void set('set_host_tools', { enabled: event.target.checked })} />
        </label>
        <label className="settings-row">
          <span>Адрес <code>relay-session://current</code></span>
          <input type="checkbox" checked={!!hostUris} disabled={!state || pending}
            onChange={(event) => void set('set_host_uri_schemes', { enabled: event.target.checked })} />
        </label>
        <p className="settings-hint">Инструмент и адрес отдают только ID и название текущей сессии. Настройки сбрасываются при перезапуске процесса.</p>
      </div>
      <div className="dialog-actions"><button className="outline" onClick={onClose}>Закрыть</button></div>
    </div>
  </Dialog>;
}