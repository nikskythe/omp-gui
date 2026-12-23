import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, MessageCircleQuestion, Square } from 'lucide-react';
import { latestBtwTurn, type BtwRecord, type BtwTurn, type ChatSnapshot } from '../../../server/types';
import { RPC_OUTCOME_UNKNOWN } from '../../../server/rpc-policy';
import { useWorkspace } from '../state';
import { Dialog } from './ApprovalDialog';

function Turn({ turn }: { turn: BtwTurn }) {
  return <div className="btw-turn">
    <p className="btw-question">{turn.question}</p>
    {turn.answer && <p className="btw-answer">{turn.answer}{turn.status === 'running' && <span className="btw-cursor">▍</span>}</p>}
    {turn.status === 'running' && !turn.answer && <p className="muted"><LoaderCircle className="spinner" size={13} /> Думает…</p>}
    {turn.error && <p className="error-text">{turn.error}</p>}
    {turn.status !== 'running' && <small className="btw-status">{turn.status === 'complete' ? 'Готово' : turn.status === 'cancelled' ? 'Отменено' : turn.status === 'error' ? 'Ошибка' : 'Прервано'}</small>}
  </div>;
}

export function BtwDialog({ chat, onClose }: { chat: ChatSnapshot; onClose(): void }) {
  const { rpc, connected, capture, toast } = useWorkspace();
  const id = chat.info.id;
  const record = chat.btw?.record;
  const turn = record && latestBtwTurn(record);
  const running = turn?.status === 'running';
  const ready = connected && chat.info.status === 'ready';
  const [records, setRecords] = useState<BtwRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [question, setQuestion] = useState('');
  const [replyTo, setReplyTo] = useState<BtwRecord>();
  const [inject, setInject] = useState(false);
  const [sending, setSending] = useState(false);
  const [delivering, setDelivering] = useState(false);
  const uncertainDelivery = useRef<{ recordId: string; createdAt: number }>(undefined);
  const scroller = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!ready) return;
    let current = true;
    void rpc.request<{ records: BtwRecord[] }>('get_btw_history', id).then(({ records: saved }) => {
      if (!current) return;
      setRecords((updates) => {
        const merged = new Map(saved.map((item) => [item.id, item]));
        for (const item of updates) {
          const previous = merged.get(item.id);
          if (!previous || latestBtwTurn(previous).updatedAt <= latestBtwTurn(item).updatedAt) merged.set(item.id, item);
        }
        return [...merged.values()];
      });
    }).catch((error: unknown) => { if (current) capture(error); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [rpc, ready, id, capture]);

  useEffect(() => {
    if (record && !running) setRecords((current) => [...current.filter((item) => item.id !== record.id), record]);
  }, [record, running]);

  useEffect(() => {
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [turn?.answer, records.length]);

  async function ask() {
    const text = question.trim();
    if (!text || !ready || sending || running) return;
    setSending(true);
    try {
      await rpc.request('btw', id, { question: text, recordId: replyTo?.id, inject: inject || undefined });
      setQuestion('');
      setReplyTo(undefined);
    } catch (cause) { capture(cause); }
    finally { setSending(false); }
  }

  async function deliver() {
    if (!record || !turn || !ready || delivering) return;
    const uncertain = uncertainDelivery.current;
    if (uncertain?.recordId === record.id && uncertain.createdAt === turn.createdAt &&
      !window.confirm('Предыдущее уточнение могло быть принято. Отправить его повторно?')) return;
    setDelivering(true);
    try {
      await rpc.request('gui_btw_inject', id, { recordId: record.id, turnCreatedAt: turn.createdAt });
      uncertainDelivery.current = undefined;
      toast('Уточнение отправлено в основной чат');
    } catch (cause) {
      if (cause instanceof Error && cause.cause === RPC_OUTCOME_UNKNOWN) {
        uncertainDelivery.current = { recordId: record.id, createdAt: turn.createdAt };
      }
      capture(cause);
    }
    finally { setDelivering(false); }
  }

  const topics = records.filter((item) => item.id !== record?.id);
  if (record) topics.push(record);
  topics.sort((a, b) => a.createdAt - b.createdAt);
  const inputDisabled = !ready || sending || running;

  return <Dialog title="Спросить мимоходом" icon={<MessageCircleQuestion size={19} />} onClose={onClose}>
    <div className="btw-dialog">
      <div className="btw-history" ref={scroller}>
        {topics.map((item) => <div key={item.id} className="btw-record">
          <Turn turn={item} />
          {item.followUps?.map((followUp, index) => <Turn key={index} turn={followUp} />)}
          {item.status === 'complete' && <button className="outline btw-followup" disabled={inputDisabled}
            onClick={() => { setReplyTo(item); editor.current?.focus(); }}>Уточнить</button>}
          {item === record && chat.btw?.inject && <button className="outline btw-followup" type="button" disabled={!ready || delivering}
            title={chat.btw.inject} onClick={() => void deliver()}>Отправить уточнение в основной чат</button>}
        </div>)}
        {!topics.length && <p className="muted">{loading ? 'Загрузка истории…' : 'Вопросов ещё не было. Спросите что-нибудь, не прерывая основную задачу.'}</p>}
      </div>
      <form className="btw-form" onSubmit={(event) => { event.preventDefault(); void ask(); }}>
        {replyTo && <div>Уточнение к вопросу: {replyTo.question} <button type="button" className="outline" onClick={() => setReplyTo(undefined)}>Новая тема</button></div>}
        <textarea ref={editor} rows={2} autoFocus aria-label="Вопрос мимоходом" value={question} disabled={inputDisabled}
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void ask(); } }}
          placeholder={running ? 'Ответ формируется…' : 'Вопрос мимоходом…'} />
        <label className="btw-inject"><input type="checkbox" checked={inject} disabled={inputDisabled} onChange={(event) => setInject(event.target.checked)} /> Предложить уточнение для основного чата</label>
        <div className="dialog-actions">
          {(running || sending) && <button type="button" className="outline" disabled={!ready} onClick={() => {
            void rpc.request('btw_cancel', id, running ? { recordId: record?.id } : {}).catch(capture);
          }}><Square size={14} /> Отменить</button>}
          <button type="button" className="outline" onClick={onClose}>Закрыть</button>
          <button className="primary" type="submit" disabled={inputDisabled || !question.trim()}><MessageCircleQuestion size={15} /> Спросить</button>
        </div>
      </form>
    </div>
  </Dialog>;
}
