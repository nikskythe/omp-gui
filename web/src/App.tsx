import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Palette, Workbench, type Editor } from './workbench/Workbench';
import { useCouncil } from './workbench/Council';
import { useSaved } from './workbench/storage';
import { plain, scope, sections, type Section } from './workbench/model';
import type { Jump } from './workbench/Search';
import { Search, LayoutDashboard, Archive, CircleAlert, Copy, Download, Ellipsis, Eraser, FilePlus2, Folder, FolderOpen, Keyboard, KeyRound, LoaderCircle, MessageCircleQuestion, MessageSquare, Network, PanelLeft, Pause, Pencil, Phone, Play, Plus, RefreshCw, Settings, Sparkles, Target, Terminal, UsersRound, Waves, X } from 'lucide-react';
import { activeProfileOf, isActiveAgent, type ChatInfo, type AgentMessage, type ChatSnapshot } from '../../server/types';
import { canSwitchProfile } from '../../server/chat-policy';
import { folderName, useWorkspace, WorkspaceProvider } from './state';
import { SessionSidebar } from './components/SessionSidebar';
import { useProjectTeam } from './components/ProjectTeam';
import { ModelPicker } from './components/ModelPicker';
import { ApprovalDialog, ApprovalModePicker, Dialog } from './components/ApprovalDialog';
import { ChatView } from './components/ChatView';
import { getContextUsage } from './components/ContextMeter';
import { AgentPanel, type AgentPanelView } from './components/AgentPanel';
import { SessionTreeDialog } from './components/SessionTree';
import { GoalDialog } from './components/GoalDialog';
import { BtwDialog } from './components/BtwDialog';
import { TanDialog } from './components/TanDialog';
import { CleanseDialog } from './components/CleanseDialog';
import { DirectoryBrowser } from './components/DirectoryBrowser';
import { AccountsDialog } from './components/AccountsDialog';
import { UsageChip } from './components/UsageIndicator';
import { CodexLimits } from './components/CodexLimits';
import { ProfilePicker } from './components/ProfilePicker';
import { LiveDialog } from './components/LiveDialog';
import { SettingsDialog } from './components/SettingsDialog';
import { ThemeSwitch } from './components/ThemeSwitch';
import { attachPanelResizers, panelDividerProps } from './panel-layout';
import { WorkspaceTools, type WorkspaceTool } from './components/WorkspaceTools';
import { shortcuts } from './shortcuts';
import { AutomationDialog } from './components/AutomationDialog';
import { NativeTerminal } from './components/NativeTerminal';

const narrowWorkspace = '(max-width: 1050px)';
const liveLabels: Record<string, string> = { connecting: 'Подключение…', listening: 'Слушаю', working: 'Думает', speaking: 'Говорит', muted: 'Микрофон выключен', error: 'Ошибка' };
type ChatDialog = 'tree' | 'goal' | 'btw' | 'tan' | 'cleanse' | 'accounts' | 'live' | 'settings' | 'automation' | WorkspaceTool;

async function relayGeneration(signal: AbortSignal) {
  const response = await fetch('/healthz', { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
  if (!response.ok) throw new Error('Не удалось проверить состояние сервера Relay.');
  const health = await response.json();
  if (health.app === 'omp-workspace' && typeof health.generation === 'string') return health.generation;
}

export default function App() {
  return <WorkspaceProvider><Workspace /></WorkspaceProvider>;
}

function Workspace() {
  const { store, rpc, connected, connection, unread, activate, capture, reloadSessions, toast } = useWorkspace();
  const [restarting, setRestarting] = useState(false);
  const restartAttempt = useRef<AbortController>(undefined);
  useEffect(() => () => restartAttempt.current?.abort(), []);
  const [newChat, setNewChat] = useState(false);
  const [sidebar, setSidebar] = useState(false);
  const [palette, setPalette] = useState(false);
  const [compact, saveCompact] = useSaved('compact',false);
  const [panel, setPanel] = useState<Section>();
  const [jump, setJump] = useState<Jump>();
  const [pin, setPin] = useState<{name:string; text:string}>();
  const editor = useRef<Editor>(null);
  const bridge = useCouncil();
  const [panelMode, setMode] = useState<AgentPanelView | 'auto' | undefined>(() =>
    window.matchMedia(narrowWorkspace).matches ? undefined : 'auto');
  const setAgentPanel = useCallback<typeof setMode>(next => { setPanel(undefined); setMode(next); }, []);
  const openPanel = useCallback((tab:Section) => { setMode(undefined); setPanel(tab); setSidebar(false); }, []);
  const [dialog, setDialog] = useState<{ owner?: string; kind: ChatDialog | 'terminal'; draft?: string; profile?: string }>();
  const [showShortcuts, setShowShortcuts] = useState(false);
  const agentButton = useRef<HTMLButtonElement>(null);
  const chat = store.active ? store.chats[store.active] : undefined;
  const team = useProjectTeam(chat);
  const name = scope(chat?.info);
  const pinMessage = useCallback((message: AgentMessage) => {
    const text = plain(message);
    if (!text) { toast('В сообщении нет обычного текста.'); return; }
    setPin({name,text}); openPanel('context');
  }, [name, openPanel, toast]);
  const activeTab = store.active ? store.tabs[store.active] : undefined;
  const tabs = Object.values(store.tabs);
  const loadingChat = !!activeTab && !chat;
  const runs = Object.values(chat?.subagents ?? {});
  const agentCount = runs.filter(isActiveAgent).length;
  const agentView = runs.length ? 'activity' : 'catalog';
  const agentPanel = loadingChat ? undefined : panelMode === 'auto' ? agentView : panelMode;
  const cwd = activeTab?.info.cwd ?? store.cwd;
  const info = chat?.info ?? activeTab?.info;
  const owner = info && info.id + ':' + info.sessionId;
  const profile = info && activeProfileOf(info);
  const accountScopeChanged = dialog?.kind === 'accounts' &&
    (!connected || chat?.info.status !== 'ready' || dialog.profile !== profile);
  const chatDialog = dialog?.owner === owner && !accountScopeChanged ? dialog?.kind : undefined;
  if (dialog && !chatDialog) setDialog(undefined);
  const openDialog = (kind: ChatDialog) => setDialog({ owner, kind, profile });
  const openTerminal = (draft?: string) => setDialog({ owner, kind: 'terminal', draft });
  const closeDialog = () => setDialog(current => current === dialog ? undefined : current);
  const awaitingReply = !!chat?.dialogs.length;
  const openNewChat = useCallback(() => {
    if (!awaitingReply) setNewChat(true);
  }, [awaitingReply]);
  const closePanel = () => setPanel(undefined);
  const insert = (text:string) => {
    if (!editor.current?.insert(text)) return;
    toast('Добавлено в черновик, не отправлено.');
    if (window.matchMedia(narrowWorkspace).matches) closePanel();
  };
  const closeAgents = () => { setAgentPanel(undefined); agentButton.current?.focus(); };
  const restartHint = 'Сервер Relay запущен до обновления и пока не умеет перезапускаться из интерфейса.\n\n'
    + 'Остановите его (Ctrl+C в терминале) и запустите снова: bun run start или bun run dev. После этого кнопка заработает.';
  async function restartRelay() {
    if (restartAttempt.current) return;
    if (!store.restartable) { window.alert(restartHint); return; }
    if (!window.confirm('Перезапустить Relay вместе с OMP и терминалом? Все вкладки, ответы и терминальные сессии будут остановлены. Страница подключится к новому процессу автоматически.')) return;
    const attempt = new AbortController();
    const { signal } = attempt;
    restartAttempt.current = attempt;
    setRestarting(true);
    try {
      // Keep the health identity as a fallback if the acknowledgement is lost on disconnect.
      let previous = await relayGeneration(signal);
      if (!previous) { window.alert(restartHint); return; }
      toast('Перезапускаем Relay…');
      try {
        const reply = await rpc.request<{ generation: string }>('gui_restart_relay', undefined, {}, 15_000);
        previous = reply.generation ?? previous;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/соединени|не ответил|прерван/i.test(message)) throw error;
      }
      const deadline = Date.now() + 120_000;
      while (!signal.aborted && Date.now() < deadline) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 500);
        await promise;
        if (signal.aborted) return;
        try {
          const next = await relayGeneration(signal);
          if (next && next !== previous) { window.location.reload(); return; }
        } catch {
          // The replacement may not be listening yet.
        }
      }
      if (!signal.aborted) capture(new Error('Relay не вернулся за две минуты. Перезагрузите страницу вручную.'));
    } catch (error) {
      if (!signal.aborted) capture(error);
    } finally {
      restartAttempt.current = undefined;
      if (!signal.aborted) setRestarting(false);
    }
  }

  useEffect(() => {
    const query = window.matchMedia(narrowWorkspace);
    function adjustPanel(event: MediaQueryListEvent) {
      if (event.matches) setAgentPanel(open => open === 'auto' ? undefined : open);
    }
    query.addEventListener('change', adjustPanel);
    return () => query.removeEventListener('change', adjustPanel);
  }, []);

  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (chatDialog === 'terminal' || event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.code === 'KeyK') {
        event.preventDefault();
        if (palette || !document.querySelector('[role=dialog],dialog[open]')) setPalette(value=>!value);
        return;
      }
      if (palette || document.querySelector('[role=dialog],dialog[open]')) return;
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === shortcuts.newChat.code && connected) {
        event.preventDefault();
        openNewChat();
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === shortcuts.agents.code) {
        event.preventDefault();
        setAgentPanel(open => open ? undefined : agentView);
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === shortcuts.skills.code) {
        event.preventDefault();
        setAgentPanel(open => open === 'skills' ? undefined : 'skills');
      }
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, [connected, agentView, chatDialog, openNewChat, palette, setAgentPanel]);

  const commands: [string,()=>void][] = [
    ...Object.entries(sections).map(([key,title]):[string,()=>void] => [title, () => openPanel(key as Section)]),
    ['Новый чат', openNewChat], ['Агенты', () => setAgentPanel(agentView)],
    ['Создать команду · каталог агентов', () => setAgentPanel('catalog')], ['Навыки', () => setAgentPanel('skills')],
    ['Терминал', () => openTerminal()], ['Горячие клавиши', () => setShowShortcuts(true)],
    [compact ? 'Обычная плотность' : 'Компактный режим', () => saveCompact(!compact)],
  ];
  if (chat) commands.push(['Git · изменения',()=>openDialog('git')], ['Автоматизация',()=>openDialog('automation')],
    ['Цель и бюджет',()=>openDialog('goal')], ['Дерево сессии',()=>openDialog('tree')]);
  for (const tab of tabs) commands.push(['Чат · ' + tab.title, () => activate(tab.info.id)]);
  return <div className="app-shell" data-compact={compact} ref={attachPanelResizers}>
    <header className="top-bar">
      <div className="brand" role="img" aria-label="Relay">
        <span className="brand-mark">R</span>ELAY
      </div>
      {cwd && <div className="header-project" title={cwd}><span>Папка</span><strong>{folderName(cwd)}</strong></div>}
      <div className="top-actions">
        <ThemeSwitch />
        <button className="outline wb-toggle" title="Команды и вкладки (Ctrl+K)" aria-label="Команды и вкладки" onClick={() => setPalette(true)}>
          <Search size={16} /><span>Ctrl K</span>
        </button>
        <button className="outline restart-toggle" type="button" disabled={!connected || restarting}
          aria-label={restarting ? 'Перезапуск…' : 'Перезапустить'}
          title={store.restartable ? 'Перезапустить Relay, OMP и терминал' : 'Сервер запущен до обновления — нужен один ручной перезапуск'}
          onClick={() => void restartRelay()}>
          {restarting ? <LoaderCircle className="spinner" size={16} /> : <RefreshCw size={16} />}
          <span>{restarting ? 'Перезапуск…' : 'Перезапустить'}</span>
        </button>
        <button className="outline terminal-toggle" type="button" disabled={!connected} title="Терминал OMP" aria-label="Терминал OMP"
          onClick={() => openTerminal()}><Terminal size={16} /><span>Терминал OMP</span></button>
        <button className="outline shortcuts-toggle" type="button" aria-label="Горячие клавиши" title="Горячие клавиши"
          onClick={() => setShowShortcuts(true)}><Keyboard size={16} /><span>Горячие клавиши</span></button>
        <div className="header-connection" role="status"><span className={connected ? 'status-dot' : 'status-dot disconnected'} />{connected ? 'Локальный сервер' : 'Подключение…'}</div>
        <CodexLimits profile={profile} />
        <button className="primary council-toggle" type="button" title="Обсудить в Relay Council" onClick={() => openPanel('council')}>
          <Network size={16} />Совет агентов
        </button>
        <button ref={agentButton} className="outline agent-toggle" aria-pressed={!!agentPanel} aria-controls={agentPanel ? 'workspace-agents' : undefined}
          title="Панель агентов (Alt+A)" onClick={() => agentPanel ? closeAgents() : setAgentPanel(agentView)}>
          <UsersRound size={16} /><span>Агенты</span>{agentCount > 0 && <small>{agentCount}</small>}
        </button>
        <button className="outline agent-toggle skills-toggle" aria-pressed={agentPanel === 'skills'} aria-controls={agentPanel ? 'workspace-agents' : undefined}
          title="Панель навыков (Alt+K)" onClick={() => agentPanel === 'skills' ? closeAgents() : setAgentPanel('skills')}>
          <Sparkles size={16} /><span>Навыки</span>
        </button>
      </div>
    </header>
    {sidebar && <button className="sidebar-backdrop" aria-label="Закрыть историю" onClick={() => setSidebar(false)} />}
    <SessionSidebar visible={sidebar} onSelected={() => setSidebar(false)} onNew={() => { setSidebar(false); openNewChat(); }}
      activeAgents={agentCount} totalAgents={runs.length} onOpenActivity={() => { setSidebar(false); setAgentPanel('activity'); }} />
    <div {...panelDividerProps('sessions')} />
    <main className="workspace-body">
      <div className="workspace">
        {!connected && connection.attempt > 0 && <div className="reconnect-banner" role="status">
          <LoaderCircle className="spinner" size={14} /> Нет связи с сервером. Переподключаемся…{connection.attempt > 1 ? ' попытка ' + connection.attempt : ''}
        </div>}
        <div className="tab-bar">
          <button className="icon toggle-sidebar" title="История сессий" aria-label="История сессий" aria-expanded={sidebar}
            aria-controls="workspace-sessions" onClick={() => setSidebar(!sidebar)}><PanelLeft size={18} /></button>
          <div className="workspace-tabs" aria-label="Открытые чаты">
            {!tabs.length && <div className="tab empty-tab"><MessageSquare size={15} /> <span>Новый чат</span></div>}
            {tabs.map((tab) => <div key={tab.info.id} className={'tab' + (store.active === tab.info.id ? ' active' : '')}>
              <button className="tab-label" aria-current={store.active === tab.info.id ? 'page' : undefined}
                title={`${tab.title} · ${activeProfileOf(tab.info) ?? 'OMP'}`} onClick={() => activate(tab.info.id)}>
                {tab.info.status === 'starting' || tab.streaming ? <LoaderCircle className="spinner" size={14} />
                  : tab.info.status === 'failed' ? <CircleAlert size={14} /> : <MessageSquare size={14} />}
                <span>{tab.title}</span>{tab.waiting && <span className="waiting-dot" title="Ожидает подтверждения" />}
                {unread.has(tab.info.id) && <span className="unread-dot" title="Есть новый ответ" aria-label="Есть новый ответ" />}
              </button>
              <button className="icon quiet close-tab" title="Закрыть вкладку" aria-label={'Закрыть вкладку ' + tab.title}
                disabled={!connected} onClick={() => {
                  const confirm = tab.info.initialPending || tab.info.status === 'starting' || tab.streaming ||
                    tab.compacting || tab.waiting || tab.hasActiveAgents || tab.automationActive;
                  if (confirm && !window.confirm(tab.info.initialPending
                    ? 'Первый запрос ещё не подтверждён. Закрыть вкладку и потерять черновик с вложениями?'
                    : 'Остановить работу OMP и закрыть вкладку?')) return;
                  void rpc.request('gui_close', tab.info.id, { confirmed: !!confirm, expectedSessionId: tab.info.sessionId }).catch(capture);
                }}><X size={14} /></button>
            </div>)}
          </div>
          <button className="icon" title="Рабочая панель" aria-label="Рабочая панель" aria-pressed={!!panel} onClick={() => panel ? closePanel() : openPanel('overview')}><LayoutDashboard size={17} /></button>
          <button className="icon add-tab" aria-label="Новая вкладка" title="Новая вкладка" disabled={!connected || awaitingReply} onClick={openNewChat}><Plus size={19} /></button>
        </div>
        {chat && <Header chat={chat} key={owner} onOpen={openDialog} context={()=>openPanel('context')} />}
        <ChatView editorRef={editor} onPin={pinMessage} jump={jump} clearJump={()=>setJump(undefined)} chat={chat} loading={loadingChat} onOpenAgents={setAgentPanel} onOpenBtw={() => openDialog('btw')}
          onOpenSkills={() => setAgentPanel('skills')} onOpenTerminal={openTerminal} />
      </div>
      {panel && <>
        <div {...panelDividerProps('agents')} />
        <Workbench tab={panel} chat={chat} open={openPanel} close={closePanel} bridge={bridge} draft={()=>editor.current?.draft() ?? ''}
          git={()=>openDialog('git')} goal={()=>openDialog('goal')} insert={insert} pin={pin?.name===name ? pin.text : undefined} clearPin={()=>setPin(undefined)}
          jump={next=>{ activate(next.id); setJump(next); closePanel(); }} />
      </>}
      {agentPanel && <>
        <div {...panelDividerProps('agents')} />
        <AgentPanel key={owner} chat={chat} team={team} view={agentPanel} onView={setAgentPanel}
          onClose={closeAgents} focusOnOpen={panelMode !== 'auto'} />
      </>}
    </main>
    {chat && chatDialog === 'tree' && <SessionTreeDialog chat={chat} onClose={closeDialog} />}
    {chat && chatDialog === 'goal' && <GoalDialog chat={chat} onClose={closeDialog} />}
    {chat && chatDialog === 'btw' && <BtwDialog chat={chat} onClose={closeDialog} />}
    {chat && chatDialog === 'tan' && <TanDialog chat={chat} onClose={closeDialog} />}
    {chat && chatDialog === 'cleanse' && <CleanseDialog chat={chat} onClose={closeDialog} />}
    {chat && chatDialog === 'accounts' && <AccountsDialog chat={chat} onClose={closeDialog} />}
    {chat && chatDialog === 'live' && <LiveDialog chat={chat} onClose={closeDialog} />}
    {chat && chatDialog === 'settings' && <SettingsDialog chat={chat} onClose={closeDialog} />}
    {chat && chatDialog === 'automation' && <AutomationDialog chat={chat} close={closeDialog} />}
    {chat && (chatDialog === 'omp' || chatDialog === 'git' || chatDialog === 'artifacts' || chatDialog === 'links') &&
      <WorkspaceTools key={chatDialog} chat={chat} tool={chatDialog} close={closeDialog} />}
    {palette && <Palette commands={commands} close={()=>setPalette(false)} />}
    {showShortcuts && <Dialog title="Горячие клавиши Relay" onClose={() => setShowShortcuts(false)}>
      <dl>{Object.values(shortcuts).map(shortcut => <div key={shortcut.code}><dt><kbd>{shortcut.keys}</kbd></dt><dd>{shortcut.description}</dd></div>)}</dl>
    </Dialog>}
    {newChat && <NewChat close={() => setNewChat(false)} cwd={cwd} />}
    {!newChat && chat?.dialogs[0] && <ApprovalDialog key={owner + ':' + chat.dialogs[0].id} request={chat.dialogs[0]} chatId={chat.info.id} />}
    {chatDialog === 'terminal' && <NativeTerminal chatId={info?.id} draft={dialog?.draft} close={() => {
      closeDialog();
      reloadSessions();
    }} />}
  </div>;
}

function Header({ chat, onOpen, context }: { context():void; chat: ChatSnapshot; onOpen(kind: ChatDialog): void }) {
  const { rpc, connected, capture, toast, reloadSessions } = useWorkspace();
  const [menu, setMenu] = useState(false);
  const [shell, setShell] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [switching, setSwitching] = useState(false);
  const id = chat.info.id;
  const profile = activeProfileOf(chat.info);
  const ready = connected && !switching && chat.info.status === 'ready';
  const busy = !!chat.info.initialPending || !!chat.state?.isStreaming || !!chat.state?.isCompacting || bashRunning || chat.cleanse?.status === 'running';
  const stats = chat.stats;
  const tokens = stats?.tokens && (stats.tokens.total ?? (stats.tokens.input + stats.tokens.output));
  const percent = getContextUsage(chat)?.percent;
  const run = (type: string, params?: Record<string, unknown>) => rpc.request(type, id, params, 610_000).catch(capture);
  async function switchProfile(target: string) {
    setSwitching(true);
    try {
      await rpc.request<ChatInfo>('gui_switch_profile', id, {
        profile: target, expectedProfile: profile ?? '', expectedSessionId: chat.info.sessionId,
      });
    } catch (error) { capture(error); }
    finally { setSwitching(false); }
  }
  function toggleVibe() {
    const enabled = chat.state?.vibe === true;
    if (!window.confirm(enabled
      ? 'Выключить Vibe? Рабочие сессии будут остановлены, а прежние инструменты восстановлены.'
      : 'Включить Vibe? Основной агент получит только чтение и инструменты управления рабочими сессиями.')) return;
    void rpc.request<{ enabled: boolean; killed?: number }>('vibe', id, { op: enabled ? 'exit' : 'enter', sessionId: chat.info.sessionId }, 60_000)
      .then(({ enabled: on, killed }) => toast(on ? 'Vibe включён' : killed ? `Vibe выключен, остановлено сессий: ${killed}` : 'Vibe выключен'))
      .catch(capture);
  }
  async function download() {
    try {
      const { url } = await rpc.request<{ url: string }>('gui_export_html', id);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'omp-session.html';
      link.click();
    } catch (error) { capture(error); }
  }
  async function copyLast() {
    try {
      const { text } = await rpc.request<{ text: string | null }>('get_last_assistant_text', id);
      if (text) { await navigator.clipboard.writeText(text); toast('Ответ скопирован'); }
      else toast('Ответов пока нет');
    } catch (error) { capture(error); }
  }
  function rename() {
    const name = window.prompt('Имя сессии:', chat.info.title ?? chat.state?.sessionName ?? '');
    if (name === null || !name.trim()) return;
    void rpc.request('set_session_name', id, { name: name.trim() }, 60_000).then(() => toast('Сессия переименована')).catch(capture);
  }
  async function handoff() {
    setMenu(false);
    try {
      const result = await rpc.request<{ savedPath?: string } | null>('handoff', id, {}, 120_000);
      toast(result?.savedPath ? 'Handoff сохранён: ' + result.savedPath : 'Handoff выполнен');
    } catch (error) { capture(error); }
  }
  async function clearContext() {
    setMenu(false);
    if (!window.confirm('Очистить контекст сессии? История останется, но модель забудет её.')) return;
    try {
      const { droppedCount } = await rpc.request<{ droppedCount: number }>('clear_context', id, { expectedSessionId: chat.info.sessionId });
      toast('Контекст очищен: ' + droppedCount + ' записей');
    } catch (error) { capture(error); }
  }
  async function newSession() {
    setMenu(false);
    try {
      const { cancelled } = await rpc.request<{ cancelled: boolean }>('new_session', id, { expectedSessionId: chat.info.sessionId });
      if (!cancelled) { toast('Новая сессия создана'); reloadSessions(); }
    } catch (error) { capture(error); }
  }
  return <header className="workspace-header">
    <div className="header-controls">
      {ready && chat.agentsPaused && <span className="muted" role="status">Агенты OMP на паузе</span>}
      {stats && <div className="header-stats" title="Токены сессии и заполнение контекста">{tokens?.toLocaleString('ru-RU')} ток.{typeof percent === 'number' && ' · ' + percent.toFixed(1) + '%'}</div>}
      <ProfilePicker key={profile ?? ''} info={chat.info} disabled={!ready || bashRunning || !canSwitchProfile(chat)}
        switching={switching} onSelect={target => void switchProfile(target)} />
      {ready && <UsageChip profile={profile} onOpen={() => onOpen('accounts')} />}
      <ModelPicker chat={chat} disabled={!ready || busy} />
      <ApprovalModePicker chat={chat.info} />
      {chat.state?.goal && <button className="goal-chip" title={'Цель: ' + chat.state.goal.goal.objective} onClick={() => onOpen('goal')}>
        <Target size={14} /><span>{chat.state.goal.goal.objective}</span>
      </button>}
      {chat.state?.vibe && <button className="goal-chip" title="Vibe включён" onClick={toggleVibe} disabled={!ready}><Waves size={14} /><span>Vibe</span></button>}
      {chat.live?.phase && chat.live.phase !== 'connecting' && <button className="live-chip" title="Голосовой звонок" onClick={() => onOpen('live')}>
        <Phone size={14} /><span>{liveLabels[chat.live.phase]}</span>
      </button>}
      {chat.info.status === 'failed' && <button className="outline" onClick={() => void run('gui_restart')} disabled={!connected}>
        <RefreshCw size={15} /> {chat.info.codexLogin ? 'Повторить вход' : 'Перезапустить'}</button>}
      {ready && <div className="header-menu">
        <button className="icon outline" aria-label="Действия сессии" aria-expanded={menu} onClick={() => setMenu(!menu)}><Ellipsis size={19} /></button>
        {menu && <><button className="menu-backdrop" tabIndex={-1} aria-label="Закрыть меню" onClick={() => setMenu(false)} /><div className="menu popover">
          {stats && <div className="menu-stats">{tokens?.toLocaleString('ru-RU') ?? '0'} токенов{typeof percent === 'number' && ' · ' + percent.toFixed(1) + '% контекста'}</div>}
          <button disabled={busy} onClick={() => { setMenu(false); onOpen('tree'); }}><Network size={15} /> Дерево сессии</button>
          <button disabled={busy} onClick={() => { setMenu(false); onOpen('goal'); }}><Target size={15} /> Цель{chat.state?.goal ? ' · активна' : ''}</button>
          <button onClick={() => { setMenu(false); onOpen('btw'); }}><MessageCircleQuestion size={15} /> Спросить мимоходом</button>
          {chat.native?.tan && <button onClick={() => { setMenu(false); onOpen('tan'); }}><Network size={15} /> Фоновая ветка (/tan)</button>}
          {chat.native?.vibe && <button disabled={!chat.state?.vibe && (busy || !!chat.state?.goal)} onClick={() => { setMenu(false); toggleVibe(); }}><Waves size={15} /> {chat.state?.vibe ? 'Выключить Vibe' : 'Включить Vibe (/vibe)'}</button>}
          {chat.native?.cleanse && <button onClick={() => { setMenu(false); onOpen('cleanse'); }}><Eraser size={15} /> Проверка и исправление (/cleanse)</button>}
          <button disabled={busy} onClick={() => { setMenu(false); onOpen('live'); }}><Phone size={15} /> Голосовой звонок</button>
          <button disabled={busy} onClick={() => { setMenu(false); onOpen('accounts'); }}><KeyRound size={15} /> Провайдеры и аккаунты</button>
          <button disabled={busy} onClick={() => { setMenu(false); onOpen('settings'); }}><Settings size={15} /> Настройки сессии</button>
          <button onClick={() => { setMenu(false); onOpen('omp'); }}><Settings size={15} /> Настройки OMP</button>
          <button onClick={() => { setMenu(false); onOpen('git'); }}><Network size={15} /> Изменения Git</button>
          <button onClick={() => { setMenu(false); onOpen('artifacts'); }}><Folder size={15} /> Артефакты сессии</button>
          <button onClick={() => { setMenu(false); onOpen('links'); }}><MessageSquare size={15} /> Ссылки из ответа</button>
          <button onClick={() => { setMenu(false); onOpen('automation'); }}><RefreshCw size={15} /> Автоматизация Relay</button>
          {chat.native?.agentPause && <button onClick={() => {
            setMenu(false);
            void run('gui_agent_pause', { paused: !chat.agentsPaused });
          }}>{chat.agentsPaused ? <Play size={15} /> : <Pause size={15} />}
            {chat.agentsPaused ? 'Возобновить всех агентов' : 'Приостановить всех агентов'}</button>}
          <button disabled={busy || !chat.transcript.length} onClick={() => { setMenu(false); void copyLast(); }}><Copy size={15} /> Копировать ответ</button>
          <button disabled={busy} onClick={() => { setMenu(false); rename(); }}><Pencil size={15} /> Переименовать</button>
          <button disabled={busy} onClick={() => void handoff()}><Archive size={15} /> Handoff</button>
          <button disabled={busy} onClick={() => void clearContext()}><Eraser size={15} /> Очистить контекст</button>
          <button disabled={busy} onClick={() => void newSession()}><FilePlus2 size={15} /> Новая сессия</button>
          <button disabled={busy || !chat.state?.sessionFile || chat.dialogs.length > 0 || Object.values(chat.subagents).some(isActiveAgent)}
            onClick={() => {
              if (!window.confirm('Закрыть вкладку и удалить сессию вместе с её артефактами?')) return;
              void (async () => {
                await rpc.request('gui_close', id);
                await rpc.request('gui_delete_session', undefined, { sessionId: chat.info.sessionId, profile: chat.info.profile }, 20_000);
                toast('Сессия удалена');
              })().catch(capture);
            }}><Eraser size={15} /> Удалить сессию</button>
          <button disabled={busy || !chat.transcript.length} onClick={() => { setMenu(false); void run('resume'); }}>Продолжить ответ</button>
          <button disabled={busy || !chat.transcript.length} onClick={() => { setMenu(false); context(); }}>Сжать контекст</button>
          <button disabled={busy} onClick={() => { setMenu(false); void download(); }}><Download size={15} /> Экспортировать HTML</button>
          <button disabled={busy} onClick={() => { setMenu(false); setShell(true); }}><Terminal size={15} /> Выполнить Bash</button>
          <button disabled={busy} onClick={() => { setMenu(false); void run('gui_restart'); }}><RefreshCw size={15} /> Перезапустить OMP</button>
        </div></>}
      </div>}
    </div>
    {shell && <BashDialog id={id} canExclude={chat.supportsBashExcludeFromContext} onClose={() => setShell(false)} setRunning={setBashRunning} />}
  </header>;
}

function NewChat({ close, cwd }: { close(): void; cwd: string }) {
  const { rpc, store, connected, sessions, activate } = useWorkspace();
  const [directory, setDirectory] = useState(cwd);
  const [profile, setProfile] = useState('');
  const [profiles, setProfiles] = useState<string[]>([]);
  useEffect(() => {
    if (!connected) return;
    let active = true;
    void rpc.request<string[]>('gui_codex_profiles').then(names => {
      if (active) setProfiles(names);
    }, cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { active = false; };
  }, [rpc, connected]);
  const [toolMode, setToolMode] = useState('default');
  const [tools, setTools] = useState('');
  const [config, setConfig] = useState('');
  const [appendSystemPrompt, setSystemPrompt] = useState('');
  const [noExtensions, setNoExtensions] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState('');
  const [maxCost, setMaxCost] = useState('');
  const [browser, setBrowser] = useState(false);
  async function create(event: FormEvent) {
    event.preventDefault();
    if (waiting) return;
    setWaiting(true);
    setError('');
    try {
      const chat = profile === ':login'
        ? await rpc.request<ChatInfo>('gui_codex_login', undefined, { cwd: directory, providerId: 'openai-codex' })
        : await rpc.request<ChatInfo>('gui_create', undefined, { cwd: directory, launch: {
          profile: profile.trim() || undefined, maxCost: maxCost ? Number(maxCost) : undefined,
          tools: toolMode === 'none' ? 'none' : toolMode === 'selected' ? tools.split(',').map(tool => tool.trim()).filter(Boolean) : undefined,
          config: config.split(/\r?\n/).map(file => file.trim()).filter(Boolean), appendSystemPrompt, noExtensions,
        } });
      activate(chat.id);
      close();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setWaiting(false);
    }
  }
  return <Dialog title="Новый чат" onClose={close} icon={<Folder size={19} />}>
    <form className="new-form" onSubmit={(event) => void create(event)}>
      <label htmlFor="cwd">Рабочая папка</label>
      <div className="cwd-field">
        <input id="cwd" autoFocus value={directory} list="project-folders" required onChange={(event) => setDirectory(event.target.value)} placeholder="C:\\Projects\\my-project" />
        <button type="button" className="outline" aria-label="Обзор папок" title="Обзор папок" aria-expanded={browser} onClick={() => setBrowser(!browser)}><FolderOpen size={16} /></button>
      </div>
      <datalist id="project-folders">{[...new Set([store.cwd, ...sessions.map((session) => session.cwd)])].filter(Boolean).map((path) => <option key={path} value={path} />)}</datalist>
      {browser && <DirectoryBrowser rpc={rpc} initial={directory} onPick={(path) => { setDirectory(path); setBrowser(false); }} />}
      <label>Авторизация
        <select className="control" value={profile}
          onChange={event => setProfile(event.target.value)}>
          <option value="">Текущий профиль OMP</option>
          <option value=":login">Новый вход Codex в отдельном профиле</option>
          {profiles.map(name => <option key={name} value={name}>{name}</option>)}
          {profile && profile !== ':login' && !profiles.includes(profile) && <option value={profile}>{profile}</option>}
        </select>
      </label>
      {profile === ':login' ? <p className="muted">Откроется отдельная вкладка. В браузере выберите новый аккаунт.
        Для уже подключённого аккаунта выберите существующий профиль без повторного входа.</p> : <details>
        <summary>Параметры запуска OMP</summary>
        <div className="new-form">
          <label>Профиль <input value={profile} onChange={(event) => setProfile(event.target.value)} placeholder="Текущий профиль OMP" /></label>
          <label>Лимит стоимости сессии OMP, USD (необязательно)
            <input type="number" min="0.01" max="100000" step="0.01" placeholder="По умолчанию OMP" value={maxCost} onChange={event => setMaxCost(event.target.value)} />
            <small>Проверяется OMP перед следующим запросом при известных тарифах. Не лимит подписки.</small>
          </label>
          <label>Инструменты <select value={toolMode} onChange={(event) => setToolMode(event.target.value)}>
            <option value="default">По умолчанию</option><option value="selected">Только перечисленные</option><option value="none">Не загружать</option>
          </select></label>
          {toolMode === 'selected' && <label>Имена через запятую <input required value={tools} onChange={(event) => setTools(event.target.value)} /></label>}
          <label>Файлы конфигурации, по одному на строку <textarea value={config} onChange={(event) => setConfig(event.target.value)} /></label>
          <label>Дополнение к системному промпту <textarea value={appendSystemPrompt} onChange={(event) => setSystemPrompt(event.target.value)} /></label>
          <label><input type="checkbox" checked={noExtensions} onChange={(event) => setNoExtensions(event.target.checked)} /> Не загружать расширения</label>
        </div>
      </details>}
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="button" className="outline" onClick={close}>Отмена</button><button className="primary" disabled={waiting || !connected || !directory.trim()}><Plus size={16} /> {profile === ':login' ? 'Войти в Codex' : 'Создать чат'}</button></div>
    </form>
  </Dialog>;
}

function BashDialog({ id, canExclude, onClose, setRunning }: { id: string; canExclude?: boolean; onClose(): void; setRunning(value: boolean): void }) {
  const { rpc, capture } = useWorkspace();
  const [command, setCommand] = useState('');
  const [excludeFromContext, setExclude] = useState(false);
  const [running, setIsRunning] = useState(false);
  const [result, setResult] = useState<{ output?: string; exitCode?: number; cancelled?: boolean }>();
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (running || !command.trim()) return;
    setIsRunning(true);
    setRunning(true);
    try { setResult(await rpc.request('bash', id, { command, excludeFromContext: canExclude ? excludeFromContext : undefined }, 610_000)); }
    catch (error) { capture(error); }
    finally { setIsRunning(false); setRunning(false); }
  }
  return <Dialog title="Bash" icon={<Terminal size={19} />} onClose={running ? () => {} : onClose}>
    <form className="new-form" onSubmit={(event) => void submit(event)}>
      <label htmlFor="bash-command">Команда</label>
      <textarea autoFocus id="bash-command" value={command} disabled={running} onChange={(event) => setCommand(event.target.value)} />
      {canExclude && <label><input type="checkbox" checked={excludeFromContext} disabled={running}
        onChange={(event) => setExclude(event.target.checked)} /> Не передавать вывод модели</label>}
      {result && <><p className="muted">{result.cancelled ? 'Остановлено' : 'Код завершения ' + (result.exitCode ?? '—')}</p><pre>{result.output}</pre></>}
      <div className="dialog-actions">
        {running ? <button className="outline" type="button" onClick={() => void rpc.request('abort_bash', id).catch(capture)}>Остановить</button>
          : <button className="outline" type="button" onClick={onClose}>Закрыть</button>}
        <button className="primary" disabled={running || !command.trim()}>Выполнить</button>
      </div>
    </form>
  </Dialog>;
}
