import { useEffect, useRef, useState } from 'react';
import type { ResourceSample } from '../../../server/process-sample';
import type { RuntimeMetrics } from '../../../server/workbench';
import { type ChatSnapshot, isActiveAgent } from '../../../server/types';
import { useWorkspace } from '../state';
import { compareModels, number, type Section } from './model';

const status = { running:'Работает', completed:'Завершён', pending:'Ожидает', aborted:'Остановлен', failed:'Ошибка', archived:'Архив' };
export function Overview({ chat, open, git, goal }: { chat?: ChatSnapshot; open(s: Section): void; git(): void; goal(): void }) {
  const { store, connected, rpc, capture, activate } = useWorkspace();
  const [resources,setResources] = useState<ResourceSample>();
  const [busy,setBusy] = useState(false);
  async function measure() {
    setBusy(true);
    try { setResources(await rpc.request<ResourceSample>('gui_process_sample')); }
    catch (e) { capture(e); } finally { setBusy(false); }
  }
  const [sample, setSample] = useState<RuntimeMetrics>();
  const previous = useRef<RuntimeMetrics>(undefined);
  const [cpu, setCpu] = useState<number>();
  const [error,setError] = useState('');
  const [poll,setPoll] = useState(0);
  useEffect(() => {
    if (!connected) return;
    let alive = true;
    let timer: number;
    async function read() {
      try {
        if (document.hidden) return;
        const next = await rpc.request<RuntimeMetrics>('gui_runtime', undefined, {}, 7000);
        if (!alive) return;
        const last = previous.current;
        setCpu(last && next.stamp > last.stamp ? Math.max(0,(next.cpuMs-last.cpuMs)/(next.stamp-last.stamp)*100) : undefined);
        previous.current = next; setSample(next); setError('');
      } catch (e) { if (alive) setError(String(e)); }
      finally { if (alive) timer = window.setTimeout(read, 3500); }
    }
    void read();
    return () => { alive = false; clearTimeout(timer); };
  }, [rpc, connected, poll]);
  const agents = Object.values(chat?.subagents ?? {});
  const active = agents.filter(isActiveAgent).length;
  const todos = chat?.state?.todoPhases?.flatMap(phase => phase.tasks) ?? [];
  return <>
    <h3>Рабочее пространство</h3>
    <div className="wb-numbers">
      <button onClick={() => open('search')}><b>{Object.keys(store.tabs).length}</b> Чаты</button>
      <button onClick={() => open('plan')}><b>{todos.filter(t=>t.status==='completed').length}/{todos.length}</b> Задачи OMP</button>
      <button onClick={() => open('log')}><b>{active}/{agents.length}</b> Агенты</button>
    </div>
    {chat && <div className="wb-row"><button className="outline" onClick={git}>Изменения Git</button><button className="outline" onClick={goal}>Цель и бюджет</button></div>}
    <h3>Сервер Relay</h3>
    {!connected && <small>Нет связи. Показаны последние данные.</small>}
    {error && <small role="alert">{error}</small>}
    {sample && <><div className="wb-card"><strong>{number(sample.rss / 1048576)} МБ RSS · CPU {number(cpu)}%</strong>
      <small>Только Bun, без OMP · CPU в долях ядра. Чатов: {sample.chats.length} / {sample.limit || '∞'}. Процессов чатов: {sample.chats.filter(c => c.running).length}.</small></div>
      <button className="outline" disabled={!connected || busy || !sample.chats.some(c=>c.running)} onClick={()=>void measure()}>{busy ? 'Измеряю…' : 'Замерить память и время CPU чатов · Windows'}</button>
      {resources && <small>{new Date(resources.at).toLocaleTimeString('ru-RU')} · только процессы чатов OMP; время CPU с начала процесса. {Object.keys(resources.chats).length ? '' : 'Нет доступных замеров.'}</small>}
      {sample.chats.map(row => {
        const measured = resources?.chats[row.id];
        const tab = store.tabs[row.id];
        if (!tab || tab.info.sessionId !== row.sessionId) return null;
        const loaded = !!store.chats[row.id];
        return <article className="wb-card" key={row.id}>
          <button className="wb-link" onClick={() => activate(row.id)}>{tab.title}</button>
          <small>{row.model ?? '—'} · {row.messages} сообщ. · очередь {row.queue} · {loaded ? 'в памяти' : 'свёрнут'}</small>
          <small>{tab.info.status === 'failed' ? 'Ошибка' : tab.waiting ? 'Нужен ответ' : tab.streaming || row.active ? 'В работе' : row.running ? 'Готов' : 'Нет процесса'} · {number(row.tokens?.total ?? (row.tokens && row.tokens.input + row.tokens.output))} ток. · {number(row.speed)} ток./с</small>
          {measured && row.running && <small>OMP: {number(measured.rss/1048576)} МиБ · CPU {number(measured.cpuMs/1000)} с</small>}
          {row.quietWarning && <small className="warn">Более 5 минут без событий. Проверьте состояние чата; процесс не остановлен.</small>}
          {row.id !== store.active && loaded && row.unloadable && <button className="outline" disabled={!connected} onClick={() => {
            void rpc.request('gui_release_snapshot', row.id, { expectedSessionId: row.sessionId }).then(() => setPoll(n=>n+1),capture);
          }}>Выгрузить из браузера</button>}
        </article>;
      })}</>}
    <p>После пяти минут простоя неактивная переписка выгружается только из браузера. OMP, очереди и терминалы не останавливаются.</p>
    {!!agents.length && <><h3>Подагенты · текущий чат</h3>
      {agents.map(a => <div key={a.id} className="wb-card"><strong>{a.name} · {status[a.status]}</strong>
        <small>{a.task ?? a.description ?? a.stage}</small><small>{number(a.tokens)} ток. · {number(a.requests)} запросов · {number(a.toolCount)} инструментов</small></div>)}
      <h3>Сравнение моделей</h3>
      {compareModels(agents).map(([model, m]) => <div className="wb-card" key={model}><strong>{model}</strong><small>Завершено {m.completed}/{m.runs} · среднее: {number(m.tokens/m.measured)} ток. · {number(m.ms/m.timed/1000)} с</small></div>)}
      <p>Только переданные OMP замеры. Завершение не означает правильность ответа.</p></>}
  </>;
}
