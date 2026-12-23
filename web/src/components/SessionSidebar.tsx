import { historyKey as markKey, type Marks } from '../workbench/model';
import { useSaved } from '../workbench/storage';
import { Dialog } from './ApprovalDialog';
import { Tags, Pin, ArrowUpRight, ChevronDown, Folder, History, MessageSquare, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { isCodexProfile, type ChatInfo, type SessionSummary } from '../../../server/types';
import { folderName, useWorkspace } from '../state';

function historyKey(sessionId: string, profile?: string) {
  return (profile ?? '') + ':' + sessionId;
}

interface SessionSidebarProps {
  onNew(): void;
  onSelected(): void;
  visible: boolean;
  activeAgents: number;
  totalAgents: number;
  onOpenActivity(): void;
}

export function SessionSidebar({ onNew, onSelected, visible, activeAgents, totalAgents, onOpenActivity }: SessionSidebarProps) {
  const { store, connected, sessions, rpc, activate, reloadSessions, capture } = useWorkspace();
  const [query, setQuery] = useState('');
  const [marks,saveMarks,volatile] = useSaved<Marks>('labels',{});
  const [editing,setEditing] = useState<SessionSummary>();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [opening, setOpening] = useState<string>();
  const { openSessions, workingSessions } = useMemo(() => {
    const openSessions = new Set<string>();
    const workingSessions = new Set<string>();
    for (const { info, inWorkspaceHistory, streaming, compacting, waiting, hasActiveAgents } of Object.values(store.tabs)) {
      if (!inWorkspaceHistory && !isCodexProfile(info.profile)) continue;
      const key = historyKey(info.sessionId, inWorkspaceHistory ? undefined : info.profile);
      openSessions.add(key);
      if (info.status !== 'failed' && (info.status === 'starting' || compacting || (!waiting && streaming) || hasActiveAgents)) {
        workingSessions.add(key);
      }
    }
    return { openSessions, workingSessions };
  }, [store.tabs]);
  const active = store.active ? store.tabs[store.active] : undefined;
  const groups = useMemo(() => {
    const grouped = new Map<string, SessionSummary[]>();
    const search = query.trim().toLocaleLowerCase();
    for (const session of sessions) {
      const mark = marks[markKey(session)];
      if (search && ![session.title, session.cwd, session.model, session.profile, mark?.tags, mark?.folder].some((value) => value?.toLocaleLowerCase().includes(search))) continue;
      const group = mark?.folder ? 'label:' + mark.folder : session.cwd;
      const list = grouped.get(group) ?? [];
      list.push(session);
      grouped.set(group, list);
    }
    const pinned = (s:SessionSummary) => Number(!!marks[markKey(s)]?.pinned);
    for (const list of grouped.values()) list.sort((a,b)=>pinned(b)-pinned(a));
    return [...grouped].sort((a,b)=>pinned(b[1][0])-pinned(a[1][0]));
  }, [sessions, query, marks]);

  async function open({ id: sessionId, profile }: SessionSummary, restore = false) {
    setOpening(sessionId);
    try {
      const chat = await rpc.request<ChatInfo>('gui_open', undefined, { sessionId, profile, restore });
      activate(chat.id);
      onSelected();
    } catch (error) { capture(error); }
    finally { setOpening(undefined); }
  }

  async function remove(session: SessionSummary) {
    if (!window.confirm(`Удалить «${session.title}» и её артефакты?`)) return;
    setOpening(session.id);
    try { await rpc.request('gui_delete_session', undefined, { sessionId: session.id, profile: session.profile }, 20_000); }
    catch (error) { capture(error); }
    finally { setOpening(undefined); }
  }

  return <aside id="workspace-sessions" className={'sidebar' + (visible ? ' sidebar-visible' : '')} aria-label="Сессии и активность">
    <button className="agent-tile" type="button" onClick={onOpenActivity}>
      <span className="agent-tile-label">Агенты в работе <ArrowUpRight size={16} aria-hidden="true" /></span>
      <span className="agent-tile-values"><strong>{String(activeAgents).padStart(2, '0')}</strong><span>Всего {totalAgents}</span></span>
    </button>
    <section className="session-tile" aria-labelledby="session-title">
      <div className="sidebar-heading"><h2 id="session-title">Сессии</h2><button className="icon quiet" onClick={reloadSessions} disabled={!connected} title="Обновить историю" aria-label="Обновить историю"><RefreshCw size={14} /></button></div>
      <button className="outline new-chat" onClick={onNew} disabled={!connected}><Plus size={17} /> Новый чат <kbd>Alt N</kbd></button>
      <label className="session-search"><Search size={15} /><input placeholder="Найти сессию…" aria-label="Найти сессию" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      {volatile && <small role="alert">Метки видны только до перезагрузки</small>}
      {editing && <Dialog title="Организация чата" onClose={()=>setEditing(undefined)}>
        <form className="new-form" onSubmit={e=>{
          e.preventDefault(); const data = new FormData(e.currentTarget);
          const folder = String(data.get('folder') || '').trim(), tags = String(data.get('tags') || '').trim(), pinned = data.has('pin');
          const next = {...marks}; const key=markKey(editing);
          if (!folder && !tags && !pinned) delete next[key]; else next[key]={folder,tags,pinned};
          saveMarks(next); setEditing(undefined);
        }}>
          <strong>{editing.title}</strong>
          <label><input type="checkbox" name="pin" defaultChecked={marks[markKey(editing)]?.pinned}/> Закрепить наверху</label>
          <label>Папка в списке<input autoFocus maxLength={70} name="folder" list="label-folders" defaultValue={marks[markKey(editing)]?.folder} placeholder="Оставьте пустым для группировки по проекту" /></label>
          <datalist id="label-folders">{[...new Set(Object.values(marks).map(m=>m.folder).filter(Boolean))].map(f=><option key={f}>{f}</option>)}</datalist>
          <label>Теги<input name="tags" maxLength={160} defaultValue={marks[markKey(editing)]?.tags} placeholder="релиз, дизайн" /></label>
          <p>Только для этого браузера. Файлы сессии останутся в папке проекта.</p>
          <button className="primary">Сохранить</button>
        </form>
      </Dialog>}
      <nav className="projects" aria-label="Проекты">
        {groups.length === 0 && <p className="sidebar-empty">{query ? 'Сессии не найдены' : 'Здесь появятся сохранённые сессии'}</p>}
        {groups.map(([cwd, items], index) => {
          const folded = collapsed[cwd] ?? (index > 2 && !query);
          return <section className="project" key={cwd}>
            <button className="project-name" title={cwd} aria-expanded={!folded} onClick={() => setCollapsed({ ...collapsed, [cwd]: !folded })}>
              <ChevronDown size={13} className={folded ? 'folded' : ''} /><Folder size={15} /><span>{cwd.startsWith('label:') ? cwd.slice(6) : folderName(cwd)}</span><small>{items.length}</small>
            </button>
            {!folded && items.map((session) => {
              const key = historyKey(session.id, session.profile);
              const mark = marks[markKey(session)];
              const selected = active && active.info.sessionId === session.id &&
                (session.profile ? active.info.profile === session.profile : active.inWorkspaceHistory);
              const working = connected && workingSessions.has(key);
              return <div key={key} className="session-history-row"><button className={'session' + (selected ? ' selected' : '')} disabled={!connected || !!opening} aria-current={selected ? 'page' : undefined}
                aria-label={working ? session.title + ' — в работе' : undefined}
                title={[session.title, session.cwd, mark?.tags, session.profile, working && 'В работе', session.model, new Date(session.updated).toLocaleString('ru-RU')].filter(Boolean).join('\n')}
                onClick={() => void open(session)}>
                {mark?.pinned && <Pin size={11} aria-label="Закреплено" />}
                {working ? <span className="session-activity" aria-hidden="true"><i /><i /><i /></span> : <MessageSquare size={14} aria-hidden="true" />}
                <span className="session-title">{session.profile && <small>{session.profile} · </small>}{session.title}{mark?.tags && <small className="tag"> · {mark.tags}</small>}</span>
              </button><button type="button" className="icon quiet" title="Папка, теги и закрепление" aria-label={'Метки: ' + session.title} onClick={()=>setEditing(session)}><Tags size={13} /></button>
              <button type="button" className="icon quiet" title="Восстановить прерванную работу"
                aria-label={'Восстановить работу: ' + session.title}
                disabled={!connected || !!opening || openSessions.has(key)}
                onClick={() => {
                  if (window.confirm(`Восстановить прерванную работу в «${session.title}»? OMP продолжит незавершённые ходы и задания подагентов.`)) {
                    void open(session, true);
                  }
                }}><History size={13} /></button><button type="button" className="icon quiet" aria-label={'Удалить ' + session.title}
                disabled={!connected || !!opening || openSessions.has(key)}
                onClick={() => void remove(session)}><Trash2 size={13} /></button></div>;
            })}
          </section>;
        })}
      </nav>
    </section>
  </aside>;
}
