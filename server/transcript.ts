import { latestBtwTurn, type AgentMessage, type AgentRun, type BtwRecord, type BtwTurn, type ChatSnapshot, type DictationState, type Frame, type ImageAttachment, type LivePhase, type LiveTranscriptLine, type Queue, type SessionState, type TodoPhase, type ToolRun } from './types';

const dialogMethods = new Set(['select', 'confirm', 'input', 'editor', 'ask', 'form', 'open_url']);

/** Keep the full immutable history shared between token updates. */
export function commitPartial(chat: ChatSnapshot): ChatSnapshot {
  if (!chat.partialMessage) return chat;
  const transcript = chat.transcript.slice();
  transcript[chat.partialMessage.index] = chat.partialMessage.item;
  return { ...chat, transcript, partialMessage: undefined };
}

function calls(message: AgentMessage, id: string) {
  return Array.isArray(message.content) && message.content.some(part => part.type === 'toolCall' && part.id === id);
}

function todoSnapshot(result: unknown): TodoPhase[] | undefined {
  const response = result as { isError?: boolean; details?: { phases?: TodoPhase[]; uncommitted?: string; op?: string } } | undefined;
  const details = response?.details;
  if (response?.isError || details?.uncommitted || details?.op === 'view') return;
  const phases = details?.phases;
  if (Array.isArray(phases) && phases.every(phase => typeof phase?.name === 'string' && Array.isArray(phase.tasks)
    && phase.tasks.every(task => typeof task?.content === 'string'))) return phases;
}

export function applyFrame(chat: ChatSnapshot, frame: Frame): ChatSnapshot {
  switch (frame.type) {
    case 'gui_agent_update': {
      const agent = frame.agent as AgentRun;
      return { ...chat, subagents: { ...chat.subagents, [agent.id]: agent } };
    }
    case 'gui_agents_snapshot':
      return { ...chat, subagents: frame.agents as ChatSnapshot['subagents'], subagentsError: frame.error as string | undefined };
    case 'gui_state':
      return { ...chat, state: frame.state as SessionState };
    case 'gui_approval_mode':
      return { ...chat, info: { ...chat.info, approval: frame.mode as ChatSnapshot['info']['approval'] } };
    case 'gui_stats': {
      const stats = frame.stats as ChatSnapshot['stats'];
      const usage = stats?.contextUsage;
      const modelWindow = chat.state?.model?.contextWindow;
      const state = chat.state && usage && (!modelWindow || usage.contextWindow === modelWindow)
        ? { ...chat.state, contextUsage: usage } : chat.state;
      return { ...chat, stats, state };
    }
    case 'gui_session_options':
      return { ...chat, sessionOptions: { ...chat.sessionOptions, ...frame.options as ChatSnapshot['sessionOptions'] } };
    case 'gui_queue_recovered':
      return { ...chat, queueRecovery: frame.recovery as ChatSnapshot['queueRecovery'] };
    case 'gui_queue_received':
      return chat.queueRecovery?.id === frame.id ? { ...chat, queueRecovery: undefined } : chat;
    case 'gui_initial_sent':
      return { ...chat, info: { ...chat.info, initialPending: false, initialAccepted: true } };
    case 'gui_restore_draft':
      return { ...chat, info: { ...chat.info, initialPending: false }, result: 'error', error: String(frame.error), editorUpdate: {
        id: frame.id!, text: String(frame.text), images: frame.images as ImageAttachment[] | undefined,
        ...(frame.outcomeUnknown === true && { outcomeUnknown: true }),
      } };
    case 'gui_draft_sent':
      return chat.editorUpdate?.id === frame.editorUpdateId ? { ...chat, editorUpdate: undefined } : chat;
    case 'message_start':
    case 'message_update':
    case 'message_end': {
      const message = frame.message as AgentMessage;
      if (!message?.role || message.role === 'toolResult') return chat;
      const key = String(frame.messageId ?? (message.role + ':' + (message.timestamp ?? (chat.historyOffset ?? 0) + chat.transcript.length)));
      const item = { key, message };
      const pending = chat.partialMessage;
      const index = pending?.item.key === key ? pending.index : chat.transcript.findLastIndex(row => row.key === key);
      let orphanToolIds = chat.orphanToolIds;
      if (orphanToolIds?.length && Array.isArray(message.content)) orphanToolIds = orphanToolIds.filter(id => !calls(message, id));
      if (frame.type === 'message_update' && index !== -1) {
        if (pending && pending.index !== index) chat = commitPartial(chat);
        return { ...chat, orphanToolIds, partialMessage: { index, item } };
      }
      const transcript = chat.transcript.slice();
      if (pending) transcript[pending.index] = pending.item;
      if (index === -1) transcript.push(item);
      else transcript[index] = item;
      return { ...chat, orphanToolIds, transcript, partialMessage: undefined };
    }
    case 'tool_execution_start':
    case 'tool_execution_update':
    case 'tool_execution_end': {
      const id = String(frame.toolCallId);
      const previous = Object.hasOwn(chat.tools, id) ? chat.tools[id] : undefined;
      let orphanToolIds = chat.orphanToolIds;
      if (!previous && !(chat.partialMessage && calls(chat.partialMessage.item.message, id)) &&
        !chat.transcript?.findLast(row => calls(row.message, id))) {
        orphanToolIds = [...(orphanToolIds ?? []), id];
      }
      const tool: ToolRun = {
        id, name: String(frame.toolName ?? previous?.name ?? 'tool'),
        args: frame.args ?? previous?.args,
        result: frame.result ?? frame.partialResult ?? previous?.result,
        running: frame.type !== 'tool_execution_end',
        failed: Boolean(frame.isError),
      };
      if (tool.name === 'todo' && !tool.running && !tool.failed) {
        const todoPhases = todoSnapshot(frame.result);
        if (todoPhases) chat = withState(chat, { todoPhases });
      }
      return { ...chat, orphanToolIds, tools: { ...chat.tools, [id]: tool } };
    }
    case 'todo_auto_clear':
      return withState(chat, { todoPhases: [] });
    case 'command_output':
      return { ...chat, transcript: [...chat.transcript, {
        key: 'command:' + ((chat.historyOffset ?? 0) + chat.transcript.length), message: { role: 'command', content: String(frame.text) },
      }] };
    case 'agent_start':
      return { ...withState(chat, { isStreaming: true }), result: undefined, error: undefined };
    case 'agent_end':
      return frame.isTerminal === false ? chat : withState(commitPartial(chat), { isStreaming: false });
    case 'queue_update':
      return withState(chat, { queuedMessages: frame as unknown as Queue });
    case 'prompt_result': {
      const error = frame.error as { message?: string } | undefined;
      return {
        ...chat, result: String(frame.status), error: error?.message,
      };
    }
    case 'session_settled':
      return withState(commitPartial(chat), { isStreaming: false, isCompacting: false });
    case 'auto_compaction_start':
    case 'manual_compaction_start':
      return withState(chat, { isCompacting: true });
    case 'auto_compaction_end':
    case 'manual_compaction_end':
      return withState(chat, { isCompacting: false });
    case 'goal_updated':
      return frame.state || frame.goal === null
        ? withState(chat, { goal: (frame.state ?? null) as SessionState['goal'] }) : chat;
    case 'session_info_update':
      return { ...chat, info: { ...chat.info, title: String(frame.title ?? '') || undefined } };
    case 'available_commands_update':
      return { ...chat, commandsLoaded: Array.isArray(frame.commands), commands: (frame.commands ?? []) as ChatSnapshot['commands'] };
    case 'gui_loop_update':
      return { ...chat, promptLoop: frame.state as ChatSnapshot['promptLoop'] };
    case 'gui_agent_pause':
      return { ...chat, agentsPaused: frame.paused === true };
    case 'gui_dialog_closed':
      return { ...chat, dialogs: chat.dialogs.filter((dialog) => dialog.id !== frame.id) };
    case 'extension_ui_request':
      if (frame.method === 'cancel') return { ...chat, dialogs: chat.dialogs.filter((dialog) => dialog.id !== frame.targetId) };
      if (dialogMethods.has(String(frame.method))) return { ...chat, dialogs: [...chat.dialogs, frame] };
      if (frame.method === 'setStatus') return { ...chat, statuses: {
        ...chat.statuses, [String(frame.statusKey)]: typeof frame.statusText === 'string' ? frame.statusText : undefined,
      } };
      if (frame.method === 'setWidget') return { ...chat, widgets: {
        ...chat.widgets, [String(frame.widgetKey)]: {
          lines: Array.isArray(frame.widgetLines) ? frame.widgetLines.map(String) : [],
          position: frame.widgetPlacement === 'belowEditor' ? 'belowEditor' : 'aboveEditor',
        },
      } };
      if (frame.method === 'setTitle') return { ...chat, info: { ...chat.info, title: String(frame.title ?? '') || undefined } };
      if (frame.method === 'set_editor_text' && typeof frame.text === 'string' && frame.id) {
        return { ...chat, editorUpdate: { id: frame.id, text: frame.text, fromTree: true } };
      }
      return chat;
    case 'extension_error':
    case 'rpc_frame_error':
      return { ...chat, error: String(frame.error) };
    case 'btw_delta': {
      const record = chat.btw?.record;
      const delta = String(frame.delta ?? '');
      if (!record || frame.recordId !== record.id || !delta || latestBtwTurn(record).status !== 'running') return chat;
      const append = <T extends BtwTurn>(turn: T): T => ({ ...turn, answer: turn.answer + delta });
      if (record.followUps?.length) {
        const followUps = record.followUps.slice();
        followUps[followUps.length - 1] = append(followUps[followUps.length - 1]);
        return { ...chat, btw: { record: { ...record, followUps } } };
      }
      return { ...chat, btw: { record: append(record) } };
    }
    case 'btw_record': {
      const record = frame.record as BtwRecord | undefined;
      if (!record?.id) return chat;
      return { ...chat, btw: { record, inject: typeof frame.inject === 'string' && frame.inject.trim() ? frame.inject : undefined } };
    }
    case 'gui_btw_injected': {
      const record = chat.btw?.record;
      if (!record || record.id !== frame.recordId || latestBtwTurn(record).createdAt !== frame.turnCreatedAt) return chat;
      return { ...chat, btw: { record } };
    }
    case 'dictation_state':
      return { ...chat, dictation: { captureId: String(frame.captureId ?? ''), state: frame.state as DictationState['state'] } };
    case 'dictation_transcript':
      if (chat.dictation?.captureId && frame.captureId !== chat.dictation.captureId) return chat;
      return { ...chat, dictation: { ...chat.dictation, text: String(frame.text ?? '') } };
    case 'dictation_end': {
      if (chat.dictation?.captureId && frame.captureId !== chat.dictation.captureId) return chat;
      const error = typeof frame.error === 'string' ? frame.error : undefined;
      return { ...chat, dictation: error ? { ...chat.dictation, error } : undefined };
    }
    case 'live_phase': {
      const phase = frame.phase as LivePhase;
      return { ...chat, live: { ...(phase === 'connecting' ? undefined : chat.live), phase } };
    }
    case 'live_levels':
      return { ...chat, live: { ...chat.live, input: Number(frame.input ?? 0), output: Number(frame.output ?? 0) } };
    case 'live_transcript': {
      const line: LiveTranscriptLine = {
        role: frame.role === 'user' ? 'user' : 'assistant', turn: Number(frame.turn ?? 0),
        text: String(frame.text ?? ''), final: frame.final !== false,
      };
      const list = chat.live?.transcript ?? [];
      const index = list.findIndex((item) => item.role === line.role && item.turn === line.turn);
      const transcript = index === -1 ? [...list, line] : list.map((item, i) => i === index ? line : item);
      return { ...chat, live: { ...chat.live, transcript } };
    }
    case 'live_end': {
      const error = typeof frame.error === 'string' ? frame.error : undefined;
      return { ...chat, live: { ...chat.live, phase: undefined, end: { error } } };
    }
    case 'cleanse_update': {
      if (typeof frame.status !== 'string') return chat;
      const previous = frame.status === 'running' && !frame.line ? [] : chat.cleanse?.lines ?? [];
      return { ...chat, cleanse: { status: frame.status, lines: typeof frame.line === 'string'
        ? [...previous.slice(-199), frame.line] : previous } };
    }
    case 'notice':
      return { ...chat, notice: {
        level: String(frame.level ?? 'info'), message: String(frame.message ?? ''), source: frame.source as string | undefined,
      } };
    default:
      return chat;
  }
}

function withState(chat: ChatSnapshot, update: Partial<SessionState>): ChatSnapshot {
  return { ...chat, state: { ...chat.state, sessionId: chat.state?.sessionId ?? chat.info.sessionId, ...update } };
}
