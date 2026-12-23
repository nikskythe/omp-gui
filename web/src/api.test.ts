import { expect, test } from 'bun:test';
import { RpcClient, type ConnectionState } from './api';
import { RPC_OUTCOME_UNKNOWN } from '../../server/rpc-policy';
import type { Envelope } from '../../server/types';

function browser(url: URL) {
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const oldLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: url });
  return () => {
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (oldLocation) Object.defineProperty(globalThis, 'location', oldLocation);
    else Reflect.deleteProperty(globalThis, 'location');
  };
}

test('a lost admission is not replayed; reconnect correlates responses and carries the current tab', async () => {
  const requests: Envelope[] = [];
  const preferred: (string | null)[] = [];
  const queued: Envelope[] = [];
  const server = Bun.serve<{ preferred: string | null }>({
    port: 0, hostname: '127.0.0.1',
    fetch(request, server) {
      const tab = new URL(request.url).searchParams.get('chatId');
      return server.upgrade(request, { data: { preferred: tab } }) ? undefined : new Response(null, { status: 426 });
    },
    websocket: {
      open(ws) {
        preferred.push(ws.data.preferred);
        ws.send(JSON.stringify({ type: 'gui_hello', tabs: [] }));
      },
      message(ws, raw) {
        const frame = JSON.parse(String(raw)) as Envelope;
        requests.push(frame);
        if (frame.type === 'prompt') { ws.close(); return; }
        if (frame.type === 'resume') {
          ws.send(JSON.stringify({ type: 'response', id: frame.id, command: frame.type, success: false,
            error: 'Неизвестный результат.', code: RPC_OUTCOME_UNKNOWN }));
          return;
        }
        queued.push(frame);
        if (queued.length === 2) for (const item of queued.reverse()) {
          ws.send(JSON.stringify({ type: 'response', id: item.id, success: true, data: item.type }));
        }
      },
    },
  });
  const restore = browser(server.url);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const connections: ConnectionState[] = [];
  let tab = 'first';
  const client = new RpcClient(() => {}, state => {
    connections.push(state);
    if (state.connected) (connections.length === 1 ? first : second).resolve();
  }, () => tab);
  try {
    client.connect();
    await first.promise;
    tab = 'second';
    await expect(client.request('prompt', 'first', { message: 'save' }, 1500)).rejects.toMatchObject({ cause: RPC_OUTCOME_UNKNOWN });
    await second.promise;
    const state = client.request('get_state', tab, { id: 'state' }, 1500);
    await expect(client.request('get_state', tab, { id: 'state' }, 1500)).rejects.toThrow('уже отправлен');
    const stats = client.request('get_session_stats', tab, {}, 1500);
    expect(await Promise.all([state, stats])).toEqual(['get_state', 'get_session_stats']);
    await expect(client.request('resume', tab, {}, 1500)).rejects.toMatchObject({ cause: RPC_OUTCOME_UNKNOWN });
    expect(preferred).toEqual(['first', 'second']);
    expect(requests.map(request => request.type)).toEqual(['prompt', 'get_state', 'get_session_stats', 'resume']);
  } finally {
    client.close();
    await server.stop(true);
    restore();
  }
});

test('RPC учитывает сессию каждой вкладки и не переносит старые действия в новую сессию', async () => {
  const requests: Envelope[] = [];
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(request, server) {
      return server.upgrade(request) ? undefined : new Response(null, { status: 426 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: 'gui_hello', tabs: [
          { info: { id: 'a', sessionId: 'first' } }, { info: { id: 'b', sessionId: 'other' } },
        ] }));
      },
      message(ws, raw) {
        const frame = JSON.parse(String(raw)) as Envelope;
        requests.push(frame);
        const { chatId, id, type } = frame;
        if (type === 'new_session') {
          ws.send(JSON.stringify({ type: 'gui_tab', chatId, tab: { info: { id: chatId, sessionId: 'second' } } }));
        } else if (type === 'fork') {
          ws.send(JSON.stringify({ type: 'gui_snapshot', chatId, snapshot: { info: { id: chatId, sessionId: 'third' } } }));
        } else if (type === 'gui_close') {
          ws.send(JSON.stringify({ type: 'gui_closed', chatId }));
        }
        ws.send(JSON.stringify({ type: 'response', id, command: type, success: true }));
      },
    },
  });
  const restore = browser(server.url);
  const ready = Promise.withResolvers<void>();
  const client = new RpcClient(() => {}, state => { if (state.connected) ready.resolve(); }, () => 'a');
  try {
    client.connect();
    await ready.promise;
    const first = client.forSession('a', 'first');
    await first.request('gui_close', 'b', { confirmed: true });
    await first.request('set_session_name', 'a', { name: 'Проект' });
    await first.request('new_session', 'a');
    await expect(first.request('live_stop', 'a')).rejects.toThrow('Сессия изменилась');
    await expect(first.request('gui_loop_pause', 'a')).rejects.toThrow('Сессия изменилась');
    await expect(first.request('gui_close', 'a', { expectedSessionId: 'second' })).rejects.toThrow('Сессия изменилась');
    await client.request('resume', 'a');
    await client.request('fork', 'a');
    const third = client.forSession('a', 'third');
    await expect(third.request('gui_close', 'a', { expectedSessionId: 'second' })).rejects.toThrow('Сессия изменилась');
    await third.request('bash', 'a', { command: 'pwd' });
    await client.request('set_fast_mode', 'a', { enabled: true });
    await third.request('gui_list_sessions');
    expect(requests.map(({ type, chatId, expectedSessionId }) => [type, chatId, expectedSessionId])).toEqual([
      ['gui_close', 'b', 'other'], ['set_session_name', 'a', 'first'], ['new_session', 'a', 'first'],
      ['resume', 'a', 'second'], ['fork', 'a', 'second'], ['bash', 'a', 'third'],
      ['set_fast_mode', 'a', 'third'], ['gui_list_sessions', undefined, undefined],
    ]);
  } finally {
    client.close();
    await server.stop(true);
    restore();
  }
});
