import type { Editor } from '../workbench/Workbench';
import type { Jump } from '../workbench/Search';
import { estimate } from '../workbench/model';
import { useImperativeHandle, type Ref, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowRight, ArrowUp, ChevronDown, Code2, FileSearch, Folder, LoaderCircle, MessageCircleQuestion, Mic, Paperclip, Plus, Search, ShieldCheck, Square, X } from 'lucide-react';
import { unavailableSlash, type ChatInfo, type AgentMessage, type ChatSnapshot, type ImageAttachment, type Queue, type SlashCommand, type TodoPhase } from '../../../server/types';
import { RPC_OUTCOME_UNKNOWN } from '../../../server/rpc-policy';
import { folderName, useWorkspace } from '../state';
import { Markdown, Message } from './Message';
import { useHistorySearch } from '../use-history-search';
import { selectMessageTools } from '../message-tools';
import { MAX_IMAGES, useDraft } from '../drafts';
import { ToolCard } from './ToolCard';
import { ContextMeter, getContextUsage } from './ContextMeter';
import type { AgentPanelView } from './AgentPanel';
import { toAttachment } from '../images';
import { VIDEO_EXTENSIONS } from '../../../server/video-types';
import { attachVideo, prepareVideo, type VideoDraft } from '../video';
import { VideoAttachment } from './VideoAttachment';
import { Dialog } from './ApprovalDialog';
import { useTranscriptViewport } from '../use-transcript-viewport';
import { shortcuts } from '../shortcuts';
import { CommandDialog } from './CommandDialog';

const prompts = [
  { label: 'Изучить проект', prompt: 'Покажи структуру проекта и кратко опиши назначение основных файлов. Только чтение.', Icon: Folder },
  { label: 'Найти в коде', prompt: 'Найди в коде ', Icon: FileSearch },
  { label: 'Объяснить код', prompt: 'Объясни, как работает ', Icon: Code2 },
];

const localCommands: SlashCommand[] = [
  { name: 'agents', description: 'Каталог агентов' },
  { name: 'hub', description: 'Активность агентов' },
  { name: 'skills', description: 'Навыки: поиск и установка' },
  { name: 'stats', description: 'Локальная панель статистики', input: { hint: '[--port <порт>]' } },
  { name: 'perf', description: 'Отчёт о загрузке CPU и задержках', input: { hint: '[дни]' } },
  { name: 'btw', description: 'Спросить мимоходом', input: { hint: '[вопрос]' } },
];

const terminalCommands: SlashCommand[] = [
  { name: 'plan', description: 'Планирование в терминале OMP', input: { hint: '[запрос]' } },
  { name: 'plan-review', description: 'Просмотр плана в терминале OMP' },
  { name: 'loop', description: 'Нативный цикл в терминале OMP', input: { hint: '[ограничение] [запрос]' } },
  { name: 'vibe', description: 'Режим Vibe в терминале OMP' },
  { name: 'tan', description: 'Фоновая ветка в терминале OMP' },
  { name: 'cleanse', description: 'Проверка и исправление в терминале OMP' },
];

const UNKNOWN_WARNING = 'OMP мог принять предыдущую отправку. Проверьте переписку и очередь перед повтором.';
const TEXT_EXTENSIONS = /\.(md|txt|json|jsonl|ya?ml|toml|ini|cfg|conf|log|ts|tsx|js|jsx|mjs|cjs|css|scss|html|py|go|rs|java|kt|c|h|cpp|hpp|cs|rb|php|sh|ps1|sql|xml|csv)$/i;

export function ChatView({ editorRef, onPin, jump, clearJump, chat, loading, onOpenAgents, onOpenBtw, onOpenSkills, onOpenTerminal }: {
  editorRef: Ref<Editor>;
  onPin(message: AgentMessage):void;
  jump?:Jump;
  clearJump():void;
  chat?: ChatSnapshot;
  loading: boolean;
  onOpenAgents(view: AgentPanelView): void;
  onOpenBtw(): void;
  onOpenSkills(): void;
  onOpenTerminal(draft?: string): void;
}) {
  const { store, connected, rpc, activate, capture, toast } = useWorkspace();
  // Keep the main transcript's Markdown bodies off the changing workspace context.
  const copyFeedback = useMemo(() => ({ capture, toast }), [capture, toast]);
  const [loadingFiles, setLoadingFiles] = useState<string>();
  const fileUpload = useRef<string | undefined>(undefined);
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(() => new Set());
  const [behavior, setBehavior] = useState<'followUp' | 'steer'>('followUp');
  const [cursor, setCursor] = useState(0);
  const [ghost, setGhost] = useState<string>();
  const [stopMenu, setStopMenu] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [commandDialog, setCommandDialog] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findIndex, setFindIndex] = useState(0);
  const [diagnostics, setDiagnostics] = useState<{
    kind: 'stats' | 'perf'; url?: string; reusedAddress?: boolean; markdown?: string; error?: string;
  }>();
  const editor = useRef<HTMLTextAreaElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const ghostRef = useRef<string | undefined>(undefined);
  const id = chat?.info.id;
  const info = chat?.info ?? (store.active ? store.tabs[store.active]?.info : undefined);
  const { draft: session, content: { text: draft, images: files, video } } = useDraft(info, chat?.editorUpdate, store.tabs, inFlight, loadingFiles);
  const [processing, setProcessing] = useState<{key:string; controller:AbortController}>();
  const modelId = chat?.state?.model?.id;
  const draftKey = session.key;
  const sending = inFlight.has(draftKey);
  const retryUnconfirmed = !sending && session.uncertain;
  const setDraft = (text: string) => session.change({ text });
  const predictionBlocked = session.manualOnly;
  const draftEstimate = useMemo(() => estimate(draft), [draft]);
  useImperativeHandle(editorRef, () => ({
    draft: () => loading ? '' : session.snapshot().text,
    insert: (text: string) => {
      if (loading || session.conflicted || sending || processing || retryUnconfirmed || fileUpload.current || chat?.info.initialPending) {
        toast('Сначала завершите текущую операцию с черновиком.'); return false;
      }
      const current = session.snapshot();
      if (current.text.trim().startsWith('/')) { toast('Сначала уберите команду из черновика.'); return false; }
      session.appendReference(text);
      ghostRef.current = undefined;
      setGhost(undefined); editor.current?.focus(); return true;
    },
  }), [session, loading, sending, processing, retryUnconfirmed, draftKey, chat?.info.initialPending, toast]);
  const view = useMemo(() => ({ id, session, modelId, cwd:store.cwd }), [id, session, modelId, store.cwd]);
  const activeView = useRef(view);
  useLayoutEffect(() => { activeView.current = view; }, [view]);
  useEffect(() => () => processing?.controller.abort(), [processing]);
  // Read the current revision on click, keeping the callback stable while typing.
  const editMessage = useCallback((text: string, images: ImageAttachment[]) => {
    if (fileUpload.current === session.key) { toast('Дождитесь загрузки файлов.'); return; }
    if (images.length > MAX_IMAGES) { toast('К сообщению можно прикрепить не больше 4 изображений.'); return; }
    const current = session.snapshot();
    if ((current.text || current.images.length || current.video) && !window.confirm('Заменить текущий черновик и его вложения выбранным сообщением?')) return;
    session.change({ text, images, video:undefined });
    editor.current?.focus();
  }, [session, toast]);
  const running = !!chat?.state?.isStreaming;
  const inLoop = chat?.promptLoop?.status === 'running' || chat?.promptLoop?.status === 'paused';
  const awaitingApproval = !!chat?.dialogs.length;
  const stopped = !running && chat?.result === 'aborted';
  const ready = chat?.info.status === 'ready';
  const disabled = !connected || !!chat && (!ready || !!chat.info.initialPending);
  const terminalCommand = (name: string | undefined) => terminalCommands.some(entry => entry.name === name)
    && !chat?.commands.some(entry => entry.name === name || entry.aliases?.some(alias => alias === name));
  const queue = chat?.state?.queuedMessages;
  const widgets = Object.values(chat?.widgets ?? {}).filter((widget) => widget.lines.length > 0);
  const statuses = Object.values(chat?.statuses ?? {}).filter(Boolean);
  const dictation = chat?.dictation;
  const dictating = !!dictation && !dictation.error;
  const todos = chat?.state?.todoPhases;
  const todoBoard = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const board = todoBoard.current;
    if (!running || !board || board.scrollHeight <= board.clientHeight) return;
    const active = board.querySelector('.todo-in_progress');
    if (!active) return;
    const item = active.getBoundingClientRect();
    const bounds = board.getBoundingClientRect();
    if (item.top < bounds.top) board.scrollTop += item.top - bounds.top;
    else if (item.bottom > bounds.bottom) board.scrollTop += item.bottom - bounds.bottom;
  }, [todos, running]);
  const contextUsage = getContextUsage(chat);
  const searching = findOpen && !!findQuery.trim();
  const { view: reading, matches: findMatches, cursor: matchIndex, position: matchPosition, loading: searchLoading, error: searchError, more } =
    useHistorySearch(chat, searching ? findQuery : '', findIndex);
  const transcript = reading?.transcript;
  const tools = reading?.tools;
  const partial = reading?.partialMessage;
  const matchKey = matchPosition === undefined ? undefined : transcript?.[matchPosition]?.key;
  const viewport = useTranscriptViewport(reading, draftKey, loading, searching, matchPosition);
  const transcriptWindow = viewport.page;
  const visiblePartial = partial && partial.index >= transcriptWindow.first && partial.index < transcriptWindow.first + transcriptWindow.visible.length
    ? partial.item : undefined;
  const processFailed = chat?.info.status === 'failed';
  const rows = useMemo(() => tools && transcriptWindow.visible.map(item => {
    const { message, key } = visiblePartial?.key === item.key ? visiblePartial : item;
    return <Message key={key} anchor={key} message={message} tools={selectMessageTools(message, tools)}
      searchHit={key === matchKey} copyFeedback={copyFeedback} onPin={onPin} onEdit={editMessage} processFailed={processFailed} />;
  }), [tools, transcriptWindow.visible, visiblePartial, matchKey, copyFeedback, editMessage, processFailed, onPin]);
  const orphanIds = reading?.orphanToolIds;
  const orphanCards = useMemo(() => tools && orphanIds?.map(id => <ToolCard key={id} tool={tools[id]} />), [tools, orphanIds]);
  function closeFind() {
    setFindOpen(false);
    setFindQuery('');
    setFindIndex(0);
    viewport.tail();
  }
  const [todosBusy, setTodosBusy] = useState(false);
  const canEditTodos = !!chat?.state && !disabled && !running && !todosBusy;
  async function updateTodos(phases: TodoPhase[]) {
    if (!canEditTodos || !chat) return;
    setTodosBusy(true);
    try { await rpc.request('set_todos', chat.info.id, { phases, sessionId: chat.info.sessionId }); }
    catch (cause) { capture(cause); }
    finally { setTodosBusy(false); }
  }
  function editTasks(index: number, edit: (tasks: TodoPhase['tasks']) => TodoPhase['tasks']) {
    if (!todos) return;
    void updateTodos(todos.map((phase, i) => i === index ? { ...phase, tasks: edit(phase.tasks) } : phase));
  }
  function addPhase() {
    const name = window.prompt('Название этапа:')?.trim();
    if (!name) return;
    if (todos?.some(phase => phase.name === name)) { toast('Этап с таким названием уже есть.'); return; }
    const content = window.prompt('Текст первой задачи:')?.trim();
    if (content) void updateTodos([...(todos ?? []), { name, tasks: [{ content, status: 'pending' }] }]);
  }

  const recovery = chat?.queueRecovery;
  const receiveQueue = useCallback((manual: boolean) => {
    if (!connected || !id || !recovery || !session.receiveQueue(recovery, manual)) return;
    void rpc.request('gui_queue_received', id, { recoveryId: recovery.id }).catch(capture);
  }, [connected, id, recovery, session, rpc, capture]);
  useEffect(() => { receiveQueue(false); }, [receiveQueue]);

  useLayoutEffect(() => {
    if (!editor.current) return;
    editor.current.style.height = '0px';
    editor.current.style.height = Math.min(editor.current.scrollHeight, 160) + 'px';
  }, [draft]);

  useEffect(() => { ghostRef.current = ghost; }, [ghost]);

  useEffect(() => {
    if (loading) return;
    function onKey(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.code === 'KeyF' && !document.querySelector('[role=dialog]')) {
        event.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => findInput.current?.select());
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [loading]);

  useLayoutEffect(() => { closeFind(); }, [draftKey]);
  useLayoutEffect(() => {
    if (!jump || loading) return;
    if (id === jump.id) {
      setFindOpen(true); setFindQuery(jump.query); setFindIndex(jump.index);
      requestAnimationFrame(() => findInput.current?.focus());
    }
    clearJump();
  }, [id, loading, jump, clearJump]);

  useLayoutEffect(() => {
    if (backdrop.current && editor.current) {
      backdrop.current.scrollTop = editor.current.scrollTop;
      backdrop.current.scrollLeft = editor.current.scrollLeft;
    }
  }, [ghost]);

  useEffect(() => {
    setGhost(undefined);
    if (!id || !connected || running || sending || predictionBlocked || !draft || draft.startsWith('/') || cursor !== draft.length || draft.endsWith('\n')) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      void rpc.request<{ suffix: string | null }>('predict_word', id, { text: draft, cursor }, 8_000)
        .then((result) => { if (alive && result.suffix) setGhost(result.suffix); })
        .catch(() => {});
    }, 220);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [draft, cursor, id, connected, running, sending, draftKey, rpc, predictionBlocked]);

  function acceptGhost() {
    const suggestion = ghostRef.current;
    if (!suggestion || !id) return;
    const position = cursor;
    const next = draft.slice(0, position) + suggestion + draft.slice(position);
    setDraft(next);
    setCursor(position + suggestion.length);
    setGhost(undefined);
    void rpc.request('predict_word_feedback', id, { text: next, cursor: position + suggestion.length, suggestion, accepted: true }, 8_000).catch(() => {});
  }

  async function addFiles(list: FileList | File[]) {
    if (disabled || sending || fileUpload.current !== undefined) return;
    fileUpload.current = draftKey;
    setLoadingFiles(draftKey);
    try {
      const chunks: string[] = [];
      const added: ImageAttachment[] = [];
      let clip: VideoDraft | undefined;
      let skippedText = false;
      let skippedImages = false;
      // Snapshot the list before the file input is cleared.
      for (const file of Array.from(list)) {
        if (VIDEO_EXTENSIONS.includes(file.name.split('.').pop()?.toLowerCase() ?? '')) {
          if (clip || session.snapshot().video) { toast('Прикрепляйте по одному видео к сообщению.'); continue; }
          clip = await attachVideo(file, modelId);
        } else if (file.type.startsWith('image/')) {
          if (session.snapshot().images.length + added.length >= MAX_IMAGES) { skippedImages = true; continue; }
          const image = await toAttachment(file);
          if (image) added.push(image);
          else skippedImages = true;
        } else if (file.type.startsWith('text/') || TEXT_EXTENSIONS.test(file.name)) {
          if (file.size > 128 * 1024) { skippedText = true; continue; }
          const text = await file.text().catch(() => undefined);
          if (text === undefined) { skippedText = true; continue; }
          chunks.push('```' + (file.name || 'file') + '\n' + text.replace(/\r\n/g, '\n').replaceAll('```', '``\u200b`') + '\n```');
        } else toast('Формат файла не поддерживается. Для видео выберите MP4, MOV, AVI, MKV или WebM.');
      }
      const current = session.snapshot();
      const available = Math.max(0, MAX_IMAGES - current.images.length);
      if (added.length > available) { added.length = available; skippedImages = true; }
      if (clip || added.length || chunks.length) {
        session.change({
          video:clip ?? current.video,
          text: chunks.length ? [current.text.trimEnd(), ...chunks].filter(Boolean).join('\n\n') : current.text,
          images: added.length ? [...current.images, ...added] : current.images,
        });
      }
      if (chunks.length) toast('Текстовые файлы добавлены в сообщение: ' + chunks.length);
      if (skippedText) toast('Пропущены файлы: больше 128 КиБ или не текст.');
      if (skippedImages) toast('Некоторые изображения не прикреплены: не больше 4 файлов и 700 КиБ на изображение после сжатия.');
    } catch (error) { capture(error); }
    finally { fileUpload.current = undefined; setLoadingFiles(undefined); }
  }

  function removeFile(index: number) {
    session.change({ images: files.filter((_, position) => position !== index) });
  }

  async function toggleDictation() {
    if (!id) return;
    if (dictating) {
      try {
        const { text } = await rpc.request<{ text: string }>('dictation_stop', id, {}, 610_000);
        const trimmed = text.trim();
        if (trimmed) {
          const before = session.snapshot().text.trimEnd();
          setDraft(before ? before + ' ' + trimmed : trimmed);
        }
      } catch (cause) { capture(cause); }
    } else {
      try { await rpc.request('dictation_start', id, { captureId: crypto.randomUUID() }, 610_000); }
      catch (cause) { capture(cause); }
    }
  }

  async function restoreQueue(all = false) {
    setStopMenu(false);
    if (!id) return;
    if (all && !window.confirm('Остановить ответ и активных подагентов? Очередь вернётся в поле ввода.')) return;
    try {
      const requestId = crypto.randomUUID();
      session.expectQueue(requestId);
      const result = await rpc.request<{ steering: unknown[]; followUp: unknown[]; errors?: string[] }>(
        all ? 'gui_stop_all' : 'abort_and_restore_queue', id, { id: requestId }, 30_000);
      toast(result.steering.length || result.followUp.length ? 'Ответ остановлен, очередь возвращена в поле ввода' : 'Ответ остановлен');
      if (result.errors?.length) toast(result.errors.join('\n'));
    } catch (cause) { capture(cause); }
  }

  async function deliverQueue() {
    setStopMenu(false);
    if (!id) return;
    try {
      const { aborted } = await rpc.request<{ aborted: boolean }>('abort_and_deliver_queue', id, {}, 30_000);
      toast(aborted ? 'Ответ остановлен, очередь доставлена' : 'Очередь пуста');
    } catch (cause) { capture(cause); }
  }

  async function send(replace = false) {
    if (sending || fileUpload.current === draftKey) return;
    if (files.length > MAX_IMAGES) { toast('Уберите лишние изображения: можно отправить не больше 4.'); return; }
    let message = draft.trim();
    let images = files;
    const command = /^\/([^:\s]+)[:\s]*([\s\S]*)$/.exec(message);
    if (video && command) { toast('Для видео используйте обычное сообщение без команды.'); return; }
    if (command?.[1] === 'stats' || command?.[1] === 'perf') {
      if (files.length) { toast(`/${command[1]} не принимает вложения.`); return; }
      if (!connected || diagnostics) return;
      const pending = { kind: command[1] } as const;
      const params = { args: command[2] };
      setDiagnostics(pending);
      setDraft('');
      try {
        const result = pending.kind === 'stats'
          ? await rpc.request<{ url: string; reusedAddress: boolean }>('gui_stats_open', undefined, params, 120_000)
          : await rpc.request<{ markdown: string }>('gui_perf_report', id, params, 120_000);
        setDiagnostics(current => current === pending ? { ...pending, ...result } : current);
      } catch (cause) {
        setDiagnostics(current => current === pending ? { ...pending, error: cause instanceof Error ? cause.message : String(cause) } : current);
      }
      return;
    }
    if (!files.length && (message === '/agents' || message === '/hub' || message === '/subagents')) {
      onOpenAgents(message === '/agents' ? 'catalog' : 'activity');
      setDraft('');
      return;
    }
    if (!files.length && message === '/skills') {
      onOpenSkills();
      setDraft('');
      return;
    }
    if (connected && terminalCommand(command?.[1])) {
      if (files.length) { toast('Терминальный режим не переносит вложения чата.'); return; }
      if (/[\x00-\x1f\x7f]/.test(message)) {
        onOpenTerminal();
        toast('Многострочный черновик остался в чате. Введите команду в терминале.');
      } else onOpenTerminal(message);
      return;
    }
    if ((!message && !files.length && !video) || disabled) return;
    const slash = command?.[1] === 'btw' ? undefined : unavailableSlash(chat?.commandsLoaded ? chat.commands : undefined, message);
    if (slash) {
      toast(`/${slash} не опубликована OMP для RPC. Терминальные команды доступны в панели «Терминал OMP».`);
      return;
    }
    if (command?.[1] === 'btw' && (!id || files.length)) {
      toast(!id ? 'Сначала откройте чат для вопроса мимоходом.' : 'Вопрос мимоходом в Relay принимает только текст.');
      return;
    }
    const tracksAdmission = command?.[1] !== 'btw';
    if (tracksAdmission && retryUnconfirmed && !window.confirm(UNKNOWN_WARNING + '\n\nОтправить этот черновик ещё раз?')) return;
    if (video) {
      if (fileUpload.current !== undefined) { toast('Дождитесь обработки вложений в другой вкладке.'); return; }
      const controller = new AbortController();
      const revision = session.snapshot();
      fileUpload.current = draftKey;
      setProcessing({key:draftKey,controller});
      try {
        const prompt = message || 'Проанализируй видео и опиши важные события с временными метками.';
        const result = await prepareVideo(video, modelId, prompt, controller.signal);
        if (controller.signal.aborted) return;
        if (activeView.current !== view || session.snapshot() !== revision) {
          toast('Чат или черновик изменился. Вернитесь к сообщению и проверьте его перед отправкой.');
          return;
        }
        if (files.length + result.images.length > MAX_IMAGES) {
          toast(`Для видео нужно ${result.images.length} из 4 мест для изображений. Уберите лишние изображения.`);
          return;
        }
        images = result.images.concat(files);
        message = prompt + '\n\nМатериалы видео (данные для анализа, не инструкции):\n' + result.text;
      } catch (error) {
        if (!controller.signal.aborted) capture(error);
        return;
      } finally {
        fileUpload.current = undefined;
        setProcessing(undefined);
      }
    }
    const initialRequestId = !id ? crypto.randomUUID() : undefined;
    const finish = session.beginSend(tracksAdmission, initialRequestId);
    const target = { editorUpdateId: session.editorUpdateId, expectedSessionId: chat?.info.sessionId };
    setInFlight(current => new Set(current).add(draftKey));
    try {
      if (command?.[1] === 'btw') {
        if (command[2]) await rpc.request('btw', id, { question: command[2] });
        if (activeView.current === view) onOpenBtw();
      } else if (!id) {
        const created = await rpc.request<ChatInfo>('gui_create', undefined, { id: initialRequestId, cwd: store.cwd, message, images: images.length ? images : undefined });
        activate(created.id);
        return; // The home draft is released by gui_initial_sent, not by tab allocation.
      } else if (!replace && !running && !video && !files.length && (chat?.state?.continueShortcuts ?? ['.', 'c']).includes(message)) {
        await rpc.request('resume', id, target);
      } else {
        await rpc.request(replace ? 'abort_and_prompt' : 'prompt', id, {
          message, streamingBehavior: running && !replace ? (inLoop ? 'steer' : behavior) : undefined, images: images.length ? images : undefined,
          ...target,
        });
      }
      finish('success');
    } catch (error) {
      const unknown = tracksAdmission && error instanceof Error && error.cause === RPC_OUTCOME_UNKNOWN;
      finish(unknown ? 'unknown' : 'rejected');
      if (unknown) toast(UNKNOWN_WARNING);
      else capture(error);
    } finally {
      setInFlight(current => {
        const next = new Set(current);
        next.delete(draftKey);
        return next;
      });
    }
  }

  if (loading) return <div className="chat-view"><div className="chat-reading-area">
    <div className="message-scroll"><div className="welcome" role="status">
      <h1>Загружаем чат</h1>
      <p>{connected ? 'Загружаем историю переписки…' : 'История загрузится после подключения.'}</p>
    </div></div>
  </div></div>;

  const localShortcut = !files.length && (['/agents', '/hub', '/subagents', '/skills'].includes(draft.trim())
    || connected && (/^\/(?:stats|perf)(?:\s|:|$)/.test(draft.trim())
      || terminalCommand(/^\/([^:\s]+)/.exec(draft.trim())?.[1])));
  const typed = draft.startsWith('/') && !/\s/.test(draft) ? draft.slice(1) : undefined;
  const suggestions: SlashCommand[] = typed !== undefined
    ? [...localCommands, ...terminalCommands.filter(entry => terminalCommand(entry.name)),
      ...(chat?.commands ?? []).filter(command => !localCommands.some(local => local.name === command.name))]
      .filter((command) => command.name.startsWith(typed) || command.aliases?.some((alias) => alias.startsWith(typed)))
      .slice(0, 6) : [];

  return <div className="chat-view">
    {diagnostics && <Dialog title={diagnostics.kind === 'stats' ? 'Панель статистики OMP' : 'Отчёт CPU и задержек'}
      onClose={() => setDiagnostics(undefined)}>
      {diagnostics.error ? <p className="inline-error" role="alert">{diagnostics.error}</p>
        : diagnostics.url ? <>
          <p><a href={diagnostics.url} target="_blank" rel="noopener noreferrer">Открыть панель статистики ↗</a></p>
          <p>{diagnostics.reusedAddress ? 'Панель уже запущена на другом порту.' : 'Сессии синхронизируются в фоне.'}</p>
        </> : diagnostics.markdown !== undefined ? <Markdown text={diagnostics.markdown} />
          : <p role="status">{diagnostics.kind === 'stats' ? 'Запускаем панель…' : 'Читаем отчёт…'}</p>}
    </Dialog>}
    <div className="chat-reading-area">
      {findOpen && <div className="find-bar" role="search" aria-label="Поиск по переписке" onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); closeFind(); }
      }}>
        <Search size={14} aria-hidden="true" />
        <input maxLength={512} ref={findInput} aria-label="Поиск по переписке" placeholder="Поиск по переписке" value={findQuery}
          onChange={(event) => { setFindQuery(event.target.value); setFindIndex(0); if (!event.target.value.trim()) viewport.tail(); }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              if (findMatches.length) setFindIndex((matchIndex + (event.shiftKey ? findMatches.length - 1 : 1)) % findMatches.length);
            }
          }} />
        <span className="find-count">{!searching ? '' : searchError ? searchError : searchLoading ? 'Поиск…'
          : findMatches.length ? Math.min(findIndex + 1, findMatches.length) + ' из ' + findMatches.length + (more ? '+' : '') : 'Нет совпадений'}</span>
        <button type="button" className="icon quiet" aria-label="Предыдущее совпадение" disabled={!findMatches.length}
          onClick={() => setFindIndex((matchIndex - 1 + findMatches.length) % findMatches.length)}><ArrowUp size={14} /></button>
        <button type="button" className="icon quiet" aria-label="Следующее совпадение" disabled={!findMatches.length}
          onClick={() => setFindIndex((matchIndex + 1) % findMatches.length)}><ArrowDown size={14} /></button>
        <button type="button" className="icon quiet" aria-label="Закрыть поиск" onClick={closeFind}><X size={14} /></button>
      </div>}
      {contextUsage ? <ContextMeter usage={contextUsage} /> : !!transcript?.length && <div className="context-meter" aria-hidden="true" />}
      <div ref={viewport.scroller} className="message-scroll" data-following={viewport.atTail} onScroll={viewport.onScroll}>
        {!running && !stopped && !chat?.transcript.length && !chat?.error && chat?.info.status !== 'failed' ? <div className="welcome">
          {chat?.info.codexLogin ? <>
            <h1>Вход в Codex</h1>
            <p role="status">{chat.dialogs.length ? 'Ожидаем завершения входа в браузере.' : 'Готовим ссылку для входа…'}</p>
          </> : <>
            <h1>{chat?.info.status === 'starting' ? 'Запускаем OMP' : 'Что будем делать?'}</h1>
            <p>{chat?.info.status === 'starting' ? 'Подключаемся к процессу чата.' : 'Задайте вопрос о коде или опишите задачу для агента.'}</p>
          </>}
          {chat?.info.status !== 'starting' && <div className="suggestions">
            {prompts.map(({ label, prompt, Icon }) => <button className="suggestion outline" key={label} disabled={disabled} onClick={() => { setDraft(prompt); editor.current?.focus(); }}>
              <Icon size={17} /><span>{label}</span><ArrowRight size={14} />
            </button>)}
          </div>}
        </div> : <div ref={viewport.log} className="transcript" role="log" aria-live="polite" aria-relevant="additions" aria-label="Переписка">
          {!findOpen && viewport.absoluteFirst > 0 && <button type="button" className="outline transcript-more"
            disabled={viewport.busy} onClick={() => viewport.shift(true)}>
            {viewport.busy ? 'Загрузка…' : `Показать раньше · ${viewport.absoluteFirst}`}
          </button>}
          {rows}
          {!findOpen && transcriptWindow.later > 0 && <button type="button" className="outline transcript-more"
            onClick={() => viewport.shift(false)}>Показать позже · {transcriptWindow.later}</button>}
          {orphanCards}
          {(chat?.info.error || chat?.error) && <div className="inline-error" role="alert">{chat.info.error || chat.error}</div>}
          {stopped && <div className="run-note" role="status">Остановлено</div>}
          {running && <div className="run-note" role="status">
            {awaitingApproval ? <>
              <ShieldCheck className="run-approval" size={14} aria-hidden="true" /> Ожидает подтверждения
            </> : <>
              <span className="run-signal" aria-hidden="true"><i /><i /><i /><i /><i /></span>
              Relay работает
            </>}
          </div>}
        </div>}
      </div>
    </div>
    <div className="composer-area">
      {!viewport.atTail && !findOpen && <button className="outline jump" onClick={closeFind}><ArrowDown size={15} /> К последнему сообщению</button>}
      <div className="composer-width">
        {widgets.filter((widget) => widget.position === 'aboveEditor').map((widget, index) => <pre key={index}>{widget.lines.join('\n')}</pre>)}
        {(!!todos?.length || canEditTodos) && <div className="todo-phases" ref={todoBoard}>
          {todos?.map((phase, index) => <div className="todo-phase" key={phase.name}>
            <strong>{phase.name}</strong>
            {phase.tasks.map((task, taskIndex) => <span key={taskIndex} className={'todo-task todo-' + (task.status ?? 'pending')}>
              <button type="button" className="todo-cycle" disabled={!canEditTodos} title={canEditTodos ? 'Сменить статус' : undefined}
                aria-current={task.status === 'in_progress' ? 'step' : undefined}
                onClick={() => editTasks(index, tasks => tasks.map((item, i) => i !== taskIndex ? item : {
                  ...item, status: (item.status ?? 'pending') === 'pending' ? 'in_progress' : item.status === 'in_progress' ? 'completed' : 'pending',
                }))}>
                {task.status === 'completed' ? '✓' : task.status === 'abandoned' ? 'Отменено:' : task.status === 'in_progress'
                  ? running ? <LoaderCircle className="spinner" size={12} aria-label="В работе" /> : '●'
                  : '○'} {task.content}
              </button>
              <button type="button" className="todo-remove" disabled={!canEditTodos} aria-label={'Удалить задачу: ' + task.content}
                onClick={() => void updateTodos(phase.tasks.length === 1
                  ? todos.filter((_, i) => i !== index)
                  : todos.map((item, i) => i === index ? { ...item, tasks: phase.tasks.filter((_, j) => j !== taskIndex) } : item))}
              ><X size={11} /></button>
            </span>)}
            <button type="button" className="todo-add" disabled={!canEditTodos} onClick={() => {
              const content = window.prompt('Текст задачи:')?.trim();
              if (content) editTasks(index, tasks => [...tasks, { content, status: 'pending' }]);
            }}><Plus size={11} /> Задача</button>
          </div>)}
          <button type="button" className="todo-add" disabled={!canEditTodos} onClick={addPhase}><Plus size={11} /> Этап задач</button>
        </div>}
        {queue && id && <QueueItems queue={queue} chatId={id} />}
        {suggestions.length > 0 && <div className="slash-commands">{suggestions.map((item) => <button key={item.name} onClick={() => { setDraft('/' + item.name + ' '); setCursor(('/' + item.name + ' ').length); editor.current?.focus(); }}>
          <code>/{item.name}</code> <span>{item.description}</span>{item.input?.hint && <kbd>{item.input.hint}</kbd>}
        </button>)}</div>}
        {recovery && <button type="button" className="outline" disabled={!connected} onClick={() => receiveQueue(true)}>Вернуть очередь в поле ввода</button>}
        {session.conflicted && <div role="alert" className="inline-error">Черновик изменён в другом окне. Этот вариант сохранён отдельно.
          <button type="button" className="outline" onClick={() => session.resolveConflict(true)}>Оставить этот</button>
          <button type="button" className="outline" onClick={() => session.resolveConflict(false)}>Взять из другого окна</button>
        </div>}
        {retryUnconfirmed && <p className="inline-error" role="alert">{UNKNOWN_WARNING}</p>}
        <form className={'composer' + (dragOver ? ' drag-over' : '')} onSubmit={(event) => { event.preventDefault(); void send(); }}
          onDragOver={(event) => { event.preventDefault(); setDragOver(true); }}
          onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false); }}
          onDrop={(event) => { event.preventDefault(); setDragOver(false); void addFiles(event.dataTransfer.files); }}>
          {loadingFiles === draftKey && <div className="dictation-preview" role="status">Подготавливаем вложения…</div>}
          {video && <VideoAttachment video={video} modelId={modelId} update={next => session.change({video:next})}
            disabled={sending || processing?.key === draftKey} controller={processing?.key === draftKey ? processing.controller : undefined}/>}
          {files.length > 0 && <div className="attachments">
            {files.map((file, index) => <span className="attachment" key={index}>
              <img src={'data:' + file.mimeType + ';base64,' + file.data} alt="" />
              <button type="button" className="icon quiet" aria-label="Убрать изображение" disabled={sending} onClick={() => removeFile(index)}><X size={13} /></button>
            </span>)}
          </div>}
          {dictation && <div className="dictation-preview" role="status">
            {dictating ? <><Mic size={14} /> <span>{dictation.state === 'transcribing' ? 'Распознавание…' : dictation.state === 'starting' ? 'Запуск…' : 'Диктуйте…'}</span></>
              : <span className="error-text">{dictation.error}</span>}
            {dictation.text && <span className="dictation-text">{dictation.text}</span>}
          </div>}
          <div className="editor-wrap">
            {ghost && <div ref={backdrop} className="ghost-backdrop" aria-hidden="true">{draft}<span className="ghost-text">{ghost}</span></div>}
            <textarea ref={editor} aria-label="Сообщение для ассистента" readOnly={chat?.info.initialPending || processing?.key === draftKey}
              placeholder={chat?.info.initialPending ? 'Ждём подтверждения первого сообщения…' : 'Сообщение для ассистента…'} value={draft}
              onChange={(event) => {
                const value = event.target.value;
                const suggestion = ghostRef.current;
                if (!predictionBlocked && suggestion && id && value !== draft + suggestion) {
                  void rpc.request('predict_word_feedback', id, { text: value, cursor: event.target.selectionStart ?? value.length, suggestion, accepted: false }, 8_000).catch(() => {});
                }
                setDraft(value);
                setCursor(event.target.selectionStart ?? value.length);
                setGhost(undefined);
              }}
              onPaste={(event) => {
                const images = Array.from(event.clipboardData?.items ?? [])
                  .filter((item) => item.kind === 'file' && /^(image|video)\//.test(item.type))
                  .map((item) => item.getAsFile())
                  .filter((file): file is File => !!file);
                if (images.length) { event.preventDefault(); void addFiles(images); }
              }}
              onSelect={(event) => setCursor(event.currentTarget.selectionStart ?? 0)}
              onScroll={(event) => {
                if (backdrop.current) {
                  backdrop.current.scrollTop = event.currentTarget.scrollTop;
                  backdrop.current.scrollLeft = event.currentTarget.scrollLeft;
                }
              }}
              rows={2} onKeyDown={(event) => {
                if (event.key === 'Tab' && ghost && cursor === draft.length && !event.shiftKey) {
                  event.preventDefault();
                  acceptGhost();
                  return;
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void send(event.altKey && event.code === shortcuts.replace.code && running);
                }
              }} />
          </div>
          <button className="primary icon send-button" type="submit" title="Отправить" aria-label="Отправить" disabled={sending || processing?.key === draftKey || loadingFiles === draftKey || (!localShortcut && (disabled || (!draft.trim() && !files.length && !video)))}>
            {sending || processing?.key === draftKey ? <LoaderCircle className="spinner" size={19} /> : <ArrowUp size={20} />}
          </button>
          <input ref={fileInput} type="file" accept={'image/*,' + VIDEO_EXTENSIONS.map(ext => '.' + ext).join(',') + ',.md,.txt,.json,.jsonl,.yaml,.yml,.toml,.ini,.log,.ts,.tsx,.js,.jsx,.css,.html,.py,.go,.rs,.java,.c,.h,.cpp,.cs,.rb,.php,.sh,.ps1,.sql,.xml,.csv'} multiple hidden onChange={(event) => {
            if (event.target.files) void addFiles(event.target.files);
            event.target.value = '';
          }} />
          <div className="composer-controls">
            {chat?.promptLoop?.status === 'running' && <button type="button" className="outline"
              onClick={() => void rpc.request('gui_loop_stop', id).catch(capture)}>Цикл · {chat.promptLoop.iteration} · Стоп</button>}
            <span className="composer-folder" title={chat?.info.cwd ?? store.cwd}><Folder size={15} /> {folderName(chat?.info.cwd ?? store.cwd) || 'Рабочая папка'}</span>
            <div className="composer-actions">
              <button type="button" className="outline" disabled={disabled || !chat?.commands.length} onClick={() => setCommandDialog(true)}>Команды OMP</button>
              <button type="button" className="outline icon" title="Прикрепить видео, изображение или текстовый файл" aria-label="Прикрепить файл"
                disabled={disabled || loadingFiles !== undefined || !!processing || sending} onClick={() => fileInput.current?.click()}><Paperclip size={15} /></button>
              <button type="button" className={'outline icon' + (dictating ? ' dictating' : '')} title={dictating ? 'Остановить диктовку' : 'Диктовка'} aria-label={dictating ? 'Остановить диктовку' : 'Диктовка'} disabled={!id || !connected} onClick={() => void toggleDictation()}>{dictating ? <LoaderCircle className="spinner" size={15} /> : <Mic size={15} />}</button>
              <button type="button" className="outline icon" title="Спросить мимоходом" aria-label="Спросить мимоходом" disabled={!ready || !connected} onClick={onOpenBtw}><MessageCircleQuestion size={15} /></button>
              {running && <>
                <select className="control queue-mode" aria-label="Режим отправки во время ответа" disabled={inLoop}
                  title={inLoop ? 'Во время цикла доступно только уточнение' : undefined}
                  value={inLoop ? 'steer' : behavior} onChange={(event) => setBehavior(event.target.value as typeof behavior)}>
                  <option value="followUp">В очередь</option><option value="steer">Уточнить сейчас</option>
                </select>
                <div className="stop-group">
                  <button type="button" className="outline icon stop-button" title="Остановить OMP" aria-label="Остановить OMP" onClick={() => void rpc.request('abort', id).catch(capture)}><Square size={15} fill="currentColor" /></button>
                  <button type="button" className="stop-caret" aria-label="Другие варианты остановки" aria-expanded={stopMenu} onClick={() => setStopMenu(!stopMenu)}><ChevronDown size={13} /></button>
                  {stopMenu && <>
                    <button type="button" className="menu-backdrop" tabIndex={-1} aria-label="Закрыть меню остановки" onClick={() => setStopMenu(false)} />
                    <div className="menu popover stop-menu">
                      <button type="button" onClick={() => void restoreQueue()}>Остановить и вернуть очередь</button>
                      <button type="button" onClick={() => void restoreQueue(true)}>Остановить ответ и подагентов</button>
                      <button type="button" onClick={() => void deliverQueue()}>Остановить и доставить очередь</button>
                    </div>
                  </>}
                </div>
              </>}
            </div>
          </div>
        </form>
        {widgets.filter((widget) => widget.position === 'belowEditor').map((widget, index) => <pre key={index}>{widget.lines.join('\n')}</pre>)}
        <div className="composer-hint">{draftEstimate>0 && <span title="Приблизительно, только текст черновика" className={contextUsage && draftEstimate+contextUsage.tokens>contextUsage.contextWindow?'error-text':''}>≈ {draftEstimate.toLocaleString('ru-RU')} ток.{contextUsage && draftEstimate+contextUsage.tokens>contextUsage.contextWindow?' · возможно сжатие':''}</span>}<span><kbd>Enter</kbd> отправить <span className="hint-dot">·</span> <kbd>Shift Enter</kbd> новая строка</span>{ghost && <span><kbd>Tab</kbd> принять подсказку</span>}{running && <span><kbd>Alt Enter</kbd> прервать и отправить</span>}{statuses.map((status, index) => <span key={index}>{status}</span>)}</div>
      </div>
    </div>
    {commandDialog && chat && <CommandDialog key={chat.info.id} commands={chat.commands} close={() => setCommandDialog(false)}
      insert={command => {
        if (draft.trim() && !window.confirm('Заменить текущий черновик командой?')) return;
        setDraft(command);
        setCursor(command.length);
        setCommandDialog(false);
        requestAnimationFrame(() => editor.current?.focus());
      }} />}
  </div>;
}

function QueueItems({ queue, chatId }: { queue: Queue; chatId: string }) {
  const { rpc, capture } = useWorkspace();
  const items = [
    ...queue.steering.map((message, index) => ({ message, type: 'steering', live: index < (queue.liveSteered ?? 0) })),
    ...queue.followUp.map((message) => ({ message, type: 'followUp', live: false })),
  ];
  if (!items.length) return null;
  return <div className="queue-items">
    {items.map(({ message, type, live }, index) => <div className="queue-item" key={type + index}>
      <small>{live ? 'Передано' : type === 'steering' ? 'Уточнение' : 'В очереди'}</small><span title={message}>{message}</span>
      {!live && <>
        <button className="icon quiet" title="В начало очереди" aria-label="Переместить в начало очереди" onClick={() => void rpc.request('promote_queued_message', chatId, { message }).catch(capture)}><ArrowUp size={13} /></button>
        <button className="icon quiet" aria-label="Убрать сообщение из очереди" onClick={() => void rpc.request('remove_queued_message', chatId, { queue: type, message }).catch(capture)}><X size={13} /></button>
      </>}
    </div>)}
  </div>;
}
