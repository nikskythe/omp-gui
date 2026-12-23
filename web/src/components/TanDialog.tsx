import { useState } from 'react';
import type { ChatSnapshot } from '../../../server/types';
import { useWorkspace } from '../state';
import { Dialog } from './ApprovalDialog';

export function TanDialog({ chat, onClose }: { chat: ChatSnapshot; onClose(): void }) {
  const { rpc, connected, capture, toast } = useWorkspace();
  const [work, setWork] = useState('');
  const [sending, setSending] = useState(false);
  const ready = connected && chat.info.status === 'ready' && !!chat.info.sessionId;

  return <Dialog title="Фоновая ветка (/tan)" onClose={onClose}>
    <form onSubmit={async (event) => {
      event.preventDefault();
      if (!ready || sending || !work.trim()) return;
      setSending(true);
      try {
        await rpc.request('tan', chat.info.id, { work: work.trim(), sessionId: chat.info.sessionId }, 65_000);
        toast('Фоновая ветка запущена');
        onClose();
      } catch (error) { capture(error); }
      finally { setSending(false); }
    }}>
      <p className="muted">Отдельный агент получит контекст текущей сессии и выполнит задачу в фоне.</p>
      <label htmlFor="tan-work">Задание</label>
      <textarea id="tan-work" autoFocus required rows={4} value={work} disabled={sending} onChange={(event) => setWork(event.target.value)} />
      <div className="dialog-actions">
        <button className="outline" type="button" onClick={onClose}>Закрыть</button>
        <button className="primary" disabled={!ready || sending || !work.trim()}>{sending ? 'Запускаю…' : 'Запустить'}</button>
      </div>
    </form>
  </Dialog>;
}
