import { resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ChatManager } from './chats';
import { errorText } from './omp-process';
import { closeTerminals, TerminalSession } from './terminal';
import { MAX_RPC_REQUEST_BYTES, type Envelope, type GuiTabFrame, type ResponseFrame } from './types';
import { AUTH_MAX_BYTES, requestPolicy, unauthorized } from './http-policy';
import { listOauthProviders, providerUsage, readDeadAccounts } from './usage';
import { RESTART_MESSAGE, SHUTDOWN_MESSAGE } from './lifecycle';
import { videoRequest } from './video';
import { MAX_VIDEO_BYTES } from './video-types';
import { codexSharing } from './codex-sharing';
import { migrateOnColdStart } from './codex-vault';
import { startCouncil } from './council';

await migrateOnColdStart();

const dist = resolve(import.meta.dir, '../web/dist');
const index = resolve(dist, 'index.html');
// Зафиксировать сборку до запуска слушателя, а не перечитывать при каждом запросе.
const buildId = await Bun.file(index).text().then(
  html => /<meta name="relay-build-id" content="([^"]+)">/.exec(html)?.[1] ?? null,
  (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  },
);
const port = Number(process.env.OMP_GUI_PORT ?? 3777);
const devPort = Number(process.env.OMP_VITE_PORT ?? 5173);
const generation = crypto.randomUUID();
// A usage probe can rotate OAuth credentials. Allow an update restart without automatic probes.
const manualUsage = process.env.OMP_GUI_MANUAL_USAGE === '1';
const { OMP_GUI_TOKEN: token } = process.env;
// Do not pass the browser credential to OMP/terminal child processes.
delete process.env.OMP_GUI_TOKEN;
const policy = requestPolicy(port, devPort, process.env.OMP_GUI_ORIGINS, token);
const supervised = typeof process.send === 'function';
let stopping = false;
let restarting = false;

type SocketData = (
  | { kind: 'workspace'; preferred: string | null; local: boolean }
  | { kind: 'terminal'; chatId: string | null; terminal?: TerminalSession }
) & { expiresAt: number | null; expiryTimer?: ReturnType<typeof setTimeout> };
type Socket = Bun.ServerWebSocket<SocketData>;
const sockets = new Map<Socket, Set<string>>();
const liveOwners = new Map<string, { socket: Socket }>();
const send = (ws: Socket, frame: Envelope) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
};
const manager = new ChatManager((frame) => {
  const { chatId, type } = frame;
  const tab = type === 'gui_tab' ? (frame as GuiTabFrame).tab : undefined;
  if (chatId && (type === 'live_end' || type === 'gui_closed' || (tab && tab.info.status !== 'ready'))) liveOwners.delete(chatId);
  // Workspace metadata and transient notifications are useful before a tab's transcript is loaded.
  const workspaceEvent = type === 'gui_tab' || type === 'gui_closed' || type === 'session_settled' ||
    type === 'session_info_update' || type === 'notice' || (type === 'extension_ui_request' && frame.method === 'notify');
  let json: string | undefined;
  for (const [ws, hydrated] of sockets) {
    if (chatId && type === 'gui_closed') hydrated.delete(chatId);
    if (ws.readyState === WebSocket.OPEN && (!chatId || workspaceEvent || hydrated.has(chatId))) {
      ws.send(json ??= JSON.stringify(frame));
    }
  }
}, () => {
  if (restarting || stopping) return;
  restarting = true;
  if (supervised && process.connected) process.send?.(RESTART_MESSAGE);
  // Let the RPC acknowledgement reach the requester while this listener is still open.
  setTimeout(() => void stop(0, true), 50);
});

const STATIC_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};
/** Vite emits content-hashed names under /assets, so they never change and can be cached forever. */
const compressed = new Map<string, { mtimeMs: number; size: number; body: Uint8Array<ArrayBuffer> }>();
async function staticFile(target: string, pathname: string, host: string, request: Request) {
  const file = Bun.file(target);
  const info = await file.stat();
  const type = STATIC_TYPES[target.slice(target.lastIndexOf('.')).toLowerCase()];
  const gzip = type !== undefined && /\bgzip\b/.test(request.headers.get('accept-encoding') ?? '');
  const headers: Record<string, string> = {
    ...policy.securityHeaders(host),
    'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-store',
  };
  if (!gzip) return new Response(file, { headers });
  headers['Content-Type'] = type;
  headers['Content-Encoding'] = 'gzip';
  headers.Vary = 'Accept-Encoding';
  const cached = compressed.get(target);
  if (cached?.mtimeMs === info.mtimeMs && cached.size === info.size) return new Response(cached.body, { headers });
  const body = new Uint8Array(gzipSync(new Uint8Array(await file.arrayBuffer())));
  compressed.set(target, { mtimeMs: info.mtimeMs, size: info.size, body });
  return new Response(body, { headers });
}

const server = Bun.serve<SocketData>({
  hostname: '127.0.0.1',
  port,
  maxRequestBodySize: MAX_VIDEO_BYTES + MAX_RPC_REQUEST_BYTES,
  async fetch(request, server) {
    const url = new URL(request.url);
    const host = request.headers.get('host') ?? url.host;
    if (!policy.hosts.has(host)) return new Response('Forbidden', { status: 403 });
    if (url.pathname === '/video') {
      if (policy.sessionExpiry(request) === undefined) return unauthorized();
      if (request.method === 'POST' && (!policy.permitsOrigin(request.headers.get('origin'), host) ||
        (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin'))) {
        return new Response('Forbidden', {status:403});
      }
      server.timeout(request, 0);
      return videoRequest(request);
    }
    if (url.pathname === '/auth/session') {
      const length = request.headers.get('content-length');
      if (Number(length) > AUTH_MAX_BYTES || request.body && length === null) return new Response('Payload too large', {status:413});
      return policy.auth(request, host);
    }
    if (url.pathname === '/ws' || url.pathname === '/terminal') {
      if (!policy.permitsOrigin(request.headers.get('origin'), host)) return new Response('Forbidden', { status: 403 });
      const expiresAt = policy.sessionExpiry(request);
      if (expiresAt === undefined) return unauthorized();
      const chatId = url.searchParams.get('chatId');
      const data: SocketData = url.pathname === '/terminal'
        ? { kind: 'terminal', chatId, expiresAt }
        : { kind: 'workspace', preferred: chatId, expiresAt, local: policy.localOrigin(request.headers.get('origin'), host) };
      if (server.upgrade(request, { data })) return;
      return new Response('WebSocket required', { status: 426 });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    if (url.pathname === '/healthz') {
      return Response.json({ app: 'omp-workspace', generation, buildId, manualUsage, ready: await Bun.file(index).exists() }, {
        headers: { 'Cache-Control': 'no-store' },
      });
    }
    if (url.pathname === '/usage') {
      if (policy.sessionExpiry(request) === undefined) return unauthorized();
      if (manualUsage && url.searchParams.get('refresh') !== '1') {
        return Response.json({ error: 'Автоопрос отключён. Для ручной проверки нажмите «Обновить лимиты».' },
          { status: 503, headers: { 'Cache-Control': 'no-store' } });
      }
      const provider = url.searchParams.get('provider') ?? 'openai-codex';
      const profile = url.searchParams.get('profile') ?? undefined;
      try {
        const usage = await providerUsage(provider, profile, url.searchParams.get('refresh') === '1');
        return Response.json({ ...usage, deadAccounts: readDeadAccounts(provider, profile) }, { headers: { 'Cache-Control': 'no-store' } });
      } catch (error) {
        return Response.json({ error: errorText(error) }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
      }
    }
    if (url.pathname.startsWith('/exports/')) {
      if (policy.sessionExpiry(request) === undefined) return unauthorized();
      const data = request.method === 'GET' && manager.download(url.pathname.slice('/exports/'.length));
      return data
        ? new Response(data, { headers: {
          'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="omp-session.html"', 'Cache-Control': 'no-store',
        } })
        : new Response('Экспорт недоступен', { status: 404 });
    }
    let pathname: string;
    try { pathname = decodeURIComponent(url.pathname); }
    catch { return new Response('Bad request', { status: 400 }); }
    const target = resolve(dist, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!target.startsWith(dist + sep)) return new Response('Forbidden', { status: 403 });
    if (await Bun.file(target).exists()) return staticFile(target, pathname, host, request);
    return new Response(pathname === '/' ? 'Сначала выполните bun run build или запустите bun run dev.' : 'Not found', {
      status: 404, headers: policy.securityHeaders(host),
    });
  },
  websocket: {
    maxPayloadLength: MAX_RPC_REQUEST_BYTES,
    idleTimeout: 0,
    closeOnBackpressureLimit: true,
    open(ws) {
      if (ws.data.expiresAt !== null) {
        ws.data.expiryTimer = setTimeout(() => ws.close(1008, 'Session expired'), ws.data.expiresAt - Date.now()).unref();
      }
      if (ws.data.kind === 'terminal') {
        try {
          ws.data.terminal = new TerminalSession(manager.terminalTarget(ws.data.chatId));
          ws.data.terminal.open(ws);
        } catch (error) {
          ws.send(JSON.stringify({ type: 'error', message: errorText(error) }));
          ws.close(1011, 'Terminal error');
        }
        return;
      }
      const hydrated = new Set<string>();
      sockets.set(ws, hydrated);
      manager.subscribe(ws.data.preferred, (frame) => {
        if (frame.type === 'gui_snapshot') hydrated.add(frame.chatId);
        send(ws, frame);
      });
    },
    close(ws) {
      clearTimeout(ws.data.expiryTimer);
      if (ws.data.kind === 'terminal') return ws.data.terminal?.close();
      sockets.delete(ws);
      if (stopping) return;
      for (const [chatId, owner] of liveOwners) {
        if (owner.socket !== ws) continue;
        void manager.handle({ type: 'live_stop', chatId }).catch(() => {}).finally(() => {
          if (liveOwners.get(chatId) === owner) liveOwners.delete(chatId);
        });
      }
    },
    async message(ws, raw) {
      if (ws.data.kind === 'terminal') return ws.data.terminal?.message(raw);
      let frame: Envelope;
      try {
        frame = JSON.parse(String(raw));
        if (!frame || typeof frame.type !== 'string' || !frame.type || typeof frame.id !== 'string' || !frame.id ||
          (frame.chatId !== undefined && typeof frame.chatId !== 'string')) throw new Error();
      } catch {
        ws.close(1007, 'Invalid frame');
        return;
      }
      const response: ResponseFrame = { type: 'response', id: frame.id, command: frame.type, success: false };
      const { chatId, type } = frame;
      let claimed: { socket: Socket } | undefined;
      try {
        if (chatId && (type === 'live_start' || type === 'live_connect')) {
          if (liveOwners.has(chatId)) throw new Error('В этом чате уже есть голосовое соединение.');
          claimed = { socket: ws };
          liveOwners.set(chatId, claimed);
        }
        if (chatId && (type === 'live_stop' || type === 'live_mute')) {
          const owner = liveOwners.get(chatId);
          if (owner && owner.socket !== ws) throw new Error('Голосовое соединение открыто в другом окне.');
        }
        if (type === 'gui_codex_sharing') {
          response.data = await codexSharing(frame.action, ws.data.local);
        } else if (type === 'gui_release_snapshot') {
          // Ordered before any re-subscription. Only this browser drops its cache, never an OMP process.
          if (chatId && sockets.get(ws)?.has(chatId) && manager.canUnload(chatId, frame.expectedSessionId)) {
            sockets.get(ws)?.delete(chatId);
            send(ws, { type: 'gui_released', chatId });
          }
        } else if (type === 'gui_get_snapshot') {
          const hydrated = sockets.get(ws)!;
          if (!chatId || !hydrated.has(chatId)) manager.sendSnapshot(chatId, (snapshot) => {
            hydrated.add(snapshot.chatId);
            send(ws, snapshot);
          });
        } else {
          response.data = await manager.handle(frame);
          if (type === 'gui_restart_relay') response.data = { accepted: true, generation };
        }
        response.success = true;
        if (type === 'live_stop' && chatId && liveOwners.get(chatId)?.socket === ws) liveOwners.delete(chatId);
      } catch (error) {
        if (claimed && chatId && liveOwners.get(chatId) === claimed) liveOwners.delete(chatId);
        response.error = errorText(error);
        if (error instanceof Error && typeof error.cause === 'string') response.code = error.cause;
      }
      send(ws, { ...response, chatId: frame.chatId });
    },
  },
});

const council = await startCouncil();

async function stop(code = 0, replace = false) {
  if (stopping) return;
  stopping = true;
  await Promise.all([closeTerminals(), server.stop(true), manager.close(), council?.close()]);
  if (replace && !supervised) {
    // Standalone handoff only after the listener, terminals and OMP children are closed.
    Bun.spawn([process.execPath, ...process.argv.slice(1)], {
      cwd: process.cwd(),
      env: { ...process.env, OMP_GUI_TOKEN: token },
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
    }).unref();
  }
  process.exit(code);
}
console.log('OMP GUI · http://127.0.0.1:' + server.port);
// Stored credentials age on the server side; a gentle per-provider usage poll keeps the reports fresh,
// surfaces revoked sessions early and doubles as the liveness signal for the whole pool.
const HEARTBEAT_FIRST_MS = 5 * 60_000;
const HEARTBEAT_EVERY_MS = 30 * 60_000;
async function usageHeartbeat() {
  for (const provider of listOauthProviders()) {
    try { await providerUsage(provider, undefined, true); } catch { /* the next round retries */ }
  }
}
if (!manualUsage) setTimeout(() => {
  void usageHeartbeat();
  setInterval(() => void usageHeartbeat(), HEARTBEAT_EVERY_MS).unref();
}, HEARTBEAT_FIRST_MS).unref();
if (supervised) {
  process.on('message', message => { if (message === SHUTDOWN_MESSAGE) void stop(); });
  process.on('disconnect', () => void stop());
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
