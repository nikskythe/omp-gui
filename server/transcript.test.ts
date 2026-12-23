import { expect, test } from 'bun:test';
import { applyFrame } from './transcript';
import { canDispatch, canSwitchProfile } from './chat-policy';
import { latestBtwTurn, type BtwRecord, type BtwTurn, type ChatSnapshot } from './types';

function emptyChat(): ChatSnapshot {
  return {
    info: { id: 'tab', sessionId: 'session', cwd: '.', approval: 'always-ask', status: 'ready' },
    transcript: [], tools: {}, subagents: {}, dialogs: [], commands: [], statuses: {}, widgets: {},
  };
}

test('a scheduled request must not be handed to the volatile queue or a busy session', () => {
  const chat = emptyChat();
  expect(canDispatch(chat)).toBe(true);
  for (const state of [
    { isStreaming: true }, { isCompacting: true }, { queuedMessageCount: 1 }, { hasPendingAsyncWork: true }, { isSettled: false },
    { queuedMessages: { steering: ['one'], followUp: [] } }, { queuedMessages: { steering: [], followUp: ['two'] } },
  ]) expect(canDispatch({ ...chat, state: { sessionId: 'session', ...state } })).toBe(false);
  expect(canDispatch({ ...chat, agentsPaused: true })).toBe(false);
  expect(canDispatch({ ...chat, cleanse: { status: 'running', lines: [] } })).toBe(false);
});

test('profile changes wait for the full turn, pending follow-ups and recovery of queued input', () => {
  let chat = applyFrame(emptyChat(), { type: 'agent_start' });
  expect(canSwitchProfile(chat)).toBe(false);
  chat = applyFrame(chat, { type: 'agent_end', isTerminal: false });
  expect(canSwitchProfile(chat)).toBe(false);
  chat = applyFrame(chat, { type: 'queue_update', steering: [], followUp: ['another question'] });
  chat = applyFrame(chat, { type: 'session_settled' });
  expect(canSwitchProfile(chat)).toBe(false);
  chat = applyFrame(chat, { type: 'queue_update', steering: [], followUp: [] });
  chat = applyFrame(chat, { type: 'gui_queue_recovered', recovery: { id: 'queued', items: [{ text: 'another question' }] } });
  expect(canSwitchProfile(chat)).toBe(false);
  chat = applyFrame(chat, { type: 'gui_queue_received', id: 'queued' });
  expect(canSwitchProfile(chat)).toBe(true);
});

test('todo results advance the board during a turn, without applying previews or rejected changes', () => {
  let chat = applyFrame(emptyChat(), { type: 'agent_start' });
  const first = [{ name: 'Ревью', tasks: [{ content: 'Логи', status: 'in_progress' }, { content: 'Сеть', status: 'pending' }] }];
  const next = [{ name: 'Ревью', tasks: [{ content: 'Логи', status: 'completed' }, { content: 'Сеть', status: 'in_progress' }] }];
  const end = { type: 'tool_execution_end', toolName: 'todo', toolCallId: 'init', result: { details: { phases: first } } };
  chat = applyFrame(chat, end);
  expect(chat.state?.todoPhases).toEqual(first);
  const advance = { ...end, toolCallId: 'done', result: { details: { phases: next } } };
  for (const frame of [
    { ...advance, type: 'tool_execution_update' },
    { ...advance, toolName: 'task' },
    { ...advance, isError: true },
    { ...advance, result: { details: { phases: next, uncommitted: 'stale' } } },
    { ...advance, result: { details: { phases: [{ name: 'Ревью' }] } } },
  ]) {
    expect(applyFrame(chat, frame).state?.todoPhases).toEqual(first);
  }
  chat = applyFrame(chat, advance);
  expect(chat.state).toMatchObject({ isStreaming: true, todoPhases: next });
  expect(chat.tools.done.running).toBe(false);
  expect(applyFrame(chat, { ...end, result: { details: { phases: [] } } }).state?.todoPhases).toEqual([]);
  expect(applyFrame(chat, { type: 'todo_auto_clear' }).state?.todoPhases).toEqual([]);
});

test('streamed calls replace orphan cards, and switching rows preserves the last partial', () => {
  const frame = (messageId: string, content: string) => ({ type: 'message_update', messageId, message: { role: 'assistant', content } });
  let chat = applyFrame(emptyChat(), frame('one', 'a'));
  chat = applyFrame(chat, frame('two', 'b'));
  chat = applyFrame(chat, { type: 'tool_execution_start', toolCallId: 't' });
  expect(chat.orphanToolIds).toEqual(['t']);
  chat = applyFrame(chat, { type: 'message_update', messageId: 'one',
    message: { role: 'assistant', content: [{ type: 'toolCall', id: 't' }] } });
  expect(chat.orphanToolIds).toEqual([]);
  chat = applyFrame(chat, frame('two', 'completed'));
  chat = applyFrame(chat, { type: 'session_settled' });
  expect(chat.transcript.map(row => row.message.content)).toEqual([[{ type: 'toolCall', id: 't' }], 'completed']);
  expect(chat.partialMessage).toBeUndefined();
});

test('a streamed follow-up does not rewrite the root answer, and a late delta cannot reopen it', () => {
  const root: BtwRecord = {
    id: 'topic', leafId: null, question: 'What changed?', answer: 'The scanner.',
    status: 'complete', createdAt: 1, updatedAt: 2,
  };
  const followUp: BtwTurn = { question: 'Which scanner?', answer: '', status: 'running', createdAt: 3, updatedAt: 3 };
  let chat = applyFrame(emptyChat(), { type: 'btw_record', record: { ...root, followUps: [followUp] } });
  chat = applyFrame(chat, { type: 'btw_delta', recordId: root.id, delta: 'The file ' });
  chat = applyFrame(chat, { type: 'btw_delta', recordId: root.id, delta: 'scanner.' });
  expect(chat.btw?.record.answer).toBe('The scanner.');
  expect(latestBtwTurn(chat.btw!.record).answer).toBe('The file scanner.');

  const complete = { ...followUp, answer: 'The file scanner.', status: 'complete', updatedAt: 4 };
  chat = applyFrame(chat, { type: 'btw_record', record: { ...root, followUps: [complete] }, inject: 'Review the scanner.' });
  chat = applyFrame(chat, { type: 'btw_delta', recordId: root.id, delta: 'stale' });
  chat = applyFrame(chat, { type: 'gui_btw_injected', recordId: root.id, turnCreatedAt: root.createdAt });
  expect(latestBtwTurn(chat.btw!.record)).toMatchObject({ status: 'complete', answer: 'The file scanner.' });
  expect(chat.btw?.inject).toBe('Review the scanner.');

  chat = applyFrame(chat, { type: 'gui_btw_injected', recordId: root.id, turnCreatedAt: followUp.createdAt });
  expect(chat.btw?.inject).toBeUndefined();
  expect(chat.btw?.record.followUps).toHaveLength(1);
});

test('a new voice call does not inherit the previous call’s transcript or error', () => {
  let chat = applyFrame(emptyChat(), { type: 'live_phase', phase: 'connecting' });
  chat = applyFrame(chat, { type: 'live_transcript', role: 'user', turn: 1, text: 'Previous call' });
  chat = applyFrame(chat, { type: 'live_end', error: 'Peer closed' });
  expect(chat.live?.transcript?.[0]?.text).toBe('Previous call');
  expect(chat.live?.end?.error).toBe('Peer closed');

  chat = applyFrame(chat, { type: 'live_phase', phase: 'connecting' });
  chat = applyFrame(chat, { type: 'live_transcript', role: 'user', turn: 1, text: 'New call' });
  expect(chat.live?.end).toBeUndefined();
  expect(chat.live?.transcript?.map((row) => row.text)).toEqual(['New call']);
});

test('a late send cannot discard a newer restored draft', () => {
  const image = { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' };
  let chat = applyFrame(emptyChat(), { type: 'gui_restore_draft', id: 'later', text: 'New draft', images: [image], error: 'Model unavailable' });
  chat = applyFrame(chat, { type: 'gui_draft_sent', editorUpdateId: 'earlier' });
  expect(chat.editorUpdate).toMatchObject({ text: 'New draft', images: [image] });
  chat = applyFrame(chat, { type: 'gui_draft_sent', editorUpdateId: 'later' });
  expect(chat.editorUpdate).toBeUndefined();
});
