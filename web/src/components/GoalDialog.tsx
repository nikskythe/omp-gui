import { useEffect, useState } from 'react';
import { Pause, Play, Target, Trash2 } from 'lucide-react';
import type { ChatSnapshot } from '../../../server/types';
import { useWorkspace } from '../state';
import { Dialog } from './ApprovalDialog';

const statusLabels: Record<string, string> = { active: 'Активна', paused: 'На паузе', achieved: 'Достигнута', dropped: 'Снята' };

export function GoalDialog({ chat, onClose }: { chat: ChatSnapshot; onClose(): void }) {
  const { rpc, capture, toast } = useWorkspace();
  const id = chat.info.id;
  const mode = chat.state?.goal;
  const goal = mode?.goal;
  const [objective, setObjective] = useState('');
  const [budget, setBudget] = useState('');
  const [busy, setBusy] = useState(false);
  const [interview, setInterview] = useState<boolean>();
  const guided = chat.native?.guidedGoal === true;
  const sessionId = chat.info.sessionId;

  useEffect(() => {
    if (!guided || goal) return;
    let active = true;
    void rpc.request<{ interview?: boolean }>('goal', id, { op: 'get' }).then(result => {
      if (active) setInterview(result.interview === true);
    }, cause => { if (active) capture(cause); });
    return () => { active = false; };
  }, [capture, goal, guided, id, rpc, sessionId]);

  async function run(op: 'create' | 'guided' | 'resume' | 'pause' | 'drop') {
    setBusy(true);
    try {
      const state = await rpc.request<{ interview?: boolean }>('goal', id, op === 'create'
        ? { op, objective: objective.trim(), token_budget: budget.trim() ? Number(budget) : undefined }
        : op === 'guided' ? { op, objective: objective.trim() || undefined } : { op }, 60_000);
      setInterview(state.interview === true);
      if (op === 'guided') {
        toast('Вопросы для постановки цели появятся в чате');
        onClose();
        return;
      }
      toast(op === 'create' ? 'Цель создана' : op === 'pause' ? 'Цель на паузе' : op === 'resume' ? 'Цель возобновлена'
        : interview ? 'Диалог закрыт' : 'Цель снята');
      if (op === 'create') { setObjective(''); setBudget(''); }
    } catch (cause) { capture(cause); }
    finally { setBusy(false); }
  }

  const percent = goal?.tokenBudget && goal.tokensUsed !== undefined ? Math.min(100, Math.round(goal.tokensUsed / goal.tokenBudget * 100)) : undefined;
  const minutes = goal ? Math.round(goal.timeUsedSeconds / 60) : 0;

  return <Dialog title="Цель сессии" icon={<Target size={19} />} onClose={onClose}>
    <div className="new-form">
      {goal ? <>
        <div className="goal-card">
          <div className="goal-head">
            <strong>{goal.objective}</strong>
            <span className="goal-status">{statusLabels[goal.status] ?? goal.status}{mode && !mode.enabled ? ' · пауза' : ''}</span>
          </div>
          {percent !== undefined && <div className="goal-progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: percent + '%' }} />
          </div>}
          <div className="goal-meta">
            <span>{goal.tokensUsed.toLocaleString('ru-RU')} ток.{goal.tokenBudget ? ' из ' + goal.tokenBudget.toLocaleString('ru-RU') : ''}</span>
            <span>· {minutes} мин</span>
          </div>
        </div>
        <div className="dialog-actions">
          <button className="outline" disabled={busy || !mode} onClick={() => void run(mode.enabled ? 'pause' : 'resume')}>
            {mode?.enabled ? <Pause size={15} /> : <Play size={15} />} {mode?.enabled ? 'Пауза' : 'Возобновить'}
          </button>
          <button className="outline" disabled={busy} onClick={() => void run('drop')}><Trash2 size={15} /> Снять цель</button>
          <button className="outline" onClick={onClose}>Закрыть</button>
        </div>
      </> : <>
        {interview && <p role="status">Диалог постановки цели открыт. Отвечайте на вопросы агента в чате.</p>}
        <label htmlFor="goal-objective">Что должна достигать сессия?</label>
        <textarea id="goal-objective" autoFocus rows={3} value={objective} disabled={busy}
          onChange={(event) => setObjective(event.target.value)} placeholder="Например: все тесты зелёные и документация обновлена" />
        <label htmlFor="goal-budget">Бюджет токенов (необязательно)</label>
        <input id="goal-budget" type="number" min={1000} step={1000} value={budget} disabled={busy}
          onChange={(event) => setBudget(event.target.value)} placeholder="Например: 200000" />
        <div className="dialog-actions">
          <button className="outline" onClick={onClose}>Отмена</button>
          {guided && (interview
            ? <button className="outline" disabled={busy} onClick={() => void run('drop')}>Закрыть диалог постановки цели</button>
            : <button className="outline" disabled={busy || interview === undefined} onClick={() => void run('guided')}>Помочь сформулировать цель</button>)}
          <button className="primary" disabled={busy || !objective.trim()} onClick={() => void run('create')}><Target size={16} /> Создать цель</button>
        </div>
      </>}
    </div>
  </Dialog>;
}