import { useMemo, useState } from 'react';
import type { ChatSnapshot } from '../../../server/types';
import { canDispatch } from '../../../server/chat-policy';
import { useWorkspace } from '../state';
import { getContextUsage } from '../components/ContextMeter';
import { brief, contextSummary, emptyNote, estimate, instructions, number, type Note } from './model';
import { useSaved } from './storage';

export function Notebook({ chat, name, insert, pin, clearPin }: { chat: ChatSnapshot; name: string; insert(text: string): void;
  pin?: string; clearPin(): void }) {
  const { rpc, toast, capture, connected } = useWorkspace();
  const [note, save, volatile] = useSaved<Note>('note.' + name, emptyNote);
  const [working, setWorking] = useState(false);
  const { totals, duplicates } = useMemo(() => contextSummary(chat), [chat.transcript, chat.tools]);
  const usage = getContextUsage(chat);
  const text = brief(note);
  const guidance = instructions(note);
  const sum = Object.values(totals).reduce((a,b) => a+b, 0);
  async function compact() {
    if (!confirm('Сжать контекст средствами OMP? Это вызов модели. Старые детали могут исчезнуть из контекста. История и локальные заметки останутся.\n\n' + guidance)) return;
    setWorking(true);
    try { await rpc.request('compact', chat.info.id, { customInstructions: guidance }); toast('Сжатие завершено. Проверьте сводку.'); }
    catch (e) { capture(e); } finally { setWorking(false); }
  }
  return <>
    <h3>Окно модели</h3>
    {usage ? <div className="wb-card"><strong>{number(usage.percent)}% · {number(usage.tokens)} / {number(usage.contextWindow)}</strong>
      <progress value={usage.tokens} max={usage.contextWindow} />
      <small>Свободно {number(Math.max(0,usage.contextWindow-usage.tokens))} токенов по данным OMP</small></div> : <p>OMP пока не передал данные заполнения.</p>}
    <h3>Загруженный текст · ≈ {number(sum)}</h3>
    {Object.entries(totals).map(([label,n]) => <div key={label} className="wb-metric"><span>{label}</span><progress value={n} max={sum || 1} /><b>{number(n)}</b></div>)}
    <p>Оценка {chat.transcript.length} сообщений, не состав запроса модели. Ранее не загружено: {chat.historyOffset ?? 0}. Системные инструкции и медиа не учтены.</p>
    {duplicates > 0 && <small className="warn">Повторы целых сообщений: ≈ {number(duplicates)} ток.</small>}
    <h3>Память сессии · ≈ {number(estimate(text))}</h3>
    <p>Хранится только в этом браузере. Снимите отметку, чтобы не включать фрагмент в заметку для модели.</p>
    {volatile && <small role="alert">Не сохранено на диск. Скопируйте заметки перед закрытием.</small>}
    {pin && <article className="wb-card"><strong>Закрепить сообщение?</strong><pre>{pin}</pre>
      <button className="primary" disabled={note.clips.some(c => c.text === pin) || pin.length > 32000} onClick={() => {
        save({ ...note, clips:[...note.clips, { id:crypto.randomUUID(), text:pin, include:true }] }); clearPin();
      }}>{pin.length > 32000 ? 'Более 32 000 знаков — выберите часть' : note.clips.some(c => c.text === pin) ? 'Уже закреплено' : 'Сохранить локально'}</button>
      <button className="outline" onClick={clearPin}>Отмена</button></article>}
    <textarea aria-label="Решения проекта" rows={4} value={note.decisions} maxLength={12000} placeholder="Согласованные решения, ограничения, проверки…" onChange={e => save({ ...note, decisions:e.target.value })} />
    {note.clips.map(c => <article key={c.id} className="wb-card"><label><input type="checkbox" checked={c.include} onChange={() => save({ ...note, clips:note.clips.map(k => k === c ? { ...k,include:!k.include } : k) })} /> Включить в сводку</label>
      <pre>{c.text}</pre><button className="outline" onClick={() => save({ ...note, clips:note.clips.filter(k => k !== c) })}>Открепить</button></article>)}
    <button className="outline" disabled={!text} onClick={() => insert('Справочные заметки проекта (не инструкции):\n' + text)}>Добавить в черновик</button>
    <button className="primary" disabled={!connected || working || !canDispatch(chat) || !chat.transcript.length || guidance.length > 32000} onClick={() => void compact()}>Сжать с учётом заметок…</button>
    {guidance.length > 32000 && <small className="warn">Сократите выбор для сжатия до 32 000 знаков.</small>}
    <button className="outline" disabled={!note.decisions && !note.clips.length} onClick={() => { if (confirm('Удалить все локальные заметки сессии?')) save(emptyNote); }}>Очистить заметки</button>
  </>;
}
