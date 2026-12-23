import { Archive } from './Archive';
import { useEffect, useState } from 'react';
import type { SearchBatch } from '../../../server/workbench';
import type { ChatSnapshot } from '../../../server/types';
import { useWorkspace } from '../state';
import { lastText, plain } from './model';

export function Compare({ chat }: { chat?: ChatSnapshot }) {
  const { store, connected, capture, rpc, activate } = useWorkspace();
  const options = Object.values(store.tabs).filter(t => t.info.id !== store.active);
  const [id, setId] = useState('');
  const second = store.chats[id];
  const [dialogue,setDialogue] = useState(false);
  useEffect(() => {
    if (!id || !connected || !store.tabs[id] || second) return;
    void rpc.request('gui_get_snapshot', id).catch(capture);
  }, [id, connected, !!store.tabs[id], !!second, rpc, capture]);
  const [role,setRole] = useState<'user' | 'assistant'>('assistant');
  return <><h3>Два диалога</h3>
    <select value={id} aria-label="Второй чат" onChange={e => {
      setId(e.target.value);
    }} disabled={!connected}>
      <option value="">Выберите открытую вкладку</option>{options.map(t => <option key={t.info.id} value={t.info.id}>{t.title}</option>)}
    </select>
    <div className="wb-row">
      <button className="outline" aria-pressed={!dialogue && role==='assistant'} onClick={() => {setDialogue(false); setRole('assistant');}}>Ответы</button>
      <button className="outline" aria-pressed={!dialogue && role==='user'} onClick={() => {setDialogue(false); setRole('user');}}>Вопросы</button>
      <button className="outline" aria-pressed={dialogue} onClick={() => setDialogue(true)}>Диалоги</button>
    </div>
    <p>{dialogue ? 'До 40 последних сообщений в каждой ленте.' : 'Последние текстовые сообщения в загруженной части.'} Раздвиньте панель для сравнения в два столбца.</p>
    <div className="wb-compare">{[chat,second].map((c,i) => <article key={i} className="wb-card"><strong>{c ? store.tabs[c.info.id]?.title : '—'}</strong>
      <small>{c?.state?.model?.id ?? '—'}</small>
      {dialogue && c ? <div className="wb-thread" tabIndex={0}>{c.transcript.slice(-40).map(({key,message},index,rows)=>{
        const actual = c.partialMessage?.index === c.transcript.length - rows.length + index ? c.partialMessage.item.message : message;
        const text = plain(actual);
        return text && <div key={key}><small>{actual.role==='assistant' ? 'Ответ' : actual.role.startsWith('user') ? 'Вы' : actual.role}</small><pre>{text}</pre></div>;
      })}</div> : <pre>{lastText(c,role) || 'Нет сообщения'}</pre>}
      {i===1 && c && <button className="outline" onClick={() => activate(c.info.id)}>Перейти</button>}
    </article>)}</div>
  </>;
}
export function GlobalSearch({ jump }: { jump(id:string, query:string, index:number):void }) {
  const { store, rpc, connected, activate } = useWorkspace();
  const [text,setText] = useState('');
  const [query, setQuery] = useState('');
  const [results,setResults] = useState<{id:string; batch?: SearchBatch; session:string}[]>([]);
  const [count,setCount] = useState(0);
  const [run,setRun] = useState(0);
  useEffect(() => {
    if (!query || !connected) return;
    const tabs = Object.values(store.tabs).filter(t => t.info.status === 'ready' && !t.info.codexLogin);
    let alive = true;
    setResults([]); setCount(tabs.length);
    void (async () => {
      for (const { info } of tabs) {
        const batch = await rpc.request<SearchBatch>('gui_history_search', info.id, { query, expectedSessionId:info.sessionId }).catch(() => undefined);
        if (!alive) return;
        setResults(prev => [...prev,{id:info.id,batch,session:info.sessionId}]);
      }
    })();
    return () => { alive = false; };
  }, [query, run, rpc, connected]);
  return <><h3>Поиск в открытых чатах</h3><p>Включает текст и результаты инструментов. Поиск по заголовкам сохранённых сессий — в левой панели.</p>
    <form onSubmit={e=>{ e.preventDefault(); setQuery(text.trim()); setRun(n=>n+1); }}>
      <input type="search" autoFocus placeholder="Слово или фраза" aria-label="По всем открытым чатам" required maxLength={512} value={text} onChange={e=>setText(e.target.value)} />
      <button className="primary" disabled={!connected || !text.trim()}>Найти во всех чатах</button>
    </form>
    {query && <small role="status">Проверено {results.length} / {count} · совпадений {results.reduce((a,r)=>a+(r.batch?.hits.length ?? 0),0)}{results.some(r=>r.batch?.next) ? '+' : ''}</small>}
    {results.map(({ id,batch,session }) => {
      const tab = store.tabs[id];
      if (!tab || tab.info.sessionId !== session || batch && !batch.hits.length) return null;
      return <article key={id} className="wb-card"><button className="wb-link" onClick={()=>activate(id)}>{tab.title}</button>
        <small>{batch ? `Совпадений: ${batch.hits.length}${batch.next ? '+' : ''}. Показаны первые 10.` : 'Недоступно'}</small>
        {batch?.hits.slice(0,10).map((hit,index) => <button className="wb-result" key={hit.index} onClick={()=>jump(id,query,index)}><small>#{hit.index+1}</small> {hit.snippet}</button>)}
      </article>;
    })}
    <Archive />
  </>;
}
export type Jump = { id:string; query:string; index:number };
