import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import type { ChatSnapshot, ChatTab, Envelope, GuiHelloFrame, GuiSnapshotFrame, GuiTabFrame, HistoryPage, SessionStats, SessionSummary } from '../../server/types';
import { applyFrame } from '../../server/transcript';
import { RpcClient, type ConnectionState } from './api';
import { useRelayAccessCheck } from './components/AuthGate';

type Store = {
  tabs: Record<string, ChatTab>;
  chats: Record<string, ChatSnapshot>;
  cwd: string;
  active?: string;
  initialSnapshot?: string;
  restartable: boolean;
  unread: ReadonlySet<string>;
  completion?: { title: string };
};

function clearUnread(unread: ReadonlySet<string>, id: string | undefined) {
  if (!id || !unread.has(id)) return unread;
  const next = new Set(unread);
  next.delete(id);
  return next;
}

export function workspaceReducer(state: Store, frame: Envelope): Store {
  const id = frame.chatId;
  if (frame.type === 'activate') {
    if (!id || !state.tabs[id] || state.active === id) return state;
    return { ...state, active: id, unread: clearUnread(state.unread, id) };
  }
  if (frame.type === 'gui_hello') {
    const { tabs: listed, cwd, activeChatId, restartable } = frame as GuiHelloFrame;
    const tabs = Object.fromEntries(listed.map(tab => [tab.info.id, tab]));
    const active = state.active && tabs[state.active] ? state.active : activeChatId;
    // A replacement connection missed frames; only snapshots received from it are current.
    return {
      ...state, tabs, chats: {}, active, cwd, restartable, initialSnapshot: activeChatId,
      unread: new Set([...state.unread].filter(chatId => chatId !== active && tabs[chatId])),
    };
  }
  if (!id) return state;
  if (frame.type === 'gui_tab') {
    const { tab } = frame as GuiTabFrame;
    return { ...state, active: state.active ?? id, tabs: { ...state.tabs, [id]: tab } };
  }
  const tab = state.tabs[id];
  if (!tab) return state;
  if (frame.type === 'gui_snapshot') {
    let { snapshot } = frame as GuiSnapshotFrame;
    const previous = state.chats[id];
    const offset = previous?.historyOffset ?? 0;
    const count = (snapshot.historyOffset ?? 0) - offset;
    // A status-only snapshot carries the tail too. Keep pages already loaded from this same journal.
    if (snapshot.historyId && previous?.historyId === snapshot.historyId && count > 0 && count <= previous.transcript.length) {
      const partial = snapshot.partialMessage;
      snapshot = {
        ...snapshot, historyOffset: offset, transcript: previous.transcript.slice(0, count).concat(snapshot.transcript),
        tools: { ...previous.tools, ...snapshot.tools },
        partialMessage: partial && { index: partial.index + count, item: partial.item },
      };
    }
    return {
      ...state, chats: { ...state.chats, [id]: snapshot },
      initialSnapshot: state.initialSnapshot === id ? undefined : state.initialSnapshot,
    };
  }
  if (frame.type === 'gui_released') {
    const { [id]: _chat, ...chats } = state.chats;
    return { ...state, chats };
  }
  if (frame.type === 'gui_closed') {
    const { [id]: _tab, ...tabs } = state.tabs;
    const { [id]: _chat, ...chats } = state.chats;
    const active = state.active === id ? Object.keys(tabs).at(-1) : state.active;
    return {
      ...state, tabs, chats, active, initialSnapshot: state.initialSnapshot === id ? undefined : state.initialSnapshot,
      unread: clearUnread(clearUnread(state.unread, id), active),
    };
  }
  const chat = state.chats[id];
  if (chat && frame.type === 'prepend_history') {
    const page = frame.page as HistoryPage;
    const count = page.transcript.length;
    if (chat.historyId !== page.historyId || !count || page.historyOffset + count !== chat.historyOffset) return state;
    const partial = chat.partialMessage;
    const updated: ChatSnapshot = {
      ...chat, historyOffset: page.historyOffset, transcript: page.transcript.concat(chat.transcript),
      tools: { ...page.tools, ...chat.tools },
      partialMessage: partial && { index: partial.index + count, item: partial.item },
    };
    return { ...state, chats: { ...state.chats, [id]: updated } };
  }
  if (chat) {
    const updated = applyFrame(chat, frame);
    if (updated !== chat) state = { ...state, chats: { ...state.chats, [id]: updated } };
  }
  if (frame.type !== 'session_settled' || state.active === id) return state;
  return {
    ...state, unread: state.unread.has(id) ? state.unread : new Set(state.unread).add(id),
    completion: { title: tab.title },
  };
}

interface LogItem { seq:number; at:number; text:string; id?:string }
const eventNames: Record<string,string> = {
  gui_hello:'Соединение установлено', gui_closed:'Чат закрыт', gui_released:'Переписка выгружена из памяти браузера',
  agent_start:'Начало работы', session_settled:'Ответ завершён', manual_compaction_end:'Сжатие завершено',
  auto_compaction_end:'Автоматическое сжатие', gui_queue_recovered:'Очередь восстановлена', gui_restore_draft:'Черновик восстановлен',
  tool_execution_end:'Инструмент завершил работу', gui_agent_pause:'Изменено состояние паузы',
};
interface Workspace {
  events: LogItem[];
  clearEvents():void;
  store: Store;
  connected: boolean;
  connection: ConnectionState;
  unread: ReadonlySet<string>;
  sessions: SessionSummary[];
  rpc: Pick<RpcClient, 'request'>;
  loadEarlier(chat: ChatSnapshot): Promise<void>;
  activate(id: string): void;
  reloadSessions(): void;
  toast(message: string): void;
  capture(error: unknown): void;
}

const SESSIONS_REFRESH_MS = 300;
const STATS_INTERVAL_MS = 2500;

function notifyCompletion(title: string) {
  if (!document.hidden || typeof Notification === 'undefined') return;
  try {
    if (Notification.permission === 'granted') {
      new Notification('Relay · ответ готов', { body: title, tag: 'relay-completion' });
    } else if (Notification.permission === 'default') {
      void Notification.requestPermission();
    }
  } catch {
    // Notifications are optional; a blocked API must never break the chat.
  }
}

const Context = createContext<Workspace | null>(null);
export const useWorkspace = () => useContext(Context)!;

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [store, dispatch] = useReducer(workspaceReducer, undefined, (): Store => {
    let active: string | undefined;
    try { active = localStorage.getItem('omp.active') ?? undefined; }
    catch { /* Storage is optional in private windows. */ }
    return { tabs: {}, chats: {}, cwd: '', restartable: false, unread: new Set(), active };
  });
  const [connection, setConnection] = useState<ConnectionState>({ connected: false, attempt: 0 });
  const { connected, attempt } = connection;
  const checkAccess = useRelayAccessCheck();
  useEffect(() => { if (!connected && attempt > 0) checkAccess?.(); }, [connected, attempt, checkAccess]);
  const { unread, completion } = store;
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [notice, setNotice] = useState('');
  const timer = useRef(0);
  const refresh = useRef<() => void>(() => {});
  const preferredChat = useRef(store.active);
  preferredChat.current = store.active;
  const contextRevision = useRef(new Map<string, number>());
  const toast = useCallback((message: string) => {
    window.clearTimeout(timer.current);
    setNotice(message);
    if (message) timer.current = window.setTimeout(() => setNotice(''), 7000);
  }, []);
  const capture = useCallback((error: unknown) => toast(error instanceof Error ? error.message : String(error)), [toast]);

  const [events,setEvents] = useState<LogItem[]>([]);
  const serial = useRef(0);
  const rpc = useMemo(() => new RpcClient((frame) => {
    const text = frame.type === 'gui_tab' && (frame as GuiTabFrame).tab.info.status === 'failed' ? 'Сбой процесса чата' :
      frame.type === 'gui_tab' && (frame as GuiTabFrame).tab.waiting ? 'Ожидает подтверждения' :
      frame.type === 'tool_execution_end' && frame.isError ? 'Ошибка инструмента' : Object.hasOwn(eventNames,frame.type) ? eventNames[frame.type] : undefined;
    if (text) {
      const item = { text, at:Date.now(), seq:++serial.current, id:frame.chatId };
      setEvents(previous => [item,...previous.slice(0,99)]);
    }
    if (frame.type === 'gui_hello') contextRevision.current.clear();
    if (frame.chatId) {
      if (frame.type === 'gui_closed') contextRevision.current.delete(frame.chatId);
      if (frame.type === 'gui_snapshot' || frame.type === 'gui_state' || frame.type === 'gui_stats') {
        contextRevision.current.set(frame.chatId, (contextRevision.current.get(frame.chatId) ?? 0) + 1);
      }
    }
    dispatch(frame);
    if (frame.type === 'gui_sessions_changed' || frame.type === 'session_settled' || frame.type === 'gui_closed' || frame.type === 'session_info_update') refresh.current();
    if (frame.type === 'extension_ui_request' && frame.method === 'notify') toast(String(frame.message));
    if (frame.type === 'notice' && typeof frame.message === 'string' && frame.message) toast(frame.message);
  }, setConnection, () => preferredChat.current), [toast]);

  const requestSequence = useRef(0);
  const loadSessions = useCallback(() => {
    const sequence = ++requestSequence.current;
    void rpc.request<SessionSummary[]>('gui_list_sessions', undefined, { includeCodex: true }).then((list) => {
      if (requestSequence.current === sequence) setSessions(list);
    }).catch(capture);
  }, [rpc, capture]);
  const refreshTimer = useRef(0);
  const reloadSessions = useCallback(() => {
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(loadSessions, SESSIONS_REFRESH_MS);
  }, [loadSessions]);
  refresh.current = reloadSessions;
  useEffect(() => { if (connected) loadSessions(); }, [connected, loadSessions]);
  useEffect(() => () => window.clearTimeout(refreshTimer.current), []);

  useEffect(() => {
    rpc.connect();
    return () => rpc.close();
  }, [rpc]);

  useEffect(() => {
    if (!completion) return;
    toast('Ответ готов: «' + completion.title + '»');
    notifyCompletion(completion.title);
  }, [completion, toast]);

  useEffect(() => {
    document.title = unread.size ? '(' + unread.size + ') Relay' : 'Relay';
  }, [unread]);

  const activeId = store.active;
  const active = activeId ? store.chats[activeId] : undefined;
  const needsSnapshot = !!activeId && !active && activeId !== store.initialSnapshot;
  useEffect(() => {
    if (!connected || !needsSnapshot) return;
    let selected = true;
    void rpc.request('gui_get_snapshot', activeId).catch(error => { if (selected) capture(error); });
    return () => { selected = false; };
  }, [activeId, capture, connected, needsSnapshot, rpc]);

  // The server acknowledges release with a frame on this socket. Even if the user
  // selected the tab in the meantime, needsSnapshot rehydrates it in stream order.
  const latest = useRef(store);
  latest.current = store;
  const lastVisit = useRef(new Map<string, number>());
  useEffect(() => {
    if (!activeId) return;
    return () => { lastVisit.current.set(activeId, Date.now()); };
  }, [activeId]);
  useEffect(() => {
    if (!connected) return;
    const timer = window.setInterval(() => {
      const { chats, tabs, active } = latest.current;
      const now = Date.now();
      for (const id of lastVisit.current.keys()) if (!tabs[id]) lastVisit.current.delete(id);
      for (const [id, chat] of Object.entries(chats)) {
        if (active === id || chat.info.status !== 'ready' || chat.info.codexLogin || tabs[id]?.waiting ||
            tabs[id]?.streaming || tabs[id]?.hasActiveAgents || tabs[id]?.automationActive) continue;
        if (!lastVisit.current.has(id)) lastVisit.current.set(id, now);
        if (now - lastVisit.current.get(id)! < 300_000) continue;
        lastVisit.current.set(id, now);
        void rpc.request('gui_release_snapshot', id, { expectedSessionId: chat.info.sessionId }).catch(() => {});
      }
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [connected, rpc]);

  const ready = active?.info.status === 'ready';
  const sessionId = active?.info.sessionId;
  const busy = Boolean(active?.state?.isStreaming || active?.state?.isCompacting);
  const sessionRpc = useMemo(() => rpc.forSession(activeId, sessionId), [rpc, activeId, sessionId]);
  const loadEarlier = useCallback(async (chat: ChatSnapshot) => {
    const { info, historyId, historyOffset } = chat;
    const page = await rpc.request<HistoryPage>('gui_history_page', info.id, {
      historyId, before: historyOffset, expectedSessionId: info.sessionId,
    });
    dispatch({ type: 'prepend_history', chatId: info.id, page });
  }, [rpc]);
  useEffect(() => {
    if (!connected || !activeId || !ready) return;
    const chatId = activeId;
    let stopped = false;
    let inFlight = false;
    let next: number | undefined;
    async function readStats() {
      if (stopped || inFlight || document.hidden) return;
      inFlight = true;
      const revision = contextRevision.current.get(chatId);
      try {
        const stats = await rpc.request<SessionStats>('get_session_stats', chatId, { expectedSessionId: sessionId }, 5000);
        if (!stopped && contextRevision.current.get(chatId) === revision) {
          dispatch({ type: 'gui_stats', chatId, stats });
        }
      } catch {
        // Keep the last context sample on a transient RPC failure.
      } finally {
        inFlight = false;
        if (!stopped && busy && !document.hidden) next = window.setTimeout(readStats, STATS_INTERVAL_MS);
      }
    }
    function onVisibility() {
      window.clearTimeout(next);
      void readStats();
    }
    document.addEventListener('visibilitychange', onVisibility);
    void readStats();
    return () => {
      stopped = true;
      window.clearTimeout(next);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [activeId, sessionId, busy, connected, ready, rpc]);

  useEffect(() => {
    try {
      if (store.active) localStorage.setItem('omp.active', store.active);
      else localStorage.removeItem('omp.active');
    } catch { /* The active tab is still available in memory. */ }
  }, [store.active]);

  return <Context.Provider value={{ store, connected, connection, unread, events, clearEvents:()=>setEvents([]), rpc: sessionRpc, loadEarlier, sessions, toast, capture, reloadSessions,
    activate: (chatId) => dispatch({ type: 'activate', chatId }) }}>
    {children}
    {notice && <div className="toast" role="status"><span>{notice}</span><button onClick={() => toast('')} aria-label="Закрыть уведомление">×</button></div>}
  </Context.Provider>;
}

export function folderName(path: string) {
  return path.split(/[/\\]/).filter(Boolean).at(-1) || path;
}
