import { useState } from 'react';
import { activeProfileOf, type ChatSnapshot, type ChatTab } from '../../../server/types';
import { RPC_OUTCOME_UNKNOWN } from '../../../server/rpc-policy';
import { useWorkspace } from '../state';
import { blockers, intersects, job, jobPrompt, number, readyToAccept, type Job } from './model';
import { useSaved } from './storage';

export type Plan = { jobs: Job[]; accepted?: string; parallel: number };
export const emptyPlan: Plan = { jobs: [], parallel: 2 };
const tokens = (chat?: ChatSnapshot) => {
  const t = chat?.stats?.tokens;
  return t && (t.total ?? t.input + t.output);
};
export function PlanBoard({ chat, name }: { chat: ChatSnapshot; name: string }) {
  const { store, rpc, capture, connected, toast } = useWorkspace();
  const [plan, save, volatile] = useSaved<Plan>('board.' + name, emptyPlan, 'sessionStorage');
  const { jobs, parallel } = plan;
  const [text, setText] = useState('');
  const [review, setReview] = useState(false);
  const [paths, setPaths] = useState('');
  const [limit, setLimit] = useState('');
  const [after, setAfter] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const { info } = chat;
  const targets = Object.values(store.tabs).filter(({ info: t }) => t.cwd === info.cwd && t.storageId === info.storageId && activeProfileOf(t) === activeProfileOf(info));
  const active = jobs.filter(j => j.status === 'issued');
  function update(row: Job, change: Partial<Job>) {
    return save({ parallel, jobs: jobs.map(j => row.id === j.id ? { ...j, ...change } : j) });
  }
  function blocked(row: Job, target?: ChatTab) {
    return blockers(row, jobs) || (active.length >= parallel ? 'Достигнут лимит параллельности'
      : !target ? 'Выберите чат' : target.info.status !== 'ready' || target.info.approval === 'yolo' || target.hasActiveAgents ||
        target.compacting || target.streaming || target.waiting || target.automationActive || active.some(j => j.owner === row.owner)
        ? 'Нужен свободный чат с подтверждениями' : '');
  }
  async function send(row: Job, target: ChatTab) {
    const message = jobPrompt(row);
    if (pending || blocked(row, target) || !window.confirm(`Отправить в «${target.title}»? Это вызов модели.\n\n${message}`)) return;
    const startTokens = tokens(store.chats[target.info.id]);
    // Reserve BEFORE the request. Switching views, a closed panel or a lost ACK must never resend it.
    const issued = { ...row, status: 'issued' as const, startTokens };
    if (!update(row, issued)) {
      toast('Не удалось сохранить резерв. Задача не отправлена.'); return;
    }
    setPending(true);
    try {
      await rpc.request('gui_job', target.info.id, { source: info.id, sourceSession: info.sessionId, expectedSessionId: row.owner,
        expectedProfile: activeProfileOf(info) ?? '', review: row.review, message });
      toast('Задание принято. Проверьте результат в чате исполнителя.');
    } catch (error) {
      if (!(error instanceof Error && error.cause === RPC_OUTCOME_UNKNOWN)) {
        // Never overwrite edits made while this panel was closed; release manually after inspection.
        toast('Отказ: ' + String(error) + '. После проверки снимите резерв.');
      } else capture(error);
    } finally { setPending(false); }
  }
  function add(rows: Job[]) {
    const work = rows.filter(j => !j.review);
    // A previous review cannot approve a later change.
    const existing = work.length ? jobs.map(j => j.review ? { ...j, status: 'todo' as const, evidence: undefined } : j) : jobs;
    save({ parallel, jobs: [...existing, ...rows] });
  }
  const tasks = chat.state?.todoPhases?.flatMap(phase => phase.tasks.filter(t => t.status !== 'completed').map(t => `${phase.name}: ${t.content}`));
  return <>
    <h3>План проекта · {jobs.filter(j => j.status === 'done').length}/{jobs.length}</h3>
    <p>Локально для этой вкладки браузера и сессии. Независимые задачи можно отправлять в разные открытые чаты. Пустая область означает весь проект.</p>
    {volatile && <p role="alert">Хранилище недоступно. План не сохранён.</p>}
    <fieldset disabled={pending || !!plan.accepted}>
      <label>Одновременных заданий <select value={parallel} onChange={e => save({ jobs, parallel: Number(e.target.value) })}>
        {[1,2,3,4,5,6,7,8].map(n => <option key={n}>{n}</option>)}</select></label>
      <form onSubmit={e => {
        e.preventDefault(); if (!text.trim() || active.some(j => j.review)) return;
        add([{ ...job(text.trim(), review), paths, limit: Number(limit), after }]);
        setText(''); setPaths(''); setAfter([]); setLimit(''); setReview(false);
      }}>
        <textarea rows={3} maxLength={12000} required aria-label="Задание" value={text} onChange={e => setText(e.target.value)} placeholder="Задача и критерии приёмки" />
        <input aria-label="Область правок" value={paths} maxLength={1000} placeholder="Пути через запятую: web/src, README.md" onChange={e => setPaths(e.target.value)} />
        <input aria-label="Ориентир токенов" type="number" min="1" max="100000000" value={limit} placeholder="Ориентир в токенах" onChange={e => setLimit(e.target.value)} />
        <label><input type="checkbox" checked={review} onChange={e => setReview(e.target.checked)} /> Независимое ревью</label>
        {jobs.some(j => !j.review) && <details><summary>Зависимости · {after.length}</summary>{jobs.map((j,i) => !j.review && <label key={j.id}>
          <input type="checkbox" checked={after.includes(j.id)} onChange={e => setAfter(e.target.checked ? [...after,j.id] : after.filter(id => id !== j.id))} />#{i+1} {j.text.slice(0,75)}</label>)}</details>}
        <button className="primary" disabled={!text.trim() || active.some(j => j.review)}>Добавить задачу</button>
      </form>
      {!!tasks?.length && <button className="outline" disabled={!!active.length} onClick={() => add(tasks.filter(t => !jobs.some(j => j.text === t)).map(t => job(t)))}>Из списка OMP</button>}
      {jobs.map((row,i) => {
        const eligible = targets.filter(t => !row.review || t.info.sessionId !== info.sessionId && !jobs.some(j => !j.review && j.owner === t.info.sessionId));
        const target = eligible.find(t => t.info.sessionId === row.owner);
        const reason = blocked(row, target);
        const now = tokens(target && store.chats[target.info.id]);
        const delta = now != null && row.startTokens != null && row.startTokens <= now ? now - row.startTokens : undefined;
        const collisions = jobs.flatMap((j,k) => !j.review && j !== row && j.status !== 'done' && intersects(j,row) ? ['#' + (k+1)] : []);
        return <article className="wb-card" key={row.id}>
          <strong>#{i+1} · {row.review ? 'Проверка' : 'Работа'} · {row.status === 'done' ? 'Готово' : row.status === 'issued' ? 'Выдано / резерв' : 'План'}</strong>
          <div>{row.text}</div><small>{row.paths || 'Весь проект'}{row.after.length > 0 && ' ← ' + row.after.map(id => '#' + (jobs.findIndex(j => j.id === id)+1)).join(', ')}</small>
          {row.status === 'todo' && <>
            {!!collisions.length && !row.review && <small className="warn">Общая область с {collisions.join(', ')}</small>}
            <select aria-label={'Исполнитель #' + (i+1)} value={target?.info.sessionId ?? ''} onChange={e => update(row, { owner: e.target.value })}>
              <option value="">Выберите чат</option>{eligible.map(t => <option key={t.info.id} value={t.info.sessionId}>{t.title}</option>)}
            </select>
            {row.review && <small>Нужен отдельный чат, не участвовавший в реализации. «Только чтение» — инструкция; ограничьте инструменты при создании чата.</small>}
            {reason && <small>{reason}</small>}
            <button className="outline" disabled={!connected || !!reason || !target || volatile} onClick={() => target && void send(row,target)}>Проверить и отправить…</button>
            <button className="outline" disabled={jobs.some(j => j.after.includes(row.id))} onClick={() => {
              setAfter(after.filter(id => id !== row.id)); save({ parallel, jobs: jobs.filter(j => j.id !== row.id) });
            }}>Убрать</button>
          </>}
          {row.status === 'issued' && <>
            <small className={row.limit && delta != null && delta > row.limit ? 'warn' : ''}>{target?.title || 'Чат не открыт'} · Δ сессии: {number(delta)} / {row.limit || '∞'} ток.</small>
            <textarea rows={2} placeholder="Результат и доказательства проверки" value={row.evidence ?? ''} onChange={e => update(row, { evidence: e.target.value })} />
            <button className="primary" disabled={!row.evidence?.trim() || !target || !connected || target.info.status !== 'ready' || !!target.streaming || !!target.hasActiveAgents || !!target.waiting || !!target.compacting || !!target.automationActive} onClick={() => update(row,{status:'done'})}>Подтвердить результат</button>
            <button className="outline" onClick={() => { if (confirm('Снять резерв? Это не остановит работу. Проверьте чат перед повтором.')) update(row, {status:'todo', evidence:undefined}); }}>Снять резерв</button>
          </>}
          {row.status === 'done' && <small>{row.evidence}</small>}
        </article>;
      })}
      {!!jobs.length && !jobs.some(j => j.review) && <button className="outline" onClick={() => add([job('Сверь изменения с требованиями и результатами тестов. Обоснуй каждое замечание.', true)])}>+ Независимая проверка</button>}
      <button className="primary" disabled={!readyToAccept(jobs)} onClick={() => save({ ...plan, accepted: new Date().toLocaleString('ru-RU') })}>Принять после ревью</button>
    </fieldset>
    {plan.accepted && <strong>Принято · {plan.accepted}</strong>}
    {!!jobs.length && <button className="outline" disabled={!!active.length} onClick={() => { if (confirm('Удалить локальный план и отметки?')) { save(emptyPlan); setAfter([]); } }}>Очистить план</button>}
  </>;
}
