import { canSwitchProfile } from './chat-policy';
import { historyPage } from './chat-history';
import { messageText } from './message-text';
import { HISTORY_PAGE_SIZE, isActiveAgent, type ChatSnapshot, type Envelope } from './types';

export interface SearchHit { index: number; key: string; snippet: string }
export interface SearchBatch { historyId: string; hits: SearchHit[]; next?: number }
export function canUnload(chat: ChatSnapshot) {
  return !!chat.historyId && !!chat.state && canSwitchProfile(chat) && !chat.info.codexLogin &&
    !chat.editorUpdate && !chat.partialMessage && !Object.values(chat.tools).some(tool => tool.running);
}

/** A page around a hit, independent of the client's live transcript and its page cursor. */
export function hitPage(chat: ChatSnapshot, { index, historyId, key }: Envelope) {
  if (!historyId || historyId !== chat.historyId || typeof index !== 'number' || !Number.isSafeInteger(index) ||
    !chat.transcript[index] || chat.transcript[index].key !== key) throw new Error('История изменилась. Повторите поиск.');
  const page = historyPage(chat, Math.min(chat.transcript.length, Math.max(HISTORY_PAGE_SIZE, index + HISTORY_PAGE_SIZE / 2)));
  const partial = chat.partialMessage;
  if (partial && partial.index >= page.historyOffset && partial.index < page.historyOffset + page.transcript.length) {
    page.transcript[partial.index - page.historyOffset] = partial.item;
  }
  return page;
}

/** No persistent searchable copy of messages or attachments. Yield to live RPC traffic during scans. */
export async function searchHistory(current: () => ChatSnapshot | undefined, frame: Envelope): Promise<SearchBatch> {
  const snapshot = current();
  const historyId = snapshot?.historyId;
  const needle = typeof frame.query === 'string' ? frame.query.trim().toLocaleLowerCase() : '';
  const start = frame.start ?? 0;
  if (!snapshot || !historyId || (frame.historyId !== undefined && frame.historyId !== historyId)) throw new Error('История изменилась.');
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 || start > snapshot.transcript.length ||
      !needle || needle.length > 512) throw new Error('Проверьте запрос и позицию поиска.');
  const hits: SearchHit[] = [];
  let stamp = performance.now();
  let index = start;
  for (; index < snapshot.transcript.length && hits.length < 200; index++) {
    if (performance.now() - stamp > 6) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (current()?.historyId !== historyId) throw new Error('История изменилась.');
      stamp = performance.now();
    }
    const item = snapshot.partialMessage?.index === index ? snapshot.partialMessage.item : snapshot.transcript[index];
    const text = messageText(item.message, snapshot.tools);
    const pos = text.toLocaleLowerCase().indexOf(needle);
    if (pos >= 0) hits.push({ index, key: item.key, snippet: text.slice(Math.max(0, pos - 50), pos + 110).replace(/\s+/g, ' ') });
  }
  return { historyId, hits, next: index < snapshot.transcript.length ? index : undefined };
}

export function chatMetrics(chat: ChatSnapshot, lastEvent: number, running: boolean) {
  const { info, state, subagents, transcript } = chat;
  const active = Object.values(subagents).filter(isActiveAgent).length;
  const quietMs = Date.now() - lastEvent;
  const busy = state?.isStreaming || active > 0 || state?.isCompacting;
  return { id: info.id, sessionId: info.sessionId, lastEvent, running, quietMs, active,
    quietWarning: !!busy && !chat.dialogs.length && !chat.agentsPaused && quietMs > 300_000,
    messages: transcript.length, queue: state?.queuedMessageCount ??
      (state?.queuedMessages?.steering.length ?? 0) + (state?.queuedMessages?.followUp.length ?? 0),
    model: state?.model?.id, speed: state?.tokensPerSecond, tokens: chat.stats?.tokens,
    unloadable: canUnload(chat) };
}
export function runtimeMetrics(chats: ReturnType<typeof chatMetrics>[], limit: number) {
  const { user, system } = process.cpuUsage();
  return { stamp: performance.now(), cpuMs: (user + system) / 1000, rss: process.memoryUsage.rss(), limit, chats };
}
export type RuntimeMetrics = ReturnType<typeof runtimeMetrics>;

export function processLimit(raw: string | undefined) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
