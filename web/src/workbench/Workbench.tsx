import { useState } from 'react';
import { Command, LayoutDashboard, X } from 'lucide-react';
import type { ChatSnapshot } from '../../../server/types';
import { useWorkspace } from '../state';
import { Dialog } from '../components/ApprovalDialog';
import { sections, scope, type Section } from './model';
import { Compare, GlobalSearch, type Jump } from './Search';
import { PlanBoard } from './Plan';
import { CouncilPanel, type useCouncil } from './Council';
import { Overview } from './Overview';
import { Notebook } from './Notebook';
import './workbench.css';

export interface Editor { draft(): string; insert(text:string):boolean }
export function Workbench({ tab, chat, open, close, git, goal, bridge, insert, draft, jump, pin, clearPin }: {
  tab: Section; chat?: ChatSnapshot; open(s: Section):void; close():void; git():void; goal():void;
  bridge: ReturnType<typeof useCouncil>; insert(text:string):void; draft():string; jump(target:Jump):void;
  pin?:string; clearPin():void;
}) {
  const { store, activate, events, clearEvents } = useWorkspace();
  const name = scope(chat?.info);
  return <>
    <button className="agent-backdrop" aria-label="Скрыть рабочую панель" tabIndex={-1} onClick={close} />
    <aside id="workspace-agents" className="agent-panel wb" aria-label="Рабочая панель" onKeyDown={e=>{ if(e.key==='Escape') close(); }}>
      <div className="agent-panel-head"><h2><LayoutDashboard size={17} /> Рабочая панель</h2>
        <button className="icon quiet" aria-label="Закрыть рабочую панель" onClick={close}><X size={16} /></button></div>
      <nav aria-label="Разделы рабочей панели">{(Object.keys(sections) as Section[]).map(s =>
        <button key={s} aria-pressed={tab===s} onClick={() => open(s)}>{sections[s]}</button>)}</nav>
      <div className="wb-content" key={tab+name}>
        {tab==='overview' && <Overview chat={chat} open={open} git={git} goal={goal} />}
        {tab==='compare' && <Compare chat={chat} />}
        {tab==='search' && <GlobalSearch jump={(id,query,index)=>jump({id,query,index})} />}
        {tab==='council' && <CouncilPanel chat={chat} bridge={bridge} insert={insert} draft={draft} />}
        {tab==='context' && chat && <Notebook chat={chat} name={name} insert={insert} pin={pin} clearPin={clearPin} />}
        {tab==='plan' && chat && <PlanBoard chat={chat} name={name} />}
        {!chat && (tab==='plan' || tab==='context') && <p>Откройте чат, чтобы работать с этим разделом.</p>}
        {tab==='log' && <><h3>Последние события</h3><p>До 100 записей в памяти окна. Без текста запросов и ответов.</p>
          {events.map(e => <button className="wb-result" key={e.seq} disabled={!e.id || !store.tabs[e.id]} onClick={()=>e.id && activate(e.id)}>
            <small>{new Date(e.at).toLocaleTimeString('ru-RU')} · {e.id && store.tabs[e.id]?.title}</small><div>{e.text}</div></button>)}
          <button className="outline" disabled={!events.length} onClick={clearEvents}>Очистить журнал</button></>}
      </div>
    </aside>
  </>;
}
export function Palette({ commands, close }: { commands: [string,()=>void][]; close():void }) {
  const [text,setText] = useState('');
  const [position,setPosition] = useState(0);
  const matches = commands.filter(([name])=>name.toLowerCase().includes(text.toLowerCase().trim()));
  const index = Math.min(position,matches.length-1);
  function select(action:()=>void) { close(); action(); }
  return <Dialog title="Команды и вкладки" icon={<Command size={17}/>} onClose={close}>
    <div className="palette"><input className="control" autoFocus placeholder="Команда, панель или чат…" aria-label="Поиск команды" value={text}
      onChange={e=>{setText(e.target.value); setPosition(0);}} onKeyDown={e=>{
        if (!matches.length) return;
        if (e.key==='Enter') {e.preventDefault(); select(matches[index][1]);}
        if (e.key==='ArrowDown' || e.key==='ArrowUp') {
          e.preventDefault(); const next = (index + (e.key==='ArrowDown'?1:-1) + matches.length) % matches.length; setPosition(next);
          document.getElementById('cmd-'+next)?.scrollIntoView({block:'nearest'});
        }
      }} />
      <div>{matches.map(([title,action],i)=><button id={'cmd-'+i} className="wb-result" key={i} aria-current={i===index} onClick={()=>select(action)}>{title}</button>)}
        {!matches.length && <p>Совпадений нет.</p>}</div>
    </div>
  </Dialog>;
}
