import { agentsFromToolResult } from './agent-events';
import type { OmpProcess } from './omp-process';
import { HISTORY_PAGE_SIZE, type AgentMessage, type ChatSnapshot, type HistoryPage, type SessionState } from './types';

export function historyPage(chat: ChatSnapshot, before: number): HistoryPage {
  const historyOffset = Math.max(0, before - HISTORY_PAGE_SIZE);
  const transcript = chat.transcript.slice(historyOffset, before);
  const tools: ChatSnapshot['tools'] = Object.create(null);
  for (const { message } of transcript) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'toolCall' && part.id && Object.hasOwn(chat.tools, part.id)) tools[part.id] = chat.tools[part.id];
    }
  }
  return { historyId: chat.historyId!, historyOffset, transcript, tools };
}

/** Keep the complete OMP timeline server-side; only transfer the visible tail and live tools. */
export function tailSnapshot(chat: ChatSnapshot): ChatSnapshot {
  if (chat.transcript.length <= HISTORY_PAGE_SIZE) return chat;
  const page = historyPage(chat, chat.transcript.length);
  const partial = chat.partialMessage;
  if (partial && partial.index < page.historyOffset) return chat;
  for (const id of chat.orphanToolIds ?? []) page.tools[id] = chat.tools[id];
  for (const id in chat.tools) if (chat.tools[id].running) page.tools[id] = chat.tools[id];
  if (partial && Array.isArray(partial.item.message.content)) {
    for (const part of partial.item.message.content) {
      if (part.type === 'toolCall' && part.id && Object.hasOwn(chat.tools, part.id)) page.tools[part.id] = chat.tools[part.id];
    }
  }
  return { ...chat, ...page, partialMessage: partial && { index: partial.index - page.historyOffset, item: partial.item } };
}

export async function readSessionState(omp: OmpProcess): Promise<SessionState> {
  const state = await omp.request<SessionState>('get_state');
  if (typeof state?.sessionId !== 'string' || !state.sessionId) throw new Error('OMP не сообщил ID открытой сессии.');
  return state;
}

export async function loadTranscript(omp: OmpProcess) {
  const transcript: ChatSnapshot['transcript'] = [];
  const tools: ChatSnapshot['tools'] = Object.create(null);
  const subagents: ChatSnapshot['subagents'] = Object.create(null);
  const calls = new Map<string, string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page: { messages: AgentMessage[]; nextCursor?: string } = await omp.request('get_messages_page', { cursor, limit: 50 });
    if (!Array.isArray(page?.messages) || (page.nextCursor && (typeof page.nextCursor !== 'string' || cursors.has(page.nextCursor)))) {
      throw new Error('Некорректная страница переписки OMP.');
    }
    for (const message of page.messages) {
      if (message.role === 'toolResult' && message.toolCallId) {
        tools[message.toolCallId] = {
          id: message.toolCallId, name: message.toolName ?? 'tool', result: { content: message.content, details: message.details },
          running: false, failed: message.isError,
        };
        if (message.toolName === 'task') for (const agent of agentsFromToolResult({ details: message.details }, subagents, true)) {
          subagents[agent.id] = agent;
        }
      } else {
        if (Array.isArray(message.content)) for (const part of message.content) {
          if (part.type === 'toolCall' && part.id) calls.set(part.id, part.name ?? 'tool');
        }
        transcript.push({ key: 'history:' + transcript.length, message });
      }
    }
    cursor = page.nextCursor;
    if (cursor) cursors.add(cursor);
  } while (cursor);
  for (const [id, name] of calls) {
    if (!tools[id]) tools[id] = { id, name, running: false, interrupted: true };
  }
  return { historyId: crypto.randomUUID(), transcript, tools, subagents, orphanToolIds: Object.keys(tools).filter(id => !calls.has(id)) };
}
