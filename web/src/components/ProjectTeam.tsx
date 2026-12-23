import { useEffect, useRef, useState } from 'react';
import { ChevronRight, LoaderCircle, UsersRound } from 'lucide-react';
import { activeProfileOf, type ChatSnapshot } from '../../../server/types';
import { canUnload } from '../../../server/workbench';
import { RPC_OUTCOME_UNKNOWN } from '../../../server/rpc-policy';
import { useWorkspace } from '../state';
import prompt from './project-team.md?raw';

type Request = { phase: 'sending' | 'accepted' | 'settled' | 'unknown' | 'failed'; lastKey?: string; acceptedAt?: number; error?: string };

// Keep admission state in the workspace: closing the catalog must not allow a second send.
export function useProjectTeam(chat?: ChatSnapshot) {
  const { rpc, connected, toast } = useWorkspace();
  const [requests, setRequests] = useState<Record<string, Request>>({});
  const pending = useRef(new Set<string>());
  const info = chat?.info;
  const profile = info && (activeProfileOf(info) ?? '');
  const owner = JSON.stringify([info?.id, info?.sessionId, profile]);
  const request = requests[owner];
  const lastKey = chat?.transcript.at(-1)?.key;
  const blocked = !connected ? 'Нет соединения с Relay.' : !chat ? 'Откройте чат в папке проекта.'
    : chat.info.approval === 'yolo' ? 'Выберите режим с подтверждениями.'
    : !canUnload(chat) ? 'Нужен свободный чат без активных задач и очереди.' : '';
  const accepted = request?.phase === 'accepted';
  const finished = request?.phase === 'settled';
  // An ACK confirms admission, not file creation. Refresh once when the session is idle again.
  useEffect(() => {
    if (!accepted || blocked) return;
    function transition(phase: 'unknown' | 'settled') {
      setRequests(prev => prev[owner] === request ? { ...prev, [owner]: { phase } } : prev);
    }
    if (request.lastKey !== lastKey) { transition('settled'); return; }
    // A provider can fail before the first transcript event. Never resend automatically.
    const timer = window.setTimeout(() => transition('unknown'), Math.max(0, request.acceptedAt! + 15_000 - Date.now()));
    return () => window.clearTimeout(timer);
  }, [accepted, request, owner, lastKey, blocked]);
  const sending = request?.phase === 'sending';
  const unknown = request?.phase === 'unknown';
  const disabled = !!blocked || sending || accepted;
  const status = sending ? 'Отправляем запрос…' : unknown ? 'Нет подтверждения результата. Перед повтором проверьте чат.'
    : accepted ? 'Запрос принят. Следите за ответом и подтверждениями в чате.'
    : blocked || request?.error || (finished ? 'Проверьте отчёт в чате. Для запуска откройте новый чат в той же папке.' : '');

  async function send() {
    if (!info || disabled || pending.current.has(owner)) return;
    if (unknown && !window.confirm('Запрос мог быть принят. Вы проверили переписку и хотите отправить его снова?')) return;
    const update = (next: Request) => setRequests(prev => ({ ...prev, [owner]: next }));
    pending.current.add(owner);
    update({ phase: 'sending' });
    try {
      // Same checks as a workbench task; no editorUpdateId, draft text or attachments.
      await rpc.request('gui_job', info.id, { source: info.id, sourceSession: info.sessionId,
        expectedSessionId: info.sessionId, expectedProfile: profile, message: prompt.trim() });
      update({ phase: 'accepted', lastKey, acceptedAt: Date.now() });
      toast('Запрос на создание команды отправлен в чат.');
    } catch (error) {
      if (error instanceof Error && error.cause === RPC_OUTCOME_UNKNOWN) {
        update({ phase: 'unknown' });
        toast('Проверьте чат: неизвестно, принят ли запрос на создание команды.');
      } else {
        const reason = error instanceof Error ? error.message : String(error);
        update({ phase: 'failed', error: reason });
        toast(reason);
      }
    } finally { pending.current.delete(owner); }
  }
  return { send, status, disabled, sending, unknown, error: !!request?.error, refresh: finished ? request : undefined,
    existing: chat?.commands.some(command => command.name === 'relay-team') };
}

export type ProjectTeamAction = ReturnType<typeof useProjectTeam>;

export function ProjectTeam({ action }: { action: ProjectTeamAction }) {
  return <section className="project-team" aria-label="Команда проекта">
    <p>Модель изучит проект, подберёт специалистов и создаст в <code>.omp</code> их профили и команду <code>/relay-team</code>.</p>
    <button type="button" className="primary" disabled={action.disabled} onClick={() => void action.send()}>
      {action.sending ? <LoaderCircle className="spinner" size={16}/> : <UsersRound size={16}/>}
      {action.unknown ? 'Повторить отправку' : action.existing ? 'Обновить команду' : 'Создать команду'}
    </button>
    <details><summary><ChevronRight size={14}/>Показать промпт</summary><pre>{prompt.trim()}</pre></details>
    <small>Запрос сразу уйдёт модели в этом чате. Возможны расходы. Сам аудит запустите отдельно.</small>
    {action.status && <p role="status" className={action.unknown || action.error ? 'error-text' : 'team-status'}>{action.status}</p>}
  </section>;
}
