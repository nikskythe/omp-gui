import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { Activity, ChevronRight, Cpu, Layers3, LoaderCircle, Pencil, RefreshCw, Send, Sparkles, Square, Trash2, UsersRound, X } from 'lucide-react';
import { isActiveAgent, type AgentDefinition, type AgentMessage, type AgentRun, type AgentSource, type AgentStatus, type AgentTranscriptPage, type ChatSnapshot, type ToolRun } from '../../../server/types';
import { useWorkspace } from '../state';
import { Message } from './Message';
import { TRANSCRIPT_WINDOW, windowedTranscript } from '../transcript-window';
import { selectMessageTools } from '../message-tools';
import { ProjectTeam, type ProjectTeamAction } from './ProjectTeam';
import { Skills } from './SkillsPanel';
import './agent-panel.css';

export type AgentPanelView = 'catalog' | 'activity' | 'skills';

const sourceLabels: Record<AgentSource, string> = { bundled: 'Встроенный', user: 'Пользовательский', project: 'Проектный' };
const bundledAgentDescriptions = new Map([
  ['scout', 'Быстро изучает кодовую базу, находит нужные файлы и похожие фрагменты, передаёт краткую сводку по коду.'],
  ['reviewer', 'Проверяет код, отмечает проблемы с качеством и безопасностью.'],
  ['security-reviewer', 'Проверяет безопасность репозитория в режиме чтения и приводит фрагменты кода, которые подтверждают находки.'],
  ['task', 'Выполняет делегированные задачи из нескольких шагов с полным набором доступных инструментов.'],
  ['sonic', 'Выполняет простые правки по готовым инструкциям и собирает данные.'],
]);
const statusLabels: Record<AgentStatus, string> = {
  pending: 'Запускается', running: 'В работе', completed: 'Готово', failed: 'Ошибка', aborted: 'Остановлен', archived: 'В истории',
};
const number = new Intl.NumberFormat('ru-RU');

interface AgentPanelProps {
  chat?: ChatSnapshot;
  team: ProjectTeamAction;
  view: AgentPanelView;
  onView(view: AgentPanelView): void;
  onClose(): void;
  focusOnOpen: boolean;
}

export function AgentPanel({ chat, team, view, onView, onClose, focusOnOpen }: AgentPanelProps) {
  const [selected, setSelected] = useState<string>();
  const { connected } = useWorkspace();
  const runs = useMemo(() => Object.values(chat?.subagents ?? {}).sort((a, b) =>
    Number(isActiveAgent(b)) - Number(isActiveAgent(a)) || b.updatedAt - a.updatedAt), [chat?.subagents]);
  const current = runs.find((run) => run.id === selected) ?? runs[0];
  const activeCount = runs.filter(isActiveAgent).length;
  // Once displayed, keep the same run selected even when a sibling publishes a newer event.
  const currentId = current?.id;
  useLayoutEffect(() => {
    if (view === 'activity' && currentId !== selected) setSelected(currentId);
  }, [currentId, selected, view]);

  return <>
    <button className="agent-backdrop" aria-label="Закрыть панель агентов" tabIndex={-1} onClick={onClose} />
    <aside id="workspace-agents" className="agent-panel" aria-label="Панель агентов" onKeyDown={(event) => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
    }}>
      <div className="agent-panel-head">
        <h2>{view === 'skills' ? <><Sparkles size={18} /> Навыки</> : <><UsersRound size={18} /> Агенты</>}</h2>
        <button className="quiet icon" aria-label="Закрыть панель агентов" onClick={onClose} autoFocus={focusOnOpen}><X size={18} /></button>
      </div>
      <div className="agent-views" role="group" aria-label="Разделы панели агентов">
        <button type="button" aria-pressed={view === 'activity'} onClick={() => onView('activity')}><Activity size={15} /> Активность {activeCount > 0 && <span>{activeCount}</span>}</button>
        <button type="button" aria-pressed={view === 'catalog'} onClick={() => onView('catalog')}><Layers3 size={15} /> Каталог</button>
        <button type="button" aria-pressed={view === 'skills'} onClick={() => onView('skills')}><Sparkles size={15} /> Навыки</button>
      </div>
      {view === 'skills' ? <Skills chat={chat} /> : view === 'catalog' ? <Catalog chat={chat} team={team} onEdit={() => onView('catalog')} /> : <div className="agent-activity">
        {chat?.subagentsError && <p className="error-text">OMP: {chat.subagentsError}</p>}
        {!chat && <p className="agent-note">Откройте чат, чтобы видеть работу его подагентов.</p>}
        {chat && !current && <p className="agent-note">Здесь появятся подагенты, которым OMP поручит работу в этом чате.</p>}
        {chat && current && <>
          <ul className="agent-runs" aria-label="Подагенты чата">
            {runs.map(run => <li key={run.id}>
              <button aria-pressed={run.id === current.id} onClick={() => setSelected(run.id)}>
                <span className="agent-run-title">{run.id}<small>{run.name}</small></span>
                <RunStatus run={run} />
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </li>)}
          </ul>
          <RunDetails key={current.id} run={current} chatId={chat.info.id} connected={connected} canControl={chat.info.status === 'ready'} />
        </>}
      </div>}
    </aside>
  </>;
}

interface AgentDraft {
  model: string;
  prewalk: string;
  advisor: string;
  disabled: boolean;
}

function Catalog({ chat, team, onEdit }: { chat?: ChatSnapshot; team: ProjectTeamAction; onEdit(): void }) {
  const { rpc, connected, store } = useWorkspace();
  const [catalog, setCatalog] = useState<AgentDefinition[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<string>();
  const [draft, setDraft] = useState<AgentDraft>({ model: '', prewalk: '', advisor: '', disabled: false });
  const editBaseline = useRef<AgentDraft>(draft);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const chatId = chat?.info.id;
  const cwd = chat?.info.cwd ?? store.cwd;
  const mode = chat?.info.status;
  const model = chat?.state?.model;
  const modelKey = model && model.provider + '/' + model.id;

  useEffect(() => {
    if (!connected || !cwd || mode === 'starting') return;
    let current = true;
    setLoading(true);
    setError('');
    void rpc.request<AgentDefinition[]>('gui_agents_catalog', chatId).then(data => {
      if (current) setCatalog(data.filter(agent => !agent.disabled));
    }).catch((failure: unknown) => {
      if (current) setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [attempt, chatId, connected, cwd, mode, modelKey, rpc, team.refresh]);

  const beginEdit = (agent: AgentDefinition) => {
    onEdit();
    setEditing(agent.name);
    setSaveError('');
    const initial = {
      model: agent.overrideModel ?? '',
      prewalk: agent.overridePrewalk ?? '',
      advisor: agent.overrideAdvisor ?? '',
      disabled: agent.disabled,
    };
    editBaseline.current = initial;
    setDraft(initial);
  };

  const saveEdit = async () => {
    if (!editing || saving) return;
    const initial = editBaseline.current;
    const changes: Partial<AgentDraft> = {};
    for (const key of ['model', 'prewalk', 'advisor'] as const) {
      const value = draft[key].trim();
      if (value !== initial[key]) changes[key] = value;
    }
    if (draft.disabled !== initial.disabled) changes.disabled = draft.disabled;
    if (!Object.keys(changes).length) {
      setEditing(undefined);
      return;
    }
    setSaving(true);
    setSaveError('');
    try {
      const data = await rpc.request<AgentDefinition[]>('gui_agent_update', chatId, { name: editing, cwd, changes });
      setCatalog(data.filter(agent => !agent.disabled));
      setEditing(undefined);
    } catch (failure: unknown) {
      setSaveError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const removeAgent = async (agent: AgentDefinition) => {
    if (saving || !connected || !window.confirm(`Удалить агента «${agent.name}» из списка и исключить из работы?`)) return;
    setSaving(true);
    setError('');
    try {
      const data = await rpc.request<AgentDefinition[]>('gui_agent_update', chatId, {
        name: agent.name,
        cwd,
        changes: { disabled: true },
      });
      setCatalog(data.filter(item => !item.disabled));
      if (editing === agent.name) setEditing(undefined);
    } catch (failure: unknown) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  return <div className="agent-catalog">
    <div className="agent-catalog-head">
      <span title={cwd}>{cwd || 'Рабочая папка'}</span>
      <button className="quiet icon" aria-label="Обновить каталог агентов" onClick={() => setAttempt(value => value + 1)} disabled={!connected || loading}>
        <RefreshCw className={loading && connected ? 'spinner' : undefined} size={14} />
      </button>
    </div>
    {!connected && <p className="agent-note">Подключение к серверу…</p>}
    <ProjectTeam action={team} />
    {loading && connected && catalog.length === 0 && <p className="agent-note">Читаем определения агентов…</p>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    {!loading && !error && catalog.length === 0 && <p className="agent-note">В этой папке нет доступных определений агентов.</p>}
    <ul className="agent-definitions">
      {catalog.map(agent => {
        const isEditing = editing === agent.name;
        return <li key={agent.name}>
          <div className="agent-definition-title">
            <strong>{agent.name}</strong>
            <small>{sourceLabels[agent.source]}{agent.disabled ? ' · выключен' : ''}</small>
            <button className="quiet icon agent-edit" aria-pressed={isEditing}
              aria-label={isEditing ? 'Закрыть настройки агента' : 'Настроить агента ' + agent.name}
              disabled={saving}
              onClick={() => { if (isEditing) setEditing(undefined); else beginEdit(agent); }}>
              <Pencil size={13} />
            </button>
            <button className="quiet icon agent-delete" aria-label={`Удалить агента ${agent.name} и исключить из работы`}
              title="Удалить из списка и выключить" disabled={saving || !connected}
              onClick={() => { void removeAgent(agent); }}>
              <Trash2 size={13} />
            </button>
          </div>
          <p>{(agent.source === 'bundled' ? bundledAgentDescriptions.get(agent.name) : undefined) ?? agent.description}</p>
          <div className="agent-model"><Cpu size={14} /> <span>{agent.model ?? (agent.patterns.join(' → ') || 'По настройкам OMP')}</span>
            {agent.thinkingLevel && <small>{agent.thinkingLevel}</small>}</div>
          {!!agent.prewalk || !!agent.advisor ? <div className="agent-extras">
            {agent.prewalk && <span>prewalk: {agent.prewalk}</span>}
            {agent.advisor && <span>советник: {agent.advisor}</span>}
          </div> : null}
          {isEditing && <form className="agent-editor" onSubmit={(event: FormEvent) => { event.preventDefault(); void saveEdit(); }}>
            <label>Модель
              <input value={draft.model} disabled={saving} placeholder="provider/model или @роль; пусто — по настройкам OMP"
                onChange={event => setDraft({ ...draft, model: event.target.value })} />
            </label>
            <label>Prewalk
              <input value={draft.prewalk} disabled={saving} placeholder="on | off | модель; пусто — настройка агента"
                onChange={event => setDraft({ ...draft, prewalk: event.target.value })} />
            </label>
            <label>Советник
              <input value={draft.advisor} disabled={saving} placeholder="on | off | модель; пусто — настройка агента"
                onChange={event => setDraft({ ...draft, advisor: event.target.value })} />
            </label>
            <label className="agent-editor-check">
              <input type="checkbox" checked={draft.disabled} disabled={saving}
                onChange={event => setDraft({ ...draft, disabled: event.target.checked })} />
              Выключен
            </label>
            <div className="agent-editor-actions">
              <button type="submit" disabled={saving || !connected}>{saving ? 'Сохраняем…' : 'Сохранить'}</button>
              <button type="button" className="quiet" disabled={saving} onClick={() => setEditing(undefined)}>Отмена</button>
            </div>
            {saveError && <p className="inline-error" role="alert">{saveError}</p>}
          </form>}
          {!!agent.tools?.length && <small className="agent-tool-list">{agent.tools.join(' · ')}</small>}
        </li>;
      })}
    </ul>
  </div>;
}

function RunStatus({ run }: { run: AgentRun }) {
  return <span className={'agent-status ' + run.status}>
    {isActiveAgent(run) ? <LoaderCircle className="spinner" size={13} /> : <span aria-hidden="true" />}
    {statusLabels[run.status]}
  </span>;
}

function RunDetails({ run, chatId, connected, canControl }: { run: AgentRun; chatId: string; connected: boolean; canControl: boolean }) {
  const { rpc, toast } = useWorkspace();
  const [draft, setDraft] = useState('');
  const [action, setAction] = useState<'send' | 'stop'>();
  const [error, setError] = useState('');
  const [history, setHistory] = useState<AgentMessage[]>([]);
  const [first, setFirst] = useState<number>();
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const cursor = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const active = isActiveAgent(run);
  const runId = run.id;

  useEffect(() => {
    if (!connected) return;
    let current = true;
    let timer: number | undefined;
    const read = async () => {
      const fromByte = cursor.current;
      let more = false;
      try {
        const page = await rpc.request<AgentTranscriptPage>('gui_agent_transcript', chatId, { subagentId: runId, fromByte });
        if (!current) return;
        cursor.current = page.nextByte;
        if (page.reset) {
          follow.current = true;
          setFirst(undefined);
        }
        if (page.reset || page.messages.length) setHistory(messages => page.reset ? page.messages : [...messages, ...page.messages]);
        setHistoryError('');
        more = !!page.hasMore && page.nextByte !== fromByte;
      } catch (failure) {
        if (current) setHistoryError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (current) {
          setHistoryLoading(false);
          if (more || active) timer = window.setTimeout(() => void read(), more ? 0 : 1000);
        }
      }
    };
    void read();
    return () => { current = false; window.clearTimeout(timer); };
  }, [active, attempt, chatId, connected, rpc, runId]);

  useLayoutEffect(() => {
    const area = scroller.current;
    if (area && follow.current) area.scrollTop = area.scrollHeight;
  }, [history, run.preview]);

  const messages = useMemo(() => history.filter(message => message.role !== 'toolResult'), [history]);
  const page = useMemo(() => windowedTranscript(messages, first), [messages, first]);
  function show(start?: number) {
    follow.current = start === undefined;
    setFirst(start);
    if (scroller.current) scroller.current.scrollTop = start === undefined ? scroller.current.scrollHeight : 0;
  }
  const tools = useMemo(() => Object.fromEntries(history.flatMap(message => {
    if (message.role !== 'toolResult' || !message.toolCallId) return [];
    const tool: ToolRun = { id: message.toolCallId, name: message.toolName ?? 'tool',
      result: { content: message.content, details: message.details }, running: false, failed: message.isError };
    return [[tool.id, tool]];
  })), [history]);

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const message = draft.trim();
    if (!message || !connected || !canControl || !active || action) return;
    setAction('send');
    setError('');
    try {
      await rpc.request('steer_subagent', chatId, { subagentId: runId, message });
      setDraft(value => value.trim() === message ? '' : value);
      setAttempt(value => value + 1);
      toast('Уточнение отправлено подагенту ' + runId);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setAction(undefined); }
  }

  async function stop() {
    if (!connected || !canControl || !active || action || !window.confirm('Остановить подагента ' + runId + '?')) return;
    setAction('stop');
    setError('');
    try { await rpc.request('cancel_subagent', chatId, { subagentId: runId }); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setAction(undefined); }
  }

  const preview = run.preview && !history.some(message => message.role === 'assistant' &&
    message.timestamp !== undefined && message.timestamp === run.preview?.timestamp) ? run.preview : undefined;
  const percent = run.completion !== undefined && Number.isFinite(run.completion)
    ? Math.max(0, Math.min(100, run.completion)) : undefined;
  const lastStage = run.stage ?? (run.tool && 'Инструмент ' + run.tool);
  return <section className="agent-run-details" aria-label={'Подагент ' + runId}>
    <div className="agent-run-summary">
      <div className="agent-run-heading"><h3>{runId}</h3><RunStatus run={run} /></div>
      <div className="agent-model"><Cpu size={14} /><span>{run.model ?? (active ? 'Модель уточняется' : 'Модель не записана')}</span>
        {run.thinkingLevel && <small>{run.thinkingLevel}</small>}</div>
      {percent !== undefined && <div className="agent-progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0}
        aria-valuemax={100} aria-label="Оценка прогресса" style={{ '--agent-progress': percent + '%' } as CSSProperties}>
        <div className="agent-progress-value" aria-hidden="true"><strong>{Math.round(percent)}<small>%</small></strong><span>Прогресс</span></div>
      </div>}
      {run.task && <details className="agent-assignment"><summary>Задание</summary><p>{run.task}</p></details>}
      {lastStage && <div className="agent-stage">{lastStage}{run.stage && run.tool ? ' · ' + run.tool : ''}</div>}
      {(run.requests !== undefined || run.tokens !== undefined || run.toolCount !== undefined) && <div className="agent-metrics">
        {run.requests !== undefined && <span>Запросы {number.format(run.requests)}</span>}
        {run.toolCount !== undefined && <span>Вызовы {number.format(run.toolCount)}</span>}
        {run.tokens !== undefined && <span>Токены {number.format(run.tokens)}</span>}
      </div>}
      {run.error && <p className="error-text">{run.error}</p>}
    </div>
    <div ref={scroller} className="agent-transcript" aria-label="Переписка подагента" onScroll={(event) => {
      const area = event.currentTarget;
      follow.current = area.scrollHeight - area.scrollTop - area.clientHeight < 48;
    }}>
      {page.first > 0 && <button className="outline" onClick={() => show(Math.max(0, page.first - TRANSCRIPT_WINDOW))}>Ранее</button>}
      {page.visible.map((message, index) =>
        <Message key={page.first + index} message={message} tools={selectMessageTools(message, tools)} assistantLabel={runId} />)}
      {page.later > 0 ? <button className="outline" onClick={() => show(page.later > TRANSCRIPT_WINDOW ? page.first + TRANSCRIPT_WINDOW : undefined)}>Далее</button>
        : preview && <Message message={preview} tools={tools} assistantLabel={runId} />}
      {history.length === 0 && !preview && <p className="agent-note">{historyLoading ? 'Загружаем переписку…' : 'Переписка подагента пока пуста.'}</p>}
      {historyError && <div className="agent-history-error"><p className="error-text">{historyError}</p>
        {!active && <button className="outline" onClick={() => setAttempt(value => value + 1)}>Повторить</button>}</div>}
    </div>
    {active && <form className="agent-steering" onSubmit={event => void send(event)}>
      <textarea rows={2} aria-label="Уточнение для подагента" placeholder={'Уточнение для ' + runId + '…'}
        value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void send();
          }
        }} />
      {error && <small className="error-text" role="alert">{error}</small>}
      <div className="agent-steering-actions">
        <button className="outline agent-stop" type="button" onClick={() => void stop()} disabled={!!action || !connected || !canControl}>
          <Square size={13} /> {action === 'stop' ? 'Останавливаем…' : 'Остановить'}
        </button>
        <button className="primary" type="submit" disabled={!draft.trim() || !!action || !connected || !canControl}>
          <Send size={14} /> {action === 'send' ? 'Отправляем…' : 'Уточнить'}
        </button>
      </div>
    </form>}
  </section>;
}
