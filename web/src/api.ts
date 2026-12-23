import { activeProfileOf, MAX_RPC_REQUEST_BYTES, validResponse, type ChatInfo, type Envelope, type Frame, type GuiHelloFrame, type GuiSnapshotFrame, type GuiTabFrame } from '../../server/types';
import { relayRequestTimeout, rpcAdmissionUnknown } from '../../server/rpc-policy';

type Pending = { type: string; resolve(value: unknown): void; reject(error: Error): void; timer: number };

export interface ConnectionState { connected: boolean; attempt: number }

export class RpcClient {
  private socket?: WebSocket;
  private pending = new Map<string, Pending>();
  private sessions = new Map<string, ChatInfo>();
  private retry?: number;
  private delay = 300;
  private attempt = 0;
  private stopped = false;

  constructor(private receive: (frame: Envelope) => void, private connection: (state: ConnectionState) => void,
    private preferredChat: () => string | undefined) {}

  connect() {
    if (this.socket) return;
    window.clearTimeout(this.retry);
    this.stopped = false;
    const url = new URL('/ws', location.href);
    const chatId = this.preferredChat();
    if (chatId) url.searchParams.set('chatId', chatId);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    this.socket = socket;
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket || this.stopped) return;
      let frame: Envelope;
      try {
        frame = JSON.parse(data) as Envelope;
        if (!frame || typeof frame.type !== 'string') throw new Error();
      } catch {
        socket.close();
        return;
      }
      if (frame.type !== 'response') {
        if (frame.type === 'gui_hello') {
          this.sessions.clear();
          for (const { info } of (frame as GuiHelloFrame).tabs) this.sessions.set(info.id, info);
        } else if (frame.chatId) {
          if (frame.type === 'gui_tab') this.sessions.set(frame.chatId, (frame as GuiTabFrame).tab.info);
          else if (frame.type === 'gui_snapshot') this.sessions.set(frame.chatId, (frame as GuiSnapshotFrame).snapshot.info);
          else if (frame.type === 'gui_closed') this.sessions.delete(frame.chatId);
        }
        this.receive(frame);
        if (frame.type === 'gui_hello') {
          this.delay = 300;
          this.attempt = 0;
          this.connection({ connected: true, attempt: 0 });
        }
        return;
      }
      if (!frame.id) return;
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      this.pending.delete(frame.id);
      window.clearTimeout(pending.timer);
      if (!validResponse(frame, pending.type)) pending.reject(rpcAdmissionUnknown(pending.type, 'Некорректный ответ Relay.'));
      else if (frame.success) pending.resolve(frame.data);
      else pending.reject(new Error(frame.error ?? pending.type, { cause: frame.code }));
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.rejectPending();
      if (!this.stopped) {
        this.connection({ connected: false, attempt: ++this.attempt });
        this.retry = window.setTimeout(() => this.connect(), this.delay);
        this.delay = Math.min(4000, this.delay * 2);
      }
    };
  }

  // Обработчики и очистка эффектов старого экрана не должны обращаться к новой сессии той же вкладки.
  forSession(chatId?: string, sessionId?: string): Pick<RpcClient, 'request'> {
    if (!chatId || !sessionId) return this;
    return {
      request: (type, target, params, timeout) =>
        this.send(type, target, params, timeout, target === chatId ? sessionId : undefined),
    };
  }

  request<T = unknown>(type: string, chatId?: string, params?: Record<string, unknown>, timeout?: number): Promise<T> {
    return this.send(type, chatId, params, timeout);
  }

  private send<T>(type: string, chatId?: string, params: Record<string, unknown> = {}, timeout = relayRequestTimeout(type), owner?: string): Promise<T> {
    if (this.socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Нет соединения с сервером.'));
    const info = chatId ? this.sessions.get(chatId) : undefined;
    const current = info?.sessionId;
    const expectedSessionId = params.expectedSessionId ?? owner ?? current;
    if ((current && expectedSessionId !== current) || (owner && expectedSessionId !== owner)) {
      return Promise.reject(new Error('Сессия изменилась. Проверьте текущий чат.'));
    }
    // A profile switch keeps the session id. Reject old dialog actions even before React renders the new snapshot.
    if (params.expectedProfile !== undefined && (info?.status !== 'ready' || params.expectedProfile !== (activeProfileOf(info) ?? ''))) {
      return Promise.reject(new Error('Профиль изменился или ещё не готов. Проверьте текущий чат.'));
    }
    const id = typeof params.id === 'string' ? params.id : crypto.randomUUID();
    if (this.pending.has(id)) return Promise.reject(new Error('Запрос с этим id уже отправлен.'));
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const timer = window.setTimeout(() => {
      this.pending.delete(id);
      reject(rpcAdmissionUnknown(type, 'Сервер не ответил на ' + type + '.'));
    }, timeout);
    this.pending.set(id, { type, resolve: (value) => resolve(value as T), reject, timer });
    try {
      const frame: Frame = { ...params, type, chatId, id, expectedSessionId };
      const text = JSON.stringify(frame);
      // Большинство запросов укладываются в лимит даже при трёх байтах UTF-8 на кодовую единицу UTF-16.
      if (text.length * 3 >= MAX_RPC_REQUEST_BYTES && new Blob([text]).size >= MAX_RPC_REQUEST_BYTES) {
        throw new Error('Сообщение превышает 1 МиБ. Сократите текст или уберите часть вложений.');
      }
      this.socket.send(text);
    } catch (error) {
      this.pending.delete(id);
      window.clearTimeout(timer);
      reject(error);
    }
    return promise;
  }

  private rejectPending() {
    for (const { type, timer, reject } of this.pending.values()) {
      window.clearTimeout(timer);
      reject(rpcAdmissionUnknown(type, 'Соединение с Relay прервано.'));
    }
    this.pending.clear();
  }

  close() {
    this.stopped = true;
    window.clearTimeout(this.retry);
    const socket = this.socket;
    this.socket = undefined;
    this.rejectPending();
    socket?.close();
  }
}
