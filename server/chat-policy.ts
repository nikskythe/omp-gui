import { isActiveAgent, latestBtwTurn, type ChatSnapshot } from './types';

export const interruptsTurn = ['abort', 'abort_and_prompt', 'abort_and_restore_queue', 'abort_and_deliver_queue'];

/** Work owned by OMP, independent of how many foreground RPCs have already returned. */
export function hasWork(chat: ChatSnapshot) {
  const state = chat.state;
  return !!(chat.info.initialPending || state?.isStreaming || state?.isCompacting || chat.dialogs.length ||
    chat.cleanse?.status === 'running' || Object.values(chat.subagents).some(isActiveAgent));
}

export function canSwitchProfile(chat: ChatSnapshot) {
  return canDispatch(chat) && !chat.queueRecovery && !chat.state?.vibe && !chat.state?.goal?.enabled &&
    (!chat.live?.phase || chat.live.phase === 'error') && !chat.dictation?.state &&
    (!chat.btw?.record || latestBtwTurn(chat.btw.record).status !== 'running');
}

export function canDispatch(chat: ChatSnapshot) {
  const { state, promptLoop } = chat;
  return chat.info.status === 'ready' && !chat.agentsPaused && !hasWork(chat) &&
    promptLoop?.status !== 'running' && promptLoop?.status !== 'paused' && !state?.hasPendingAsyncWork &&
    state?.isSettled !== false && !state?.queuedMessageCount && !state?.queuedMessages?.steering?.length && !state?.queuedMessages?.followUp?.length;
}
