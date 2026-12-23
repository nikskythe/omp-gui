import { expect, test } from 'bun:test';
import type { ChatSnapshot, ChatTab, Envelope, GuiHelloFrame, GuiSnapshotFrame, GuiTabFrame } from '../../server/types';
import { workspaceReducer } from './state';

function tab(id: string, title: string): ChatTab {
  return {
    info: { id, sessionId: 'session-' + id, cwd: '.', approval: 'always-ask', status: 'ready' },
    title, streaming: false, compacting: false, waiting: false, hasActiveAgents: false,
  };
}

function hello(tabs: ChatTab[], activeChatId: string): GuiHelloFrame {
  return { type: 'gui_hello', cwd: '.', restartable: true, tabs, activeChatId };
}

function snapshot(chat: ChatTab, text: string): GuiSnapshotFrame {
  const snapshot: ChatSnapshot = {
    info: chat.info, transcript: [{ key: 'reply', message: { role: 'assistant', content: text } }],
    tools: {}, subagents: {}, dialogs: [], commands: [], statuses: {}, widgets: {},
  };
  return { type: 'gui_snapshot', chatId: chat.info.id, snapshot };
}

function workspace() {
  let state: Parameters<typeof workspaceReducer>[0] = {
    tabs: {}, chats: {}, cwd: '', restartable: false, unread: new Set(),
  };
  return (frame: Envelope) => state = workspaceReducer(state, frame);
}

test('an unhydrated tab can finish in the background and be selected by its summary', () => {
  const send = workspace();
  const active = tab('a', 'Active');
  const background = tab('b', 'Background');
  send(hello([active], 'a'));
  send(snapshot(active, 'Previously open'));
  send({ type: 'gui_tab', tab: background, chatId: 'b' } satisfies GuiTabFrame);
  send({ type: 'gui_tab', tab: { ...background, waiting: true }, chatId: 'b' } satisfies GuiTabFrame);
  const waiting = send({ type: 'extension_ui_request', method: 'ask', chatId: 'b' });
  expect(waiting.active).toBe('a');
  expect(waiting.tabs.b?.waiting).toBe(true);
  expect(waiting.chats.b).toBeUndefined();

  const settled = send({ type: 'session_settled', chatId: 'b' });
  expect([...settled.unread]).toEqual(['b']);
  expect(settled.completion?.title).toBe('Background');
  const selected = send({ type: 'activate', chatId: 'b' });
  expect(selected.active).toBe('b');
  expect([...selected.unread]).toEqual([]);

  send(snapshot(background, 'Exact at hydration'));
  send({ type: 'message_update', chatId: 'b', messageId: 'reply', message: { role: 'assistant', content: 'Partial' } });
  const final = send({ type: 'message_end', chatId: 'b', messageId: 'reply', message: { role: 'assistant', content: 'Final' } });
  expect(final.chats.b?.transcript.map(item => item.message.content)).toEqual(['Final']);
});

test('reconnect discards cached history, and a late snapshot cannot bring back a closed tab', () => {
  const send = workspace();
  const active = tab('a', 'Active');
  const background = tab('b', 'Background');
  const removed = tab('c', 'Closed while offline');
  send(hello([active, background, removed], 'a'));
  send(snapshot(background, 'Stale background reply'));
  send(snapshot(removed, 'Stale closed reply'));
  send({ type: 'session_settled', chatId: 'c' });

  const reconnected = send(hello([active, background], 'a'));
  expect(Object.keys(reconnected.tabs)).toEqual(['a', 'b']);
  expect(reconnected.chats.b).toBeUndefined();
  expect(reconnected.unread.has('c')).toBe(false);
  send(snapshot(active, 'New active reply'));
  const fallback = send({ type: 'gui_closed', chatId: 'a' });
  expect(fallback.active).toBe('b');
  expect(fallback.chats.b).toBeUndefined();
  const late = send(snapshot(active, 'Late reply'));
  expect(late.tabs.a).toBeUndefined();
  expect(late.chats.a).toBeUndefined();
});

test('release acknowledgement preserves a re-selected tab and permits a fresh snapshot', () => {
  const send=workspace(); const a=tab('a','A'), b=tab('b','B');
  send(hello([a,b],'a')); send(snapshot(a,'old')); send(snapshot(b,'kept'));
  send({type:'activate',chatId:'b'}); send({type:'activate',chatId:'a'});
  const state=send({type:'gui_released',chatId:'a'});
  expect(state.active).toBe('a'); expect(state.chats.a).toBeUndefined();
  expect(state.chats.b.transcript[0].message.content).toBe('kept');
  expect(send(snapshot(a,'fresh')).chats.a.transcript[0].message.content).toBe('fresh');
});
