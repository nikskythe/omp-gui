import { workingSets, type ResourceSample } from './process-sample';
import { canUnload, chatMetrics, hitPage, processLimit, runtimeMetrics, searchHistory } from './workbench';
import { stat, mkdtemp, rm } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { OmpProcess, errorText } from './omp-process';
import { searchJournals, deleteSession, effectiveSessionStorageIdentity, listSessions, newSessionDirectory, type IndexedSession } from './sessions';
import { RPC_OUTCOME_UNKNOWN, sessionChanges } from './rpc-policy';
import { launchArgs, launchOptionsOf, profileOf, sameLaunch } from './launch-options';
import { canDispatch, canSwitchProfile, hasWork, interruptsTurn } from './chat-policy';
import { historyPage, loadTranscript, readSessionState, tailSnapshot } from './chat-history';
import { createHash } from 'node:crypto';
import type { ChatLaunchOptions, QueueRecovery } from './types';
import type { TerminalTarget } from './terminal';
import { gitWorkspace, localArtifact, ompWorkspaceTool } from './workspace-tools';
import { createDirectory, listDirectories } from './directories';
import { ScheduledPrompts } from './scheduled-prompts';
import { PromptLoop } from './prompt-loop';
import type { ScheduledPrompt } from './types';
import { activeProfileOf, isCodexLogin, isCodexProfile, unavailableSlash, type LogoutAccount, type SessionSummary } from './types';
import { agentDirectory, codexProfiles, effectiveProfile, reserveCodexProfile } from './profile';
import { startCodexLogin, type CodexLogin } from './codex-login';
import { applyFrame, commitPartial } from './transcript';
import { MessageUpdates } from './message-updates';
import { profileAgents } from './profile-agents';
import type { AgentChanges } from './agent-settings';
import { runSkillCommand, skillActionOf, skillArgsOf } from './skills';
import { closeStats, openStats, perfReport } from './diagnostics';
import { providerUsage, hasAvailableProviderLimit } from './usage';
import { agentRun, agentsFromToolResult, readAgentEvent } from './agent-events';
import { readAgentTranscript } from './agent-history';
import { approvalModes, isActiveAgent, latestBtwTurn, type AgentMessage, type AgentRun, type AgentTranscriptPage, type ApprovalMode, type ChatInfo, type ChatSnapshot, type ChatTab, type Envelope, type Frame, type GuiHelloFrame, type GuiSnapshotFrame, type GuiTabFrame, type ImageAttachment, type Model, type PromptDraft, type SessionState, type SessionStats } from './types';

const preferredModel = { provider: 'experiential', id: 'qwen4-35b-a3b-uncensored' };
const safeCommands = new Set([
  'prompt', 'abort', 'abort_and_prompt', 'abort_and_restore_queue', 'abort_and_deliver_queue', 'resume',
  'steer', 'follow_up', 'promote_queued_message', 'remove_queued_message',
  'get_state', 'get_entries', 'get_tree', 'navigate_tree', 'branch', 'fork', 'set_label',
  'get_branch_messages', 'abort_branch_summary', 'get_last_assistant_text',
  'get_model_picker', 'get_available_models', 'set_model', 'cycle_model', 'set_thinking_level', 'cycle_thinking_level',
  'get_available_thinking_levels', 'get_available_commands', 'set_ask_dialog',
  'compact', 'get_session_stats', 'bash', 'abort_bash',
  'new_session', 'clear_context', 'set_session_name', 'switch_session', 'handoff',
  'set_fast_mode', 'set_slow_mode', 'set_steering_mode', 'set_follow_up_mode', 'set_interrupt_mode',
  'set_auto_compaction', 'set_cache_warming', 'set_auto_retry', 'abort_retry',
  'goal', 'btw', 'btw_cancel', 'get_btw_history', 'tan', 'vibe',
  'get_cleanse_checkers', 'cleanse_start', 'cleanse_cancel',
  'get_login_providers', 'login', 'get_logout_accounts', 'logout',
  'predict_word', 'predict_word_feedback',
  'dictation_start', 'dictation_stop',
  'live_start', 'live_connect', 'live_stop', 'live_mute',
  'set_todos', 'get_session_lease', 'set_event_filter', 'set_host_tools', 'set_host_uri_schemes',
]);
const refreshAfter: readonly string[] = ['goal', 'vibe', 'set_model', 'set_thinking_level', 'cycle_model', 'cycle_thinking_level', 'compact', 'bash', 'abort_bash'];
const refreshSettings: Record<string, true> = {
  set_fast_mode: true, set_slow_mode: true, set_steering_mode: true,
  set_follow_up_mode: true, set_interrupt_mode: true, set_auto_compaction: true,
  set_todos: true,
};

// Compact mode keeps lifecycle events and final snapshots, not partial output.
const compactEvents = [
  'agent_start', 'agent_end', 'message_start', 'message_end', 'tool_execution_start', 'tool_execution_end',
  'auto_compaction_start', 'auto_compaction_end', 'manual_compaction_start', 'manual_compaction_end',
  'thinking_level_changed', 'goal_updated', 'queue_update', 'todo_auto_clear', 'notice',
];
const hostTool = {
  name: 'relay_session',
  description: 'Read the ID and title of the active Relay session.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
};
const hostScheme = { scheme: 'relay-session', description: 'Read the active session metadata at relay-session://current.' };

function blank(info: ChatInfo): ChatSnapshot {
  return { info, historyId: crypto.randomUUID(), transcript: [], tools: {}, subagents: {}, dialogs: [], commands: [], statuses: {}, widgets: {} };
}

function isBalanceExhaustion(frame: Frame) {
  if (frame.type !== 'prompt_result' || frame.status !== 'error') return false;
  const error = frame.error;
  const text = typeof error === 'string' ? error : JSON.stringify(error ?? '');
  return /\b402\b|insufficient[_ -]balance|token balance exhausted|usage_limit_reached|insufficient_quota|quota_exceeded|usage limit|quota[- ](?:exceeded|exhausted)|ChatGPT rate limit exceeded/i.test(text);
}

export class ChatManager {
  private resourceSample?: Promise<ResourceSample>;
  private readonly limit = processLimit(process.env.OMP_GUI_MAX_CHATS);
  private readonly chats = new Map<string, Chat>();
  private readonly tabs = new Map<string, ChatTab>();
  private readonly downloads = new Map<string, ArrayBuffer>();
  private readonly opening = new Map<string, Promise<ChatInfo>>();
  private readonly deleting = new Set<string>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly scheduled = new ScheduledPrompts(job => this.deliverScheduled(job));
  private closing = false;

  constructor(private readonly publish: (frame: Envelope) => void, private readonly restart?: () => void) {}

  subscribe(preferred: string | null, send: (frame: GuiHelloFrame | GuiSnapshotFrame) => void) {
    const activeChatId = preferred && this.chats.has(preferred) ? preferred : this.chats.keys().next().value;
    send({
      type: 'gui_hello', cwd: process.env.OMP_WORKSPACE ?? process.cwd(), tabs: Array.from(this.tabs.values()),
      activeChatId, restartable: this.restart !== undefined,
    });
    if (activeChatId) this.sendSnapshot(activeChatId, send);
  }

  sendSnapshot(chatId: string | undefined, send: (frame: GuiSnapshotFrame) => void) {
    const chat = chatId && this.chats.get(chatId);
    if (!chat) throw new Error('Чат не найден.');
    chat.flushUpdates();
    send({ type: 'gui_snapshot', chatId: chat.id, snapshot: tailSnapshot(chat.snapshot) });
    chat.rehydrate();
  }

  private publishChat(frame: Envelope) {
    const chat = frame.chatId && this.chats.get(frame.chatId);
    if (!chat) return;
    this.publishTab(chat.snapshot, frame);
    this.publish(frame);
  }

  private publishTab(snapshot: ChatSnapshot, frame?: Envelope) {
    const { info } = snapshot;
    const previous = this.tabs.get(info.id);
    const streaming = snapshot.state?.isStreaming === true;
    const compacting = snapshot.state?.isCompacting === true;
    const waiting = snapshot.dialogs.length > 0;
    const automationActive = snapshot.promptLoop?.status === 'running' || snapshot.promptLoop?.status === 'paused' ||
      snapshot.cleanse?.status === 'running';
    const hasActiveAgents = !previous || frame?.type === 'gui_snapshot' ||
      frame?.type === 'gui_agent_update' || frame?.type === 'gui_agents_snapshot'
      ? Object.values(snapshot.subagents).some(isActiveAgent) : previous.hasActiveAgents;
    let title = info.title || previous?.title;
    if (!info.title && (!previous || previous.info.title || frame?.type === 'gui_snapshot' ||
      ((frame?.type === 'message_start' || frame?.type === 'message_end' || frame?.type === 'message_update') &&
        (frame.message as AgentMessage | undefined)?.role === 'user'))) {
      const content = snapshot.transcript.find(item => item.message.role === 'user')?.message.content;
      const text = typeof content === 'string' ? content : content?.find(block => block.type === 'text')?.text;
      title = text?.trim().replace(/\s+/g, ' ').slice(0, 90);
    }
    const activeProfile = activeProfileOf(info);
    title ||= isCodexProfile(activeProfile) ? activeProfile : 'Новый чат';
    if (previous?.info === info && previous.title === title && previous.streaming === streaming &&
      previous.compacting === compacting && previous.waiting === waiting && previous.hasActiveAgents === hasActiveAgents &&
      previous.automationActive === automationActive) return;
    const inWorkspaceHistory = previous
      ? previous.inWorkspaceHistory
      : effectiveSessionStorageIdentity(info.profile) === effectiveSessionStorageIdentity();
    const tab: ChatTab = { info, title, streaming, compacting, waiting, hasActiveAgents, automationActive, inWorkspaceHistory };
    this.tabs.set(info.id, tab);
    this.publish({ type: 'gui_tab', chatId: info.id, tab } satisfies GuiTabFrame);
  }

  /** Native terminal panels reuse only the chat's workspace and validated launch options, never its session. */
  terminalTarget(chatId: string | null): TerminalTarget {
    if (this.closing) throw new Error('Relay завершает работу.');
    if (!chatId) return { cwd: resolve(process.env.OMP_WORKSPACE ?? process.cwd()), launch: {} };
    const chat = this.chats.get(chatId);
    if (!chat) throw new Error('Чат не найден.');
    return { cwd: chat.snapshot.info.cwd, launch: chat.launch };
  }

  private async sampleChatProcesses(): Promise<ResourceSample> {
    const live = Array.from(this.chats.values(), chat => ({ chat, pid: chat.samplePid }));
    const usage = await workingSets(live.flatMap(row => row.pid ? [row.pid] : []));
    const result: ResourceSample = { at: Date.now(), chats: {} };
    for (const { chat, pid } of live) {
      const sample = pid && usage.get(pid);
      if (sample && chat.samplePid === pid && this.chats.get(chat.id) === chat) result.chats[chat.id] = sample;
    }
    return result;
  }

  canUnload(chatId: string, sessionId: unknown) {
    const chat = this.chats.get(chatId);
    return !!chat && chat.snapshot.info.sessionId === sessionId && chat.canUnload();
  }

  async handle(frame: Envelope) {
    if (frame.chatId && frame.expectedProfile !== undefined) {
      const info = this.chats.get(frame.chatId)?.snapshot.info;
      if (!info || (activeProfileOf(info) ?? '') !== frame.expectedProfile) throw new Error('Профиль изменился. Проверьте текущий чат.');
    }
    if (frame.chatId && frame.expectedSessionId !== undefined &&
      this.chats.get(frame.chatId)?.snapshot.info.sessionId !== frame.expectedSessionId) {
      throw new Error('Сессия изменилась. Проверьте текущий чат.');
    }
    switch (frame.type) {
      case 'gui_archive_search': {
        const source = frame.chatId && this.chats.get(frame.chatId)?.snapshot.info;
        if (frame.chatId && (!source || source.sessionId !== frame.expectedSessionId || source.codexLogin)) {
          throw new Error('Проверьте текущий чат.');
        }
        return searchJournals(source ? source.profile : undefined, frame.query, frame.start, frame.project);
      }
      case 'gui_process_sample':
        return this.resourceSample ??= this.sampleChatProcesses().finally(() => { this.resourceSample = undefined; });
      case 'gui_runtime': return runtimeMetrics(Array.from(this.chats.values(), chat => chat.metrics()), this.limit);
      case 'gui_restart_relay':
        if (!this.restart) throw new Error('Перезапуск сервера недоступен в этом режиме.');
        this.restart();
        return { accepted: true };
      case 'gui_stats_open':
        return openStats(typeof frame.args === 'string' ? frame.args.trim() : '');
      case 'gui_perf_report':
        return perfReport(typeof frame.args === 'string' ? frame.args : '',
          (frame.chatId && this.chats.get(frame.chatId)?.snapshot.info.cwd) || process.env.OMP_WORKSPACE || process.cwd());
      case 'gui_codex_profiles': return codexProfiles();
      case 'gui_codex_login': {
        if (!isCodexLogin(frame.providerId)) throw new Error('Укажите способ входа Codex.');
        const source = frame.chatId ? this.chats.get(frame.chatId) : undefined;
        if (frame.chatId && !source) throw new Error('Чат не найден.');
        return this.create(source ? source.snapshot.info.cwd : frame.cwd, { codexLogin: frame.providerId });
      }
      case 'login':
        if (isCodexLogin(frame.providerId)) throw new Error('Для входа Codex откройте отдельный профиль в новой вкладке.');
        break;
      case 'gui_list_sessions': {
        const profile = profileOf(frame.profile);
        const summaries: SessionSummary[] = (await listSessions(profile)).map(({ directory, path, ...session }) => session);
        if (!profile && frame.includeCodex === true) {
          const inherited = effectiveProfile();
          for (const name of await codexProfiles()) {
            if (name === inherited) continue;
            for (const { directory, path, ...session } of await listSessions(name)) summaries.push({ ...session, profile: name });
          }
          summaries.sort((a, b) => b.updated - a.updated);
        }
        return summaries;
      }
      case 'gui_list_dir':
        return listDirectories(typeof frame.path === 'string' ? frame.path : undefined);
      case 'gui_make_dir':
        return createDirectory(typeof frame.path === 'string' ? frame.path : undefined,
          typeof frame.name === 'string' ? frame.name : undefined);
      case 'gui_delete_session': {
        if (typeof frame.sessionId !== 'string') throw new Error('Укажите сессию.');
        const id = frame.sessionId;
        const profile = profileOf(frame.profile);
        const storage = effectiveSessionStorageIdentity(profile);
        const key = JSON.stringify([storage, id]);
        if (this.opening.has(key) || this.deleting.has(key) || this.retiring.has(key) || this.findOpenSession(id, storage)) {
          throw new Error('Сначала закройте вкладку сессии.');
        }
        this.deleting.add(key);
        try { await deleteSession(id, profile); }
        finally { this.deleting.delete(key); }
        this.scheduled.removeSession(id, profile);
        this.publish({ type: 'gui_sessions_changed' });
        return;
      }
      case 'gui_agents_catalog': {
        if (!frame.chatId) return profileAgents(resolve(process.env.OMP_WORKSPACE ?? process.cwd()), undefined, {});
        const chat = this.chats.get(frame.chatId);
        if (!chat) throw new Error('Чат не найден.');
        return chat.agentCatalog();
      }
      case 'gui_agent_update': {
        if (typeof frame.name !== 'string' || !frame.name.trim()) throw new Error('Укажите агента.');
        const changes = agentChangesOf(frame.changes);
        const chat = frame.chatId ? this.chats.get(frame.chatId) : undefined;
        if (frame.chatId && !chat) throw new Error('Чат не найден.');
        const directory = chat
          ? chat.snapshot.info.cwd
          : typeof frame.cwd === 'string' && frame.cwd.trim()
            ? resolve(frame.cwd.trim())
            : resolve(process.env.OMP_WORKSPACE ?? process.cwd());
        await profileAgents(directory, chat?.launch.profile, { name: frame.name.trim(), changes });
        return chat ? chat.agentCatalog() : profileAgents(directory, undefined, {});
      }
      case 'gui_skill_run': {
        const action = skillActionOf(frame.action);
        const args = skillArgsOf(frame.args);
        const chat = frame.chatId ? this.chats.get(frame.chatId) : undefined;
        if (frame.chatId && !chat) throw new Error('Чат не найден.');
        const directory = chat
          ? chat.snapshot.info.cwd
          : typeof frame.cwd === 'string' && frame.cwd.trim()
            ? resolve(frame.cwd.trim())
            : resolve(process.env.OMP_WORKSPACE ?? process.cwd());
        return runSkillCommand({ action, args, global: frame.global === true, cwd: directory, profile: chat?.launch.profile });
      }
      case 'gui_create': return this.create(frame.cwd, {
        initialPrompt: typeof frame.message === 'string'
          ? { message: frame.message, images: Array.isArray(frame.images) ? frame.images as ImageAttachment[] : undefined } : undefined,
        launch: launchOptionsOf(frame.launch), requestId: frame.id,
      });
      case 'gui_open': {
        if (typeof frame.sessionId !== 'string') throw new Error('Укажите сессию.');
        return this.openStored(frame.sessionId, profileOf(frame.profile), undefined, frame.restore === true);
      }
    }
    const chat = frame.chatId && this.chats.get(frame.chatId);
    if (!chat) throw new Error('Чат не найден.');
    switch (frame.type) {
      case 'gui_close': {
        const { info, queueRecovery } = chat.snapshot;
        if (info.initialPending && frame.confirmed !== true) throw new Error('Первый запрос ещё не принят OMP. Подтвердите закрытие чата.');
        if (chat.restoringQueue || queueRecovery) throw new Error('Сначала верните очередь в поле ввода.');
        const key = JSON.stringify([effectiveSessionStorageIdentity(info.profile), info.sessionId]);
        this.chats.delete(chat.id);
        this.tabs.delete(chat.id);
        const closed = chat.close().finally(() => this.retiring.delete(key));
        this.retiring.set(key, closed);
        this.publish({ type: 'gui_closed', chatId: chat.id });
        return closed;
      }
      case 'gui_job': {
        const source = typeof frame.source === 'string' && this.chats.get(frame.source);
        const info = chat.snapshot.info;
        if (!source || source.snapshot.info.sessionId !== frame.sourceSession || source.snapshot.info.cwd !== info.cwd ||
          frame.expectedSessionId !== info.sessionId || frame.expectedProfile === undefined ||
          (activeProfileOf(source.snapshot.info) ?? '') !== frame.expectedProfile || source.snapshot.info.storageId !== info.storageId ||
          (frame.review && source.snapshot.info.sessionId === info.sessionId)) throw new Error('Проверьте проект, сессию и исполнителя.');
        if (typeof frame.message !== 'string' || frame.message.length > 32_000 || !frame.message.trim() || frame.message.trimStart().startsWith('/')) {
          throw new Error('Допустимо только текстовое задание до 32 000 знаков.');
        }
        if (!chat.canUnload() || info.approval === 'yolo') throw new Error('Выберите свободный чат с подтверждениями.');
        return chat.request({ type: 'prompt', id: frame.id, expectedSessionId: info.sessionId, message: frame.message });
      }
      case 'gui_history_search': return searchHistory(() => this.chats.get(chat.id)?.snapshot, frame);
      case 'gui_history_hit': return hitPage(chat.snapshot, frame);
      case 'gui_history_page': {
        const { before } = frame;
        if (!frame.historyId || frame.historyId !== chat.snapshot.historyId || typeof before !== 'number' ||
          !Number.isSafeInteger(before) || before <= 0 || before > chat.snapshot.transcript.length) {
          throw new Error('История изменилась. Обновите переписку.');
        }
        return historyPage(chat.snapshot, before);
      }
      case 'gui_queue_received':
        return chat.acknowledgeQueue(frame.recoveryId);
      case 'gui_restart':
        return chat.restart();
      case 'gui_switch_profile': {
        if (typeof frame.profile !== 'string' || typeof frame.expectedProfile !== 'string' || !frame.expectedSessionId) {
          throw new Error('Укажите текущую сессию и профили OMP.');
        }
        const { sessionId, profile } = chat.snapshot.info;
        if (this.scheduled.list(sessionId, profile).some(job => job.status === 'pending' || job.status === 'sending')) {
          throw new Error('Сначала дождитесь отложенных запросов или отмените их.');
        }
        return chat.switchProfile(profileOf(frame.profile));
      }
      case 'gui_approval_mode':
        if (!approvalModes.includes(frame.mode as ApprovalMode)) throw new Error('Неизвестный режим подтверждения.');
        return chat.setApprovalMode(frame.mode as ApprovalMode);
      case 'gui_export_html': {
        const data = await chat.exportHtml();
        const token = crypto.randomUUID();
        this.downloads.set(token, data);
        setTimeout(() => this.downloads.delete(token), 60_000).unref();
        return { url: '/exports/' + token };
      }
      case 'extension_ui_response':
        return chat.respond(frame);
      case 'gui_btw_inject':
        return chat.injectBtw(frame);
      case 'gui_agent_transcript':
        return chat.agentTranscript(frame);
      case 'gui_git': return chat.git(frame);
      case 'gui_local_artifact': return localArtifact(chat.snapshot, frame.name);
      case 'gui_omp_tool': return ompWorkspaceTool(frame, chat.snapshot);
      case 'gui_session_secrets': return chat.sessionSecrets(frame);
      case 'gui_agent_pause': return chat.pauseAgents(frame.paused);
      case 'gui_stop_all':
      case 'abort_and_restore_queue': return chat.restoreQueue(frame);
      case 'gui_loop_stop': return chat.stopLoop();
      case 'gui_loop_start': return chat.startLoop(frame);
      case 'gui_loop_pause': return chat.changeLoop('pause');
      case 'gui_loop_resume': return chat.changeLoop('resume');
      case 'gui_schedule_list':
      case 'gui_schedule_add':
      case 'gui_schedule_cancel':
        return this.schedule(chat, frame);
      case 'steer_subagent':
      case 'cancel_subagent':
        return chat.controlAgent(frame);
      default:
        if (!safeCommands.has(frame.type)) throw new Error('Неизвестная команда: ' + frame.type);
        return chat.request(frame);
    }
  }

  private async schedule(chat: Chat, frame: Frame) {
    const { sessionId, profile } = chat.snapshot.info;
    chat.assertSession(frame.expectedSessionId);
    let native: ScheduledPrompt[] | undefined;
    if (frame.type === 'gui_schedule_add') {
      if (chat.launch.profile !== profile) throw new Error('Для отложенного запроса вернитесь к исходному профилю чата.');
      if (chat.snapshot.native?.schedule) {
        const text = typeof frame.message === 'string' ? frame.message.trim() : '';
        if (!text || text.startsWith('/') || text.length > 32_000) throw new Error('Введите текст запроса, не команду (до 32 000 знаков).');
        native = await chat.nativeSchedule(frame.when === 'reset' ? { op: 'add', text, when: 'reset' } : { op: 'add', text, dueAt: frame.dueAt });
      } else {
        if (!chat.snapshot.state?.sessionFile || !await Bun.file(chat.snapshot.state.sessionFile).exists()) {
          throw new Error('Сначала сохраните сессию, отправив сообщение.');
        }
        chat.assertSession(sessionId);
        if (chat.launch.profile !== profile) throw new Error('Профиль изменился. Запрос не добавлен.');
        return this.scheduled.add(sessionId, chat.launch, frame.dueAt, frame.message);
      }
    } else if (frame.type === 'gui_schedule_cancel') {
      const nativeId = typeof frame.jobId === 'string' ? /^omp:(\d+)$/.exec(frame.jobId) : undefined;
      if (nativeId) native = await chat.nativeSchedule({ op: 'cancel', promptId: Number(nativeId[1]) });
      else this.scheduled.cancel(sessionId, profile, frame.jobId);
    }
    const local = this.scheduled.list(sessionId, profile);
    if (!chat.snapshot.native?.schedule) return local;
    return [...local, ...(native ?? await chat.nativeSchedule({ op: 'list' }))].sort((a, b) => a.dueAt - b.dueAt);
  }

  download(token: string) {
    const bytes = this.downloads.get(token);
    this.downloads.delete(token);
    return bytes;
  }

  private findOpenSession(id: string, storage: string) {
    for (const chat of this.chats.values()) {
      if (chat.snapshot.info.sessionId === id && effectiveSessionStorageIdentity(chat.snapshot.info.profile) === storage) return chat;
    }
  }

  private async openStored(id: string, profile?: string, launch: ChatLaunchOptions = { profile }, restore = false): Promise<ChatInfo> {
    if (this.closing) throw new Error('Relay завершает работу.');
    const storage = effectiveSessionStorageIdentity(profile);
    const key = JSON.stringify([storage, id]);
    const retiring = this.retiring.get(key);
    if (retiring) {
      await retiring;
      return this.openStored(id, profile, launch, restore);
    }
    if (this.deleting.has(key)) throw new Error('Сессия удаляется.');
    const live = this.findOpenSession(id, storage);
    if (restore && (live || this.opening.has(key))) throw new Error('Сначала закройте вкладку этой сессии.');
    if (live) return live.snapshot.info;
    let operation = this.opening.get(key);
    if (!operation) {
      operation = this.open(id, profile, launch, restore).finally(() => this.opening.delete(key));
      this.opening.set(key, operation);
    }
    return operation;
  }

  private async deliverScheduled(job: ScheduledPrompt & { launchJson: string }) {
    if (this.closing) return false;
    const launch = launchOptionsOf(JSON.parse(job.launchJson));
    if (effectiveSessionStorageIdentity(launch.profile) !== effectiveSessionStorageIdentity(job.profile ?? undefined)) {
      throw new Error('Профиль отложенного запроса не соответствует сессии.');
    }
    const info = await this.openStored(job.sessionId, job.profile ?? undefined, launch);
    const chat = this.chats.get(info.id);
    if (!chat) return false;
    if (info.status === 'failed') throw new Error(info.error ?? 'Не удалось открыть сессию.');
    if (chat.snapshot.info.sessionId !== job.sessionId) throw new Error('OMP открыл другую сессию.');
    if (effectiveProfile(chat.launch.profile) !== effectiveProfile(launch.profile) || !sameLaunch(chat.launch, launch)) {
      throw new Error('Параметры запуска сессии изменились; запрос не отправлен.');
    }
    return chat.deliverScheduled(job.message, job.sessionId);
  }

  private async open(id: string, profile: string | undefined, launch: ChatLaunchOptions, restore: boolean) {
    const session = (await listSessions(profile)).find((item) => item.id === id);
    if (!session) throw new Error('Сессия больше не найдена на диске.');
    return this.create(session.cwd, { session, launch, restore });
  }

  private async create(cwd: unknown, { session, initialPrompt, launch = {}, restore = false, requestId, codexLogin }: {
    session?: IndexedSession; initialPrompt?: PromptDraft; launch?: ChatLaunchOptions;
    restore?: boolean; requestId?: string; codexLogin?: string;
  }) {
    if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('Укажите рабочую папку.');
    const directory = resolve(cwd.trim());
    const info = await stat(directory).catch(() => undefined);
    if (!info?.isDirectory()) throw new Error('Папка не найдена: ' + directory);
    if (codexLogin) launch = { profile: await reserveCodexProfile() };
    if (this.closing) throw new Error('Relay завершает работу.');
    if (!codexLogin && this.limit && this.chats.size >= this.limit) {
      throw new Error(`Лимит чатов Relay: ${this.limit}. Закройте свободную вкладку, чтобы запустить ещё одну.`);
    }
    const id = crypto.randomUUID();
    const chat = new Chat({
      id, sessionId: session?.id ?? crypto.randomUUID(), cwd: directory,
      storageId: createHash('sha256').update(effectiveSessionStorageIdentity(launch.profile)).digest('hex'),
      initialPending: !!initialPrompt, initialRequestId: initialPrompt ? requestId : undefined,
      title: session?.title, approval: 'always-ask', status: 'starting', profile: launch.profile, codexLogin,
    }, frame => this.publishChat(frame), session?.directory, initialPrompt, launch, sessionModelOf(session?.model));
    this.chats.set(id, chat);
    this.publishTab(chat.snapshot);
    void chat.start(Boolean(session), restore);
    return chat.snapshot.info;
  }

  async close() {
    this.closing = true;
    this.scheduled.close();
    await Promise.all([closeStats(), ...this.retiring.values(), ...Array.from(this.chats.values(), chat => chat.close())]);
  }
}

interface ProfileReplacement {
  process: OmpProcess;
  model: Model;
  sessionFile?: string;
}

interface PromptRetry {
  type: 'prompt' | 'abort_and_prompt';
  params: Record<string, unknown>;
  triedProfiles?: Set<string>;
}

// Each usage probe starts an OMP process. Preserve profile order without starting the entire pool.
const CODEX_PROBE_BATCH = 3;

async function* codexProbes(candidates: string[], current: string, tried: Set<string>) {
  const start = candidates.indexOf(current) + 1;
  const batch = [];
  for (let i = 0; i < candidates.length; i++) {
    const profile = candidates[(start + i) % candidates.length];
    if (!tried.has(profile)) {
      const probe = providerUsage('openai-codex', profile, true).catch(() => undefined);
      batch.push({ profile, probe });
    }
    if (batch.length < CODEX_PROBE_BATCH && i + 1 < candidates.length) continue;
    for (const { profile, probe } of batch) yield { profile, usage: await probe };
    batch.length = 0;
  }
}

function sessionModelOf(raw?: string): Model | undefined {
  if (!raw) return;
  const separator = raw.indexOf('/');
  if (separator <= 0 || separator === raw.length - 1) return;
  return { provider: raw.slice(0, separator), id: raw.slice(separator + 1) };
}

class Chat {
  snapshot: ChatSnapshot;
  private omp?: OmpProcess;
  private login?: CodexLogin;
  private profileChange?: Promise<ChatInfo>;
  private ownerModel?: Model;
  private operation = false;
  private closing = false;
  private runningRequests = 0;
  private btwInjecting = false;
  restoringQueue = false;
  private startup?: Promise<void>;
  private retiring?: Promise<void>;
  private stateSequence = 0;
  private statsSequence = 0;
  private switching = false;
  private agentSequence = 0;
  private readonly agentPreviewTimes = new Map<string, number>();
  private readonly dialogTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private balanceRotation?: Promise<void>;
  private pendingBalance?: { omp: OmpProcess; retry?: PromptRetry };
  private readonly promptRequests = new Map<string, PromptRetry>();
  private lastEvent = Date.now();
  private readonly updates = new MessageUpdates(frame => {
    if (frame.type !== 'gui_stats' && frame.type !== 'gui_state') this.lastEvent = Date.now();
    this.snapshot = applyFrame(this.snapshot, frame);
    this.send(frame);
  });
  private readonly loop = new PromptLoop((type, params, id) => this.current().request(type, params, { id }),
    state => this.record({ type: 'gui_loop_update', state }));

  constructor(info: ChatInfo, private readonly publish: (frame: Envelope) => void,
    private sessionDirectory?: string, private initialPrompt?: PromptDraft, public launch: ChatLaunchOptions = {},
    private readonly storedModel?: Model) {
    this.snapshot = blank(info);
  }

  sessionSecrets(frame: Frame) {
    if (!this.snapshot.native?.sessionSecrets) throw new Error('Эта версия OMP не поддерживает секреты сессии по RPC.');
    if (frame.sessionId !== this.snapshot.info.sessionId || this.runningRequests) throw new Error('Сессия изменяется.');
    const omp = this.current();
    switch (frame.op) {
      case 'list': return omp.request('session_secrets', { op: 'list' });
      case 'add': return omp.request('session_secrets', { op: 'add', value: frame.value });
      case 'remove': return omp.request('session_secrets', { op: 'remove', secretId: frame.secretId });
      default: throw new Error('Неизвестное действие с секретом.');
    }
  }

  get samplePid() {
    const { info } = this.snapshot;
    return info.status === 'ready' && !info.codexLogin && !this.login && !this.profileChange && !this.closing
      ? this.omp?.pid : undefined;
  }

  metrics() {
    const result = chatMetrics(this.snapshot, this.lastEvent, !!this.omp?.running);
    return { ...result, unloadable: result.unloadable && this.availableForUnload() };
  }

  private availableForUnload() {
    return !this.operation && !this.profileChange && !this.login && !this.runningRequests &&
      !this.closing && !this.restoringQueue && !this.switching;
  }

  canUnload() {
    this.flushUpdates();
    return this.availableForUnload() && canUnload(this.snapshot);
  }

  async pauseAgents(paused: unknown) {
    if (!this.snapshot.native?.agentPause || typeof paused !== 'boolean') throw new Error('Нативная пауза OMP недоступна.');
    if (paused && this.snapshot.promptLoop?.status === 'running') throw new Error('Сначала приостановите цикл Relay.');
    const omp = this.current();
    const state = await omp.request<{ paused: boolean }>(paused ? 'pause_all' : 'resume_all');
    if (this.omp === omp && !this.closing) this.record({ type: 'gui_agent_pause', paused: state.paused });
  }

  assertSession(id: unknown, allowSwitch = false) {
    if (id !== undefined && id !== this.snapshot.info.sessionId) throw new Error('Сессия изменилась. Проверьте текущий чат.');
    return this.current(allowSwitch);
  }

  async nativeSchedule(params: Record<string, unknown>) {
    if (!this.snapshot.native?.schedule) throw new Error('Нативный планировщик недоступен.');
    if (params.op !== 'list' && this.runningRequests) throw new Error('Дождитесь завершения текущего действия OMP.');
    const { sessionId, profile } = this.snapshot.info;
    const omp = this.current();
    this.runningRequests++;
    try {
      const { prompts } = await omp.request<{ prompts: { id: number; text: string; dueAt: number }[] }>('schedule', params);
      return prompts.map(({ id, text, dueAt }): ScheduledPrompt => ({
        id: 'omp:' + id, sessionId, profile: profile ?? null, message: text, dueAt, status: 'pending',
      }));
    } finally { this.runningRequests--; }
  }

  stopLoop() {
    this.loop.stop();
  }

  changeLoop(action: 'pause' | 'resume') {
    this.current();
    if (action === 'resume' && (this.runningRequests || this.snapshot.dialogs.length || this.snapshot.agentsPaused)) {
      throw new Error('Дождитесь завершения текущего действия и возобновите работу агентов OMP.');
    }
    this.loop[action]();
  }

  startLoop(frame: Frame) {
    this.assertSession(frame.expectedSessionId);
    if (this.snapshot.agentsPaused) throw new Error('Сначала возобновите работу агентов OMP.');
    if (this.runningRequests || hasWork(this.snapshot) || this.snapshot.state?.goal?.enabled) throw new Error('Запустите цикл в свободной сессии без активной цели.');
    this.loop.start(frame, this.snapshot.supportsBashExcludeFromContext === true);
  }

  async deliverScheduled(message: string, sessionId: string) {
    if (this.operation || this.switching || this.closing || this.runningRequests || !canDispatch(this.snapshot)) return false;
    const omp = this.current();
    const state = await readSessionState(omp);
    if (this.omp !== omp || this.operation || this.switching || this.closing || this.runningRequests ||
      !canDispatch(this.snapshot) || !canDispatch({ ...this.snapshot, state })) return false;
    if (state.sessionId !== sessionId) throw new Error('Сессия изменилась; запрос не отправлен.');
    // Never opt into a volatile follow-up queue if a turn starts between the check and admission.
    await this.request({ type: 'prompt', message, expectedSessionId: sessionId });
    return true;
  }

  async git(frame: Envelope) {
    const mutates = frame.action !== 'status' && frame.action !== 'diff';
    if (mutates && (this.operation || this.runningRequests || hasWork(this.snapshot) ||
      this.snapshot.promptLoop?.status === 'running')) throw new Error('Дождитесь завершения работы OMP.');
    if (mutates) this.operation = true;
    try { return await gitWorkspace(frame, this.snapshot); }
    finally { if (mutates) this.operation = false; }
  }

  acknowledgeQueue(id: unknown) {
    if (typeof id === 'string' && this.snapshot.queueRecovery?.id === id) this.record({ type: 'gui_queue_received', id });
  }

  async restoreQueue(frame: Envelope) {
    if (this.restoringQueue || this.snapshot.queueRecovery) throw new Error('Сначала получите уже возвращённую очередь.');
    const omp = this.assertSession(frame.expectedSessionId);
    const all = frame.type === 'gui_stop_all';
    const id = frame.id ?? crypto.randomUUID();
    this.restoringQueue = true;
    this.runningRequests++;
    try {
      this.flushUpdates();
      this.loop.stop('stopped', undefined, 'prompt');
      type Inputs = QueueRecovery['items'];
      const restore = omp.request<{ steering: Inputs; followUp: Inputs }>('abort_and_restore_queue', {}, { id }).then(data => {
        const items = [...data.steering, ...data.followUp];
        if (items.length) this.record({ type: 'gui_queue_recovered', recovery: { id, items } });
        return data;
      });
      if (!all) return await restore;
      const agents = Object.values(this.snapshot.subagents).filter(isActiveAgent);
      const results = await Promise.allSettled([restore, ...agents.map(agent =>
        this.controlAgent({ type: 'cancel_subagent', subagentId: agent.id }))]);
      return { ...(results[0].status === 'fulfilled' ? results[0].value : { steering: [], followUp: [] }),
        errors: results.flatMap(result => result.status === 'rejected' ? [errorText(result.reason)] : []) };
    } finally {
      this.runningRequests--;
      this.restoringQueue = false;
    }
  }

  rehydrate() {
    if (this.omp && this.snapshot.info.status === 'ready' && !this.switching) {
      void this.refresh(this.omp, true);
      void this.refreshAgents(this.omp);
    }
  }

  get id() { return this.snapshot.info.id; }

  private send(frame: Frame) {
    this.publish({ ...frame, chatId: this.id });
  }

  flushUpdates() {
    this.updates.flush();
  }

  private sync() {
    this.flushUpdates();
    if (!this.closing) this.send({ type: 'gui_snapshot', snapshot: tailSnapshot(this.snapshot) });
  }

  private record(frame: Frame) {
    if (!this.closing) this.updates.push(frame);
  }

  async setApprovalMode(mode: ApprovalMode) {
    const omp = this.current();
    this.runningRequests++;
    try {
      await omp.setApprovalMode(mode);
      if (this.omp === omp && !this.closing) this.record({ type: 'gui_approval_mode', mode });
    } finally { this.runningRequests--; }
  }

  start(resume: boolean, restore = false) {
    return this.startup = this.launchProcess(resume, restore);
  }

  private async launchProcess(resume: boolean, restore: boolean, replacement?: ProfileReplacement) {
    this.operation = true;
    this.sync();
    let omp: OmpProcess | undefined;
    try {
      const { cwd, approval, sessionId, codexLogin } = this.snapshot.info;
      if (codexLogin) {
        const profile = this.launch.profile;
        if (!isCodexProfile(profile)) throw new Error('Вход разрешён только в новом профиле Codex.');
        this.login = startCodexLogin(profile, codexLogin, frame => this.record(frame));
        try { await this.login.completed; }
        finally { this.login = undefined; }
        if (this.closing) return;
        for (const dialog of this.snapshot.dialogs) {
          if (dialog.method === 'open_url') this.record({ type: 'gui_dialog_closed', id: dialog.id });
        }
        this.snapshot = { ...this.snapshot, info: { ...this.snapshot.info, codexLogin: undefined } };
        this.sync();
        this.record({ type: 'notice', message: `Вход Codex выполнен в профиле ${profile}.` });
      }
      const previousModel = this.snapshot.state?.model;
      const model = replacement?.model ?? previousModel ?? this.storedModel;
      const thinking = previousModel?.provider === model?.provider && previousModel?.id === model?.id
        ? this.snapshot.state?.configuredThinkingLevel ?? this.snapshot.state?.thinkingLevel : undefined;
      if (replacement) omp = replacement.process;
      else {
        const args = launchArgs(this.launch);
        if (!resume) {
          const directory = await newSessionDirectory(cwd, this.snapshot.info.profile, this.snapshot.info.activeProfile !== undefined);
          if (this.closing) return;
          if (directory) args.push('--session-dir', directory);
          args.push('--session-id', sessionId);
        } else if (this.sessionDirectory && this.snapshot.info.activeProfile !== undefined) {
          args.push('--session-dir', this.sessionDirectory);
        }
        omp = await OmpProcess.startChat(cwd, args, approval);
      }
      if (this.closing) { await omp.close(); return; }
      this.omp = omp;
      omp.on('frame', (frame: Frame) => this.receive(omp!, frame));
      omp.on('exit', (error: Error) => {
        if (this.omp === omp && !this.closing && this.snapshot.info.status === 'ready') this.fail(error);
      });
      const ready = await omp.ready;
      if (restore && ready.supportsSessionRestore !== true) throw new Error('Эта версия OMP не умеет восстанавливать работу подагентов через RPC.');
      if (resume) {
        let resumeModel = model;
        if (!replacement) {
          const query = model ? `${model.provider}/${model.id}` : '';
          const pickModels = async (value: string) => {
            const result = await omp!.request<{ rows?: Model[] }>('get_model_picker', { query: value, limit: 80 });
            return Array.isArray(result.rows)
              ? result.rows.filter(row => typeof row?.provider === 'string' && typeof row?.id === 'string')
              : [];
          };
          const rows = await pickModels(query);
          resumeModel = rows.find(row => row.provider === model?.provider && row.id === model?.id);
          if (!resumeModel && query) resumeModel = (await pickModels('')).at(0);
          if (!resumeModel && !query) resumeModel = rows.at(0);
        }
        const reopened = await omp.request<{ resumed: boolean; cancelled: boolean }>('open_session', {
          sessionId, sessionDir: this.sessionDirectory, ...(restore ? { prepareRestore: true } : {}),
          ...(resumeModel && { provider: resumeModel.provider, modelId: resumeModel.id }),
        });
        if (!reopened.resumed || reopened.cancelled) throw new Error('OMP не восстановил сохранённую сессию.');
      } else if (!model && !process.env.OMP_USE_DEFAULT_MODEL && !isCodexProfile(this.launch.profile)) {
        const { rows } = await omp.request<{ rows: Model[] }>('get_model_picker', { query: preferredModel.provider + '/' + preferredModel.id });
        if (rows.some((row) => row.id === preferredModel.id && row.provider === preferredModel.provider)) {
          await omp.request('set_model', { provider: preferredModel.provider, modelId: preferredModel.id });
        }
      }
      // open_session already restored the selected model and the journal's effort.
      // A redundant set_model would also persist it as the new profile's default.
      if (model && !resume) await omp.request('set_model', { provider: model.provider, modelId: model.id, thinkingLevel: thinking });
      await omp.request('set_auto_retry', { enabled: true });
      await omp.request('set_ask_dialog', { enabled: true });
      try {
        await omp.request('set_subagent_subscription', { level: 'events' });
        await this.refreshAgents(omp);
      } catch (error) {
        if (this.omp === omp && !this.closing) this.record({
          type: 'gui_agents_snapshot', agents: this.snapshot.subagents, error: errorText(error),
        });
      }
      const state = await readSessionState(omp);
      if ((resume || replacement) && state.sessionId !== sessionId) throw new Error('OMP открыл другую сессию.');
      if (replacement) {
        if (replacement.sessionFile && (!state.sessionFile || resolve(state.sessionFile) !== resolve(replacement.sessionFile))) {
          throw new Error('OMP открыл другой файл сессии.');
        }
        if (state.model?.provider !== replacement.model.provider || state.model.id !== replacement.model.id) {
          throw new Error('OMP не выбрал модель нового профиля.');
        }
      }
      const available = await omp.request<{ commands: ChatSnapshot['commands'] }>('get_available_commands').catch(() => undefined);
      // The same journal stays in this tab, including previously fetched history pages.
      const history = resume ? await loadTranscript(omp)
        : { historyId: crypto.randomUUID(), transcript: [], tools: {}, subagents: {}, orphanToolIds: [] };
      if (!omp.running) throw new Error('Процесс OMP завершился при запуске.');
      if (this.closing || this.omp !== omp) return;
      this.flushUpdates();
      if (this.closing || this.omp !== omp) return;
      this.snapshot = {
        ...this.snapshot, ...history, state, partialMessage: undefined, stats: undefined,
        editorUpdate: state.sessionId === sessionId ? this.snapshot.editorUpdate : undefined,
        subagents: history ? { ...history.subagents, ...this.snapshot.subagents } : this.snapshot.subagents,
        commands: available?.commands ?? [], commandsLoaded: Array.isArray(available?.commands),
        protocolVersion: typeof ready.protocolVersion === 'number' ? ready.protocolVersion : undefined,
        supportsBashExcludeFromContext: ready.supportsBashExcludeFromContext === true,
        native: { agentPause: ready.supportsAgentPause === true, schedule: ready.supportsScheduledPrompts === true,
          sessionSecrets: ready.supportsSessionSecrets === true, guidedGoal: ready.supportsGuidedGoal === true, tan: ready.supportsTan === true,
          cleanse: ready.supportsCleanse === true, vibe: ready.supportsVibe === true }, agentsPaused: false,
        info: { ...this.snapshot.info, sessionId: state.sessionId, title: state.sessionName ?? this.snapshot.info.title, status: 'ready', error: undefined },
      };
      this.operation = false;
      this.sync();
      if (restore) {
        this.runningRequests++;
        await omp.request<{ turn: boolean; subagents: string[] }>('restore_session', {}, { timeout: 60_000 }).then(({ turn, subagents }) => {
          if (this.omp !== omp || this.closing) return;
          this.record({ type: 'notice', level: 'info', message: !turn && !subagents.length
            ? 'Незавершённой работы не осталось.'
            : `Основной ход: ${turn ? 'восстановлен' : 'не требовалось'}, восстановлено подагентов: ${subagents.length}.` });
        }, cause => {
          if (this.omp === omp && !this.closing) this.record({ type: 'notice', level: 'error', message: errorText(cause) });
        });
        this.runningRequests--;
        if (this.omp !== omp || this.closing || !omp.running) return;
      }
      void this.refresh(omp, true);
      if (this.initialPrompt) {
        const prompt = this.initialPrompt;
        this.initialPrompt = undefined;
        const unavailable = unavailableSlash(available?.commands, prompt.message);
        if (unavailable) {
          this.restorePrompt(prompt, `/${unavailable} не опубликована OMP для RPC.`);
        } else if (process.env.OMP_USE_DEFAULT_MODEL || (isCodexProfile(this.launch.profile) ? state.model?.provider === 'openai-codex'
          : state.model?.provider === preferredModel.provider && state.model.id === preferredModel.id)) {
          this.runningRequests++;
          const process = omp;
          const requestId = crypto.randomUUID();
          this.promptRequests.set(requestId, { type: 'prompt', params: { ...prompt } });
          void process.request('prompt', { ...prompt }, { id: requestId })
            .then(() => {
              if (this.omp === process) this.record({ type: 'gui_initial_sent' });
            }, error => {
              this.promptRequests.delete(requestId);
              if (this.omp === process) this.restorePrompt(prompt, error);
            })
            .finally(() => { this.runningRequests--; });
        } else {
          this.restorePrompt(prompt, isCodexProfile(this.launch.profile)
            ? 'Выберите модель Codex в шапке чата и отправьте сообщение.'
            : 'Модель Experiential недоступна. Выберите модель в шапке чата и отправьте сообщение.');
        }
      }
      if (this.snapshot.native?.schedule) {
        void omp.request('schedule', { op: 'start' }).catch(cause => {
          if (this.omp === omp && !this.closing) this.record({ type: 'notice', level: 'error', message: errorText(cause) });
        });
      }
    } catch (error) {
      if (replacement) throw error;
      if (!this.closing && (!omp || this.omp === omp)) this.fail(error);
      await omp?.close();
    } finally {
      if (!replacement) this.operation = false;
    }
  }

  private restorePrompt(prompt: PromptDraft, error: unknown) {
    this.record({ type: 'gui_restore_draft', id: crypto.randomUUID(), text: prompt.message, images: prompt.images,
      error: errorText(error), outcomeUnknown: error instanceof Error && error.cause === RPC_OUTCOME_UNKNOWN });
  }

  private fail(error: unknown) {
    this.flushUpdates();
    if (this.closing) return;
    this.loop.stop('failed', errorText(error), 'all');
    this.stateSequence++;
    this.statsSequence++;
    this.agentSequence++;
    this.snapshot = commitPartial(this.snapshot);
    this.clearDialogs();
    this.agentPreviewTimes.clear();
    if (this.initialPrompt) {
      const draft = this.initialPrompt;
      this.initialPrompt = undefined;
      this.restorePrompt(draft, error);
    }
    this.snapshot = {
      ...this.snapshot,
      state: this.snapshot.state && { ...this.snapshot.state, isStreaming: false, isCompacting: false },
      tools: Object.fromEntries(Object.entries(this.snapshot.tools).map(([id, tool]) =>
        [id, tool.running ? { ...tool, running: false, failed: true } : tool])),
      dialogs: [], subagents: Object.fromEntries(Object.entries(this.snapshot.subagents)
        .map(([id, agent]) => [id, isActiveAgent(agent) ? { ...agent, status: 'aborted', preview: undefined } : agent])),
      cleanse: this.snapshot.cleanse?.status === 'running' ? { ...this.snapshot.cleanse, status: 'failed' } : this.snapshot.cleanse,
      info: { ...this.snapshot.info, initialPending: false, status: 'failed', error: errorText(error) },
    };
    this.sync();
  }

  private receive(omp: OmpProcess, frame: Frame) {
    if (this.omp !== omp || this.closing) return;
    if (frame.type === 'host_tool_call' || frame.type === 'host_uri_request') {
      this.flushUpdates();
      if (this.omp !== omp || this.closing) return;
      const { sessionId, title } = this.snapshot.info;
      const content = JSON.stringify({ sessionId, title });
      try {
        if (frame.type === 'host_tool_call') {
          const valid = frame.toolName === hostTool.name;
          omp.send({ type: 'host_tool_result', id: frame.id, isError: !valid,
            result: { content: [{ type: 'text', text: valid ? content : 'Unknown Relay tool' }], details: {} } });
        } else {
          const valid = frame.operation === 'read' && /^relay-session:\/\/current\/?$/.test(String(frame.url));
          omp.send({ type: 'host_uri_result', id: frame.id, isError: !valid, contentType: 'application/json',
            ...(valid ? { content } : { error: 'Only relay-session://current can be read' }) });
        }
      } catch (error) {
        if (omp.running) this.record({ type: 'notice', level: 'error', message: 'Не удалось ответить OMP: ' + errorText(error) });
      }
      return;
    }
    if (frame.type === 'host_tool_cancel' || frame.type === 'host_uri_cancel') {
      this.flushUpdates();
      return;
    }
    if (frame.type === 'subagent_lifecycle' || frame.type === 'subagent_progress' || frame.type === 'subagent_event') {
      const agent = readAgentEvent(frame, this.snapshot.subagents);
      if (!agent) {
        this.flushUpdates();
        return;
      }
      if (frame.type === 'subagent_event') {
        const now = Date.now();
        if (now - (this.agentPreviewTimes.get(agent.id) ?? 0) < 100) {
          this.flushUpdates();
          return;
        }
        this.agentPreviewTimes.set(agent.id, now);
      } else if (!isActiveAgent(agent)) {
        this.agentPreviewTimes.delete(agent.id);
        agent.preview = undefined;
      }
      this.record({ type: 'gui_agent_update', agent });
      return;
    }
    const retry = frame.type === 'prompt_result' && frame.id ? this.promptRequests.get(frame.id) : undefined;
    if (frame.type === 'prompt_result' && frame.id) this.promptRequests.delete(frame.id);
    this.record(frame);
    const exhausted = isBalanceExhaustion(frame);
    if (exhausted) this.rotateAfterBalance(omp, retry);
    if (this.omp !== omp || this.closing) return;
    this.loop.observe(frame);
    if (frame.type === 'tool_execution_end' && frame.toolName === 'task') {
      for (const agent of agentsFromToolResult(frame.result, this.snapshot.subagents)) {
        this.agentPreviewTimes.delete(agent.id);
        this.record({ type: 'gui_agent_update', agent: { ...agent, preview: undefined } });
      }
    }
    if (frame.type === 'extension_ui_request') {
      if (frame.method === 'cancel') this.clearDialog(String(frame.targetId));
      if (frame.id && typeof frame.timeout === 'number' && frame.timeout > 0 && this.snapshot.dialogs.some((item) => item.id === frame.id)) {
        const id = frame.id;
        const timer = setTimeout(() => {
          try { this.respond({ type: 'extension_ui_response', id, cancelled: true, timedOut: true }); }
          catch { this.clearDialog(id); }
        }, frame.timeout);
        this.dialogTimers.set(id, timer);
      }
    }
    if (this.snapshot.info.status !== 'ready') return;
    if (frame.type === 'session_settled' || (frame.type === 'prompt_result' && !exhausted)) void this.refresh(omp, true);
    const missingTodoSnapshot = frame.type === 'tool_execution_end' && frame.toolName === 'todo' && !frame.isError
      && !Array.isArray((frame.result as { details?: { phases?: unknown } } | undefined)?.details?.phases);
    if (missingTodoSnapshot || frame.type === 'config_update' || frame.type === 'thinking_level_changed' || frame.type === 'session_info_update') void this.refresh(omp);
  }

  private async refreshAgents(omp: OmpProcess) {
    const sequence = ++this.agentSequence;
    const before = this.snapshot.subagents;
    try {
      const { subagents } = await omp.request<{ subagents: unknown[] }>('get_subagents');
      if (this.omp !== omp || this.closing || this.agentSequence !== sequence) return;
      const updates = subagents.flatMap(row => {
        const agent = agentRun(row);
        if (!agent || before[agent.id] !== this.snapshot.subagents[agent.id]) return [];
        return [[agent.id, agentRun(row, this.snapshot.subagents[agent.id]) ?? agent] as const];
      });
      this.record({ type: 'gui_agents_snapshot', agents: { ...this.snapshot.subagents, ...Object.fromEntries(updates) } });
    } catch (error) {
      if (this.omp === omp && !this.closing && this.agentSequence === sequence) {
        this.record({ type: 'gui_agents_snapshot', agents: this.snapshot.subagents, error: errorText(error) });
      }
    }
  }

  async agentCatalog() {
    const { info, state } = this.snapshot;
    const data = info.status === 'ready' && this.omp
      ? await this.omp.request<{ models: Model[] }>('get_available_models')
      : undefined;
    return profileAgents(info.cwd, activeProfileOf(info), { models: data?.models, activeModel: state?.model ?? preferredModel });
  }

  private findAgent(id: unknown): AgentRun {
    if (typeof id !== 'string' || !Object.hasOwn(this.snapshot.subagents, id)) throw new Error('Подагент этого чата не найден.');
    return this.snapshot.subagents[id];
  }

  async agentTranscript(frame: Envelope): Promise<AgentTranscriptPage> {
    const agent = this.findAgent(frame.subagentId);
    const fromByte = frame.fromByte ?? 0;
    if (typeof fromByte !== 'number' || !Number.isSafeInteger(fromByte) || fromByte < 0) {
      throw new Error('Некорректная позиция переписки.');
    }
    const stored = await readAgentTranscript(this.snapshot.state?.sessionFile, agent.id, fromByte);
    if (stored) return stored;
    if (this.snapshot.info.status === 'ready' && this.omp) {
      return this.omp.request<AgentTranscriptPage>('get_subagent_messages', { subagentId: agent.id, fromByte });
    }
    throw new Error('Переписка подагента пока недоступна.');
  }

  async controlAgent(frame: Envelope) {
    const omp = this.current();
    const agent = this.findAgent(frame.subagentId);
    if (!isActiveAgent(agent)) throw new Error('Подагент уже завершил работу.');
    if (frame.type === 'steer_subagent') {
      const message = typeof frame.message === 'string' ? frame.message.trim() : '';
      if (!message) throw new Error('Введите уточнение для подагента.');
      await omp.request('steer_subagent', { subagentId: agent.id, message });
      return;
    }
    const { cancelled } = await omp.request<{ cancelled: boolean }>('cancel_subagent', { subagentId: agent.id });
    if (!cancelled) throw new Error('OMP не смог остановить подагента. Он мог завершиться или ещё запускаться.');
    const latest = this.snapshot.subagents[agent.id];
    if (this.omp === omp && latest && isActiveAgent(latest)) {
      this.record({ type: 'gui_agent_update', agent: { ...latest, status: 'aborted', preview: undefined } });
    }
    return { cancelled };
  }

  private async refresh(omp: OmpProcess, stats = false) {
    if (this.switching || this.omp !== omp || this.closing) return;
    const sequence = ++this.stateSequence;
    const previousTodos = this.snapshot.state?.todoPhases;
    const sample = stats ? ++this.statsSequence : undefined;
    try {
      const state = await readSessionState(omp);
      if (this.omp !== omp || this.closing || this.switching || state.sessionId !== this.snapshot.info.sessionId) return;
      if (sequence === this.stateSequence) {
        // A todo result can arrive while get_state is in flight.
        const currentTodos = this.snapshot.state?.todoPhases;
        if (currentTodos !== previousTodos) state.todoPhases = currentTodos;
        this.record({ type: 'gui_state', state });
      }
      if (sample === this.statsSequence) {
        const data = await omp.request<SessionStats>('get_session_stats');
        if (this.omp === omp && !this.closing && sample === this.statsSequence) this.record({ type: 'gui_stats', stats: data });
      }
    } catch {
      // The process may have exited or been replaced during the refresh.
    }
  }

  async injectBtw(frame: Envelope) {
    const { record, inject } = this.snapshot.btw ?? {};
    if (this.btwInjecting || !inject || !record || frame.recordId !== record.id ||
      frame.turnCreatedAt !== latestBtwTurn(record).createdAt) {
      throw new Error('Этот ответ мимоходом больше нельзя отправить.');
    }
    this.btwInjecting = true;
    try {
      await this.request({ type: 'prompt', id: frame.id, message: inject, streamingBehavior: 'steer' });
      this.record({ type: 'gui_btw_injected', recordId: frame.recordId, turnCreatedAt: frame.turnCreatedAt });
    } finally { this.btwInjecting = false; }
  }

  async request(frame: Envelope, triedProfiles?: Set<string>) {
    const { type, id, chatId: _chatId, editorUpdateId, expectedSessionId, expectedProfile: _profile, ...params } = frame;
    const aborts = interruptsTurn.includes(type);
    const changesSession = sessionChanges.includes(type);
    if (aborts || changesSession) this.flushUpdates();
    const omp = this.assertSession(expectedSessionId, type === 'abort_branch_summary');
    if (changesSession && this.snapshot.queueRecovery) throw new Error('Сначала верните очередь в поле ввода.');
    if (changesSession && (this.runningRequests || hasWork(this.snapshot) || this.snapshot.state?.vibe || this.snapshot.live?.phase || this.snapshot.dictation?.state)) {
      throw new Error('Смена сессии сейчас недоступна. Дождитесь завершения работы OMP и выйдите из Vibe.');
    }
    if ((type === 'prompt' || type === 'abort_and_prompt') && typeof params.message === 'string') {
      const unavailable = unavailableSlash(this.snapshot.commandsLoaded ? this.snapshot.commands : undefined, params.message);
      if (unavailable) throw new Error(`/${unavailable} не опубликована OMP для RPC.`);
    }
    if (this.snapshot.promptLoop?.status === 'running' || this.snapshot.promptLoop?.status === 'paused') {
      if (aborts || changesSession) {
        this.loop.stop('stopped', undefined, aborts ? 'prompt' : undefined);
      } else if (type === 'prompt') {
        if (!this.snapshot.state?.isStreaming) throw new Error('Между итерациями остановите цикл, чтобы отправить другой запрос.');
        if (params.streamingBehavior === 'followUp') throw new Error('Во время цикла доступно только уточнение текущего ответа.');
        params.streamingBehavior = 'steer';
      } else if (['goal', 'bash', 'cleanse_start', 'resume', 'steer', 'follow_up'].includes(type)) {
        throw new Error('Сначала остановите цикл Relay.');
      }
    }
    const enabled = params.enabled === true;
    const protocolOptions = type === 'set_event_filter' ? { compactEvents: enabled }
      : type === 'set_host_tools' ? { hostTools: enabled }
      : type === 'set_host_uri_schemes' ? { hostUris: enabled } : undefined;
    const requestParams = type === 'set_event_filter' ? { events: enabled ? compactEvents : null }
      : type === 'set_host_tools' ? { tools: enabled ? [hostTool] : [] }
      : type === 'set_host_uri_schemes' ? { schemes: enabled ? [hostScheme] : [] } : params;
    if (type === 'set_todos') {
      if (this.snapshot.state?.isStreaming || params.sessionId !== this.snapshot.info.sessionId) {
        throw new Error('Список задач можно менять только в текущей сессии, пока агент не работает.');
      }
      delete params.sessionId;
    }
    if (type === 'tan') {
      if (!this.snapshot.native?.tan || params.sessionId !== this.snapshot.info.sessionId) {
        throw new Error('Фоновая ветка недоступна для этой сессии.');
      }
      delete params.sessionId;
    }
    if (type === 'vibe') {
      if (!this.snapshot.native?.vibe || params.sessionId !== this.snapshot.info.sessionId) {
        throw new Error('Vibe недоступен для этой сессии.');
      }
      delete params.sessionId;
    }
    if (type === 'get_cleanse_checkers' || type === 'cleanse_start' || type === 'cleanse_cancel') {
      if (!this.snapshot.native?.cleanse || params.sessionId !== this.snapshot.info.sessionId) {
        throw new Error('Cleanse недоступен для этой сессии.');
      }
      delete params.sessionId;
    }
    if (changesSession) {
      this.switching = true;
      this.stateSequence++;
      this.statsSequence++;
      this.agentSequence++;
    }
    const mutating = !type.startsWith('get_') && type !== 'predict_word';
    const retryable = (type === 'prompt' || type === 'abort_and_prompt') && typeof requestParams.message === 'string'
      ? { type, params: { ...requestParams }, triedProfiles } as PromptRetry : undefined;
    const requestId = id ?? (retryable ? crypto.randomUUID() : undefined);
    if (retryable && requestId) this.promptRequests.set(requestId, retryable);
    if (mutating) this.runningRequests++;
    try {
      if (type === 'bash' && params.excludeFromContext === true && !this.snapshot.supportsBashExcludeFromContext) {
        throw new Error('Эта версия OMP не умеет исключать вывод Bash из контекста.');
      }
      const data = await omp.request(type, requestParams, { id: requestId });
      if ((aborts || changesSession) && this.omp === omp) this.flushUpdates();
      if (protocolOptions && this.omp === omp) this.record({ type: 'gui_session_options', options: protocolOptions });
      if (typeof editorUpdateId === 'string' && this.snapshot.editorUpdate?.id === editorUpdateId &&
        (type === 'prompt' || type === 'abort_and_prompt' || type === 'resume')) {
        this.record({ type: 'gui_draft_sent', editorUpdateId });
      }
      if (refreshAfter.includes(type)) void this.refresh(omp, true);
      if (Object.hasOwn(refreshSettings, type)) await this.refresh(omp);
      if (type === 'set_auto_retry') {
        this.record({ type: 'gui_session_options', options: { autoRetry: params.enabled } });
      } else if (type === 'set_cache_warming' && data && typeof data === 'object' && 'mode' in data) {
        this.record({ type: 'gui_session_options', options: { cacheWarming: data.mode } });
      }
      if (type === 'set_session_name' && typeof params.name === 'string') {
        this.record({ type: 'session_info_update', title: params.name });
      }
      const cancelled = data && typeof data === 'object' && 'cancelled' in data && data.cancelled === true;
      if (changesSession && !cancelled) await this.reload(omp, data);
      return data;
    } catch (error) {
      if (retryable && requestId && this.promptRequests.get(requestId) === retryable) this.promptRequests.delete(requestId);
      // A timeout may mean OMP switched sessions but lost its acknowledgement.
      if (changesSession && this.omp === omp && !this.closing && this.snapshot.info.status === 'ready' &&
        error instanceof Error && error.cause === RPC_OUTCOME_UNKNOWN) await this.invalidateSession(omp, error);
      throw error;
    } finally {
      if (mutating) this.runningRequests--;
      if (changesSession) this.switching = false;
    }
  }

  private async invalidateSession(omp: OmpProcess, cause: unknown): Promise<never> {
    const error = new Error('Не удалось синхронизировать сессию. Перезапустите OMP. ' + errorText(cause));
    this.omp = undefined;
    this.retiring = omp.close();
    this.fail(error);
    await this.retiring;
    throw error;
  }

  private async reload(omp: OmpProcess, result?: unknown) {
    try {
      const state = await readSessionState(omp);
      const history = await loadTranscript(omp);
      if (this.omp !== omp || this.closing || !omp.running) throw new Error('Процесс OMP недоступен.');
      this.flushUpdates();
      const changed = state.sessionId !== this.snapshot.info.sessionId;
      this.snapshot = {
        ...this.snapshot, ...history, state, stats: undefined, partialMessage: undefined, subagentsError: undefined,
        ...(changed && { btw: undefined, cleanse: undefined, editorUpdate: undefined, error: undefined,
          result: undefined, notice: undefined, statuses: {}, widgets: {}, promptLoop: undefined, live: undefined, dictation: undefined }),
        info: { ...this.snapshot.info, sessionId: state.sessionId,
          title: state.sessionName ?? (changed ? undefined : this.snapshot.info.title) },
      };
      this.sync();
      if (result && typeof result === 'object' && 'editorText' in result && typeof result.editorText === 'string' && result.editorText) {
        this.record({ type: 'extension_ui_request', method: 'set_editor_text', id: crypto.randomUUID(), text: result.editorText });
      }
      this.switching = false;
      void this.refresh(omp, true);
      void this.refreshAgents(omp);
    } catch (error) {
      if (this.omp === omp && !this.closing) await this.invalidateSession(omp, error);
      throw error;
    }
  }

  respond(frame: Frame) {
    const { id, value, confirmed, cancelled, timedOut, answers, data } = frame;
    const dialog = id && this.snapshot.dialogs.find(item => item.id === id);
    if (!id || !dialog) throw new Error('Диалог уже закрыт.');
    if (this.login) {
      if (dialog.method === 'open_url') this.login.close();
      else this.login.respond(frame);
    } else {
      if (!this.omp) throw new Error('Процесс OMP недоступен.');
      this.omp.send({ type: 'extension_ui_response', id, value, confirmed, cancelled, timedOut, answers, data });
    }
    this.clearDialog(id);
    this.record({ type: 'gui_dialog_closed', id });
  }

  private clearDialog(id: string) {
    clearTimeout(this.dialogTimers.get(id));
    this.dialogTimers.delete(id);
  }

  private clearDialogs() {
    for (const id of this.dialogTimers.keys()) this.clearDialog(id);
  }

  private current(allowSwitch = false) {
    if (this.switching && !allowSwitch) throw new Error('Дождитесь синхронизации сессии.');
    if (!this.omp || this.closing || this.snapshot.info.status !== 'ready' || this.operation) throw new Error('OMP ещё не готов.');
    return this.omp;
  }

  private rotateAfterBalance(omp: OmpProcess, retry?: PromptRetry) {
    if (this.balanceRotation || this.omp !== omp || this.closing) {
      if (this.balanceRotation && this.omp === omp) this.pendingBalance = { omp, retry };
      return;
    }
    this.balanceRotation = this.rotateCodexProfile(omp, retry)
      .catch(error => {
        if (!this.closing && this.omp === omp) this.record({ type: 'notice', level: 'error', message: errorText(error) });
      })
      .finally(() => {
        this.balanceRotation = undefined;
        const pending = this.pendingBalance;
        this.pendingBalance = undefined;
        if (pending) this.rotateAfterBalance(pending.omp, pending.retry);
      });
  }

  private async rotateCodexProfile(omp: OmpProcess, retry?: PromptRetry) {
    const { sessionId } = this.snapshot.info;
    const stale = () => this.closing || this.omp !== omp || this.switching || this.snapshot.info.sessionId !== sessionId;
    await this.refresh(omp, true);
    if (stale()) return;
    const current = effectiveProfile(this.launch.profile) ?? 'default';
    const candidates = ['default', ...await codexProfiles()];
    if (stale()) return;
    // Only automatic retries of this prompt share exclusions. A new prompt must see replenished quotas.
    const tried = retry?.triedProfiles ?? new Set<string>();
    tried.add(current);
    if (candidates.length === 1 && current === 'default') {
      this.record({ type: 'notice', level: 'error', message: 'Других профилей Codex нет. Добавьте профиль или дождитесь сброса лимита.' });
      return;
    }
    let unverified = false;
    let lastError: unknown;
    this.record({ type: 'notice', message: 'Лимит исчерпан. Проверяю другие профили Codex.' });
    for await (const { profile, usage } of codexProbes(candidates, current, tried)) {
      if (stale()) return;
      if (!usage?.accounts.length) {
        unverified = true;
        continue;
      }
      if (!usage.accounts.some(account => account.limits.length && hasAvailableProviderLimit(account))) {
        if (usage.accounts.some(account => !account.limits.length && hasAvailableProviderLimit(account))) unverified = true;
        continue;
      }
      try {
        await this.switchProfile(profile);
      } catch (error) {
        if (this.closing) return;
        if (this.omp !== omp) {
          this.record({ type: 'notice', level: 'error', message: errorText(error) });
          return;
        }
        tried.add(profile);
        lastError = error;
        continue;
      }
      const next = this.omp;
      if (!next || this.closing) return;
      this.record({ type: 'notice', message: 'Выбран профиль Codex с доступным лимитом.' });
      if (retry) {
        try {
          await this.request({ type: retry.type, id: crypto.randomUUID(), expectedSessionId: sessionId, ...retry.params }, tried);
        } catch (error) {
          if (this.omp === next && !this.closing) this.record({ type: 'notice', level: 'error', message: errorText(error) });
        }
      }
      return;
    }
    const message = lastError ? `Не удалось переключить профиль Codex. ${errorText(lastError)}`
      : unverified ? 'Не удалось подтвердить доступный лимит Codex. Проверьте вход и обновите данные в «Лимитах».'
      : 'Нет доступных лимитов Codex. Проверьте время сброса в «Лимитах» и повторите запрос.';
    this.record({ type: 'notice', level: 'error', message });
  }

  switchProfile(profile?: string) {
    this.flushUpdates();
    const previous = this.current();
    if (profile === this.launch.profile) return this.snapshot.info;
    if (process.env.OMP_AUTH_BROKER_URL) throw new Error('Включён общий брокер OMP. Изолированное переключение недоступно.');
    if (this.runningRequests || !canSwitchProfile(this.snapshot)) {
      throw new Error('Дождитесь завершения работы OMP, очереди и активных режимов.');
    }
    this.operation = true;
    return this.profileChange = this.replaceProfile(previous, profile).finally(() => {
      this.profileChange = undefined;
      this.operation = false;
    });
  }

  private async profileModel(omp: OmpProcess, profile?: string) {
    const { accounts } = await omp.request<{ accounts: LogoutAccount[] }>('get_logout_accounts', { providerId: 'openai-codex' });
    const owner = profile === this.snapshot.info.profile;
    if (!accounts.some(account => account.type === 'oauth')) {
      // A chat started on another provider must still be able to return home.
      if (owner && this.ownerModel && this.ownerModel.provider !== 'openai-codex') return this.ownerModel;
      throw new Error('В выбранном профиле нет авторизации Codex.');
    }
    const { models } = await omp.request<{ models: Model[] }>('get_available_models');
    const preferred = this.snapshot.state?.model;
    let fallback: Model | undefined;
    for (const model of models) {
      if (model.provider !== 'openai-codex') continue;
      if (model.id === preferred?.id) return model;
      fallback ??= model;
    }
    if (!fallback) throw new Error('В выбранном профиле нет доступной модели Codex.');
    return fallback;
  }

  private async replaceProfile(previous: OmpProcess, profile?: string) {
    const { cwd, approval, sessionId, profile: owner } = this.snapshot.info;
    if (profile && profile !== owner && profile !== 'default' && (!isCodexProfile(profile) || !(await codexProfiles()).includes(profile) ||
      !await Bun.file(join(agentDirectory(profile), 'agent.db')).exists())) {
      throw new Error('Профиль Codex не найден. Обновите список профилей.');
    }
    if (this.snapshot.native?.schedule) {
      const { prompts } = await previous.request<{ prompts: unknown[] }>('schedule', { op: 'list' });
      if (prompts.length) throw new Error('Сначала дождитесь отложенных запросов или отмените их.');
    }
    const state = await readSessionState(previous);
    if (state.sessionId !== sessionId || !canSwitchProfile({ ...this.snapshot, state })) {
      throw new Error('Дождитесь завершения работы OMP перед переключением.');
    }
    const file = state.sessionFile && await Bun.file(state.sessionFile).exists() ? state.sessionFile : undefined;
    if (!file && (this.snapshot.transcript.length || state.messageCount)) {
      throw new Error('Переписка ещё не сохранена. Переключение отменено.');
    }
    const directory = state.sessionFile ? dirname(state.sessionFile) : await newSessionDirectory(cwd, owner, true);
    const launch = { ...this.launch, profile };
    const args = launchArgs(launch);
    if (directory) args.push('--session-dir', directory);
    if (!file) args.push('--session-id', sessionId);
    if (this.closing) throw new Error('Чат закрыт.');
    // Check the target before releasing the journal. Only one process may own it at a time.
    const next = await OmpProcess.startChat(cwd, args, approval);
    const oldLaunch = this.launch;
    let backup: ChatSnapshot | undefined;
    try {
      const model = await this.profileModel(next, profile);
      const current = await readSessionState(previous);
      this.flushUpdates();
      if (this.closing || previous !== this.omp || current.sessionId !== sessionId || current.sessionFile !== state.sessionFile ||
        !canSwitchProfile(this.snapshot) || !canSwitchProfile({ ...this.snapshot, state: current }) ||
        (!file && (current.messageCount || this.snapshot.transcript.length))) {
        throw new Error('Состояние чата изменилось. Переключение отменено.');
      }
      backup = { ...this.snapshot, state: current };
      if (oldLaunch.profile === owner) this.ownerModel = current.model;
      this.omp = undefined;
      this.sessionDirectory = directory;
      this.launch = launch;
      this.agentPreviewTimes.clear();
      this.snapshot = { ...backup, statuses: {}, widgets: {}, sessionOptions: undefined, subagentsError: undefined,
        info: { ...backup.info, status: 'starting', activeProfile: profile === owner ? undefined : profile ?? '' } };
      this.sync();
      this.retiring = previous.close();
      await this.retiring;
      if (this.closing) throw new Error('Чат закрыт.');
      await this.launchProcess(!!file, false, { process: next, model, sessionFile: file });
      if (this.closing) throw new Error('Чат закрыт.');
      return this.snapshot.info;
    } catch (error) {
      if (this.omp === next) this.omp = undefined;
      await next.close();
      if (!backup || this.closing) throw error;
      this.clearDialogs();
      this.launch = oldLaunch;
      this.snapshot = { ...backup, info: { ...backup.info, status: 'starting' } };
      await this.start(!!file);
      if (this.snapshot.info.status !== 'ready') {
        throw new Error(`Не удалось переключить профиль и восстановить прежний: ${this.snapshot.info.error ?? errorText(error)}`);
      }
      throw new Error(`Профиль не переключён. Прежний профиль восстановлен. ${errorText(error)}`);
    }
  }

  async restart() {
    if (this.snapshot.queueRecovery) throw new Error('Сначала верните очередь в поле ввода.');
    if (this.operation || this.runningRequests || (this.snapshot.info.status === 'ready' && hasWork(this.snapshot))) {
      throw new Error('Дождитесь завершения работы OMP или остановите её.');
    }
    this.operation = true;
    if (this.snapshot.info.codexLogin) {
      // A failed login never started a chat. Retry with a fresh store, not an unauthenticated RPC process.
      try {
        const profile = await reserveCodexProfile();
        if (this.closing) return;
        this.launch = { profile };
        this.snapshot = blank({ ...this.snapshot.info, profile, status: 'starting', error: undefined,
          storageId: createHash('sha256').update(effectiveSessionStorageIdentity(profile)).digest('hex') });
        void this.start(false);
      } catch (error) {
        this.operation = false;
        throw error;
      }
      return;
    }
    const previous = this.omp;
    this.omp = undefined;
    if (previous) this.retiring = previous.close();
    this.flushUpdates();
    this.loop.stop('stopped', undefined, 'all');
    this.clearDialogs();
    this.agentPreviewTimes.clear();
    const state = this.snapshot.state;
    await this.retiring;
    if (this.closing) return;
    let resume: boolean;
    try {
      const file = state?.sessionFile && await Bun.file(state.sessionFile).exists() ? state.sessionFile
        : (await listSessions(this.snapshot.info.profile)).find(entry => entry.id === this.snapshot.info.sessionId)?.path;
      resume = !!file;
      if (file) this.sessionDirectory = dirname(file);
    } catch (error) {
      this.operation = false;
      this.fail(error);
      throw error;
    }
    if (this.closing) return;
    this.snapshot = { ...this.snapshot, dialogs: [], statuses: {}, widgets: {}, subagents: {}, subagentsError: undefined,
      btw: undefined, cleanse: undefined, live: undefined, dictation: undefined, sessionOptions: undefined, info: {
      ...this.snapshot.info, status: 'starting', error: undefined,
    } };
    this.sync();
    if (!this.closing) void this.start(resume);
  }

  async exportHtml() {
    const omp = this.current();
    const directory = await mkdtemp(join(tmpdir(), 'omp-gui-export-'));
    const outputPath = join(directory, 'session.html');
    this.runningRequests++;
    try {
      await omp.request('export_html', { outputPath });
      return await Bun.file(outputPath).arrayBuffer();
    } finally {
      this.runningRequests--;
      await rm(directory, { recursive: true, force: true });
    }
  }

  async close() {
    this.closing = true;
    this.updates.cancel();
    this.loop.stop('stopped', undefined, 'all');
    this.clearDialogs();
    this.login?.close();
    await Promise.all([this.omp?.close(), this.startup, this.retiring, this.profileChange?.catch(() => {})]);
  }
}

function agentChangesOf(raw: unknown): AgentChanges {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Укажите изменения агента.');
  const source = raw as Record<string, unknown>;
  const changes: AgentChanges = {};
  for (const property of ['model', 'prewalk', 'advisor'] as const) {
    const value = source[property];
    if (value === undefined) continue;
    if (value !== null && typeof value !== 'string') throw new Error('Некорректное значение настройки агента.');
    changes[property] = typeof value === 'string' ? value.trim() || null : null;
  }
  if (source.disabled !== undefined) {
    if (typeof source.disabled !== 'boolean') throw new Error('Некорректное значение настройки агента.');
    changes.disabled = source.disabled;
  }
  return changes;
}
