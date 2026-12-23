import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SHUTDOWN_MESSAGE } from './lifecycle';
import type { ChatInfo, Envelope, GuiHelloFrame, GuiSnapshotFrame, GuiTabFrame, ResponseFrame } from './types';

const ROOT = join(import.meta.dir, '..');
const PROXY = 'https://relay.example.test';
// lib.dom wins over Bun's constructor overload when both are loaded by tsconfig.
const BunSocket = WebSocket as typeof WebSocket & { new (url: URL, options: Bun.WebSocketOptions): WebSocket };

function listen() {
  return Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 503 }) });
}

function launch(entry: string, dir: string, port: number, devPort: number, token = '') {
  return Bun.spawn([process.execPath, join(ROOT, entry)], {
    cwd: ROOT,
    env: {
      ...process.env, LOCALAPPDATA: dir, OMP_SESSIONS_DIR: join(dir, 'sessions'), OMP_WORKSPACE: dir,
      PI_CODING_AGENT_DIR: join(dir, 'agent'), PI_PROFILE: '', OMP_PROFILE: '',
      OMP_CLI: join(import.meta.dir, 'test-fixtures', 'omp-rpc.ts'), OMP_BUN: process.execPath,
      OMP_GUI_MANUAL_USAGE: entry === 'server/index.ts' ? '1' : '0', OMP_GUI_PORT: String(port), OMP_VITE_PORT: String(devPort), OMP_GUI_TOKEN: token, OMP_GUI_ORIGINS: PROXY,
    },
    stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', ipc() {},
  });
}

async function shutdown(child: Bun.Subprocess | undefined) {
  if (!child || child.exitCode !== null) return;
  try { child.send(SHUTDOWN_MESSAGE); } catch { /* the process may already be exiting */ }
  const timer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 9000);
  try { await child.exited; } finally { clearTimeout(timer); }
}

// Poll the actual listener across process replacement; fake timers cannot advance child processes.
async function generationAt(base: URL, previous?: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const response = await fetch(new URL('/healthz', base), { signal: AbortSignal.timeout(500) }).catch(() => undefined);
    if (response?.ok) {
      const health = await response.json();
      if (health.app === 'omp-workspace' && typeof health.generation === 'string' && health.generation !== previous) return health.generation;
    }
    await Bun.sleep(50);
  }
  throw new Error('Relay did not reach a new generation through ' + base.origin);
}

class Peer {
  readonly ws: WebSocket;
  readonly frames: Envelope[] = [];
  readonly opened: Promise<void>;
  readonly closed: Promise<CloseEvent>;

  constructor(base: URL, path = '/ws', cookie?: string, origin = base.origin) {
    const url = new URL(path, base);
    url.protocol = 'ws:';
    this.ws = new BunSocket(url, { headers: cookie ? { origin, cookie } : { origin } });
    const open = Promise.withResolvers<void>();
    const close = Promise.withResolvers<CloseEvent>();
    this.opened = open.promise;
    this.closed = close.promise;
    const timer = setTimeout(() => {
      this.ws.close();
      open.reject(new Error('WebSocket handshake timed out'));
    }, 3500);
    this.ws.addEventListener('open', () => { clearTimeout(timer); open.resolve(); }, { once: true });
    this.ws.addEventListener('error', () => {
      clearTimeout(timer);
      open.reject(new Error('WebSocket upgrade failed'));
    }, { once: true });
    this.ws.addEventListener('close', event => {
      clearTimeout(timer);
      open.reject(new Error('WebSocket upgrade failed'));
      close.resolve(event);
    }, { once: true });
    this.ws.addEventListener('message', event => { this.frames.push(JSON.parse(String(event.data))); });
  }

  async frame<T extends Envelope>(matches: (frame: Envelope) => boolean, after = 0) {
    const seen = this.frames.find((value, index) => index >= after && matches(value));
    if (seen) return seen as T;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const check = () => {
      const frame = this.frames.find((value, index) => index >= after && matches(value));
      if (frame) resolve(frame as T);
    };
    const timer = setTimeout(() => reject(new Error('Missing WebSocket frame: ' + JSON.stringify(this.frames.slice(after)))), 3500);
    this.ws.addEventListener('message', check);
    try { return await promise; }
    finally { clearTimeout(timer); this.ws.removeEventListener('message', check); }
  }

  rpc(type: string, params: Omit<Envelope, 'type'> = {}) {
    const id = crypto.randomUUID();
    this.ws.send(JSON.stringify({ ...params, type, id }));
    return this.frame<ResponseFrame>(frame => frame.type === 'response' && frame.id === id);
  }

  async create(cwd: string) {
    const response = await this.rpc('gui_create', { cwd });
    if (!response.success) throw new Error(response.error);
    const { id } = response.data as ChatInfo;
    await this.ready(id);
    return id;
  }

  ready(id: string, after = 0) {
    return this.frame<GuiTabFrame>(frame => {
      if (frame.type !== 'gui_tab' || frame.chatId !== id) return false;
      const update = frame as GuiTabFrame;
      return update.tab.info.status === 'ready';
    }, after);
  }
}

test('workspace metadata reaches all sockets, transcript frames and live calls follow chat ownership', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-routing-'));
  const reservation = listen();
  const port = reservation.port!;
  await reservation.stop(true);
  const base = new URL(`http://127.0.0.1:${port}`);
  let child: Bun.Subprocess | undefined;
  const peers: Peer[] = [];
  try {
    child = launch('server/index.ts', dir, port, port);
    await generationAt(base);
    const health = await (await fetch(new URL('/healthz', base))).json();
    expect(health.manualUsage).toBe(true);
    const automatic = await fetch(new URL('/usage?provider=openai-codex', base));
    expect(automatic.status).toBe(503);
    expect((await automatic.json()).error).toContain('Автоопрос отключён');
    const page = await fetch(base);
    const csp = page.headers.get('content-security-policy')!;
    expect(csp.split(';').map(directive => directive.trim()).find(directive => directive.startsWith('connect-src ')))
      .toBe(`connect-src 'self' ws://${base.host} wss://relay.example.test`);
    expect(await (await fetch(new URL('/auth/session', base))).json()).toEqual({ expiresAt: null });

    const first = new Peer(base);
    peers.push(first);
    await first.opened;
    await first.frame(frame => frame.type === 'gui_hello');
    const one = await first.create(dir);
    const two = await first.create(dir);
    expect((await first.rpc('gui_get_snapshot', { chatId: one })).success).toBe(true);

    const second = new Peer(base, '/ws?chatId=' + two, undefined, PROXY);
    peers.push(second);
    await second.opened;
    const hello = await second.frame<GuiHelloFrame>(frame => frame.type === 'gui_hello');
    expect(hello.tabs.map(tab => tab.info.id)).toEqual([one, two]);
    expect(hello.activeChatId).toBe(two);
    expect((await second.rpc('gui_codex_sharing', { action: 'status' })).data).toBeNull();
    // Use an invalid action even for the proxy test: never touch a real sharing policy.
    expect((await second.rpc('gui_codex_sharing', { action: 'bad' })).error).toContain('только на этом ПК');
    expect((await first.rpc('gui_codex_sharing', { action: 'bad' })).success).toBe(false);
    await second.frame(frame => frame.type === 'gui_snapshot' && frame.chatId === two);
    expect((await first.rpc('prompt', { chatId: one, message: 'First local message' })).success).toBe(true);
    await first.frame(frame => frame.type === 'message_end' && frame.chatId === one);
    // Metadata after the message is a stream-order fence, not a timing-dependent negative assertion.
    await second.frame(frame => frame.type === 'session_settled' && frame.chatId === one);
    expect(second.frames.some(frame => frame.chatId === one && (frame.type === 'gui_snapshot' || frame.type === 'message_end'))).toBe(false);
    expect((await second.rpc('gui_get_snapshot', { chatId: one })).success).toBe(true);
    const snapshot = await second.frame<GuiSnapshotFrame>(frame => frame.type === 'gui_snapshot' && frame.chatId === one);
    expect(snapshot.snapshot.transcript.map(item => item.message.content)).toContain('First local message');
    const afterHydration = second.frames.length;
    // The small HTTP login cap must not reduce the independent Workspace WebSocket budget.
    const longPrompt = 'local transport fixture '.repeat(400);
    expect((await first.rpc('prompt', { chatId: one, message: longPrompt })).success).toBe(true);
    expect((await second.frame(frame => frame.type === 'message_end' && frame.chatId === one, afterHydration)).message)
      .toMatchObject({ content: longPrompt });

    const job = { chatId: one, source: two, sourceSession: hello.tabs[1].info.sessionId, expectedSessionId: snapshot.snapshot.info.sessionId,
      expectedProfile: '', message: 'parallel task' };
    expect((await first.rpc('gui_job', {...job, message:'/command'})).success).toBe(false);
    expect((await first.rpc('gui_job', {...job, sourceSession:'old'})).success).toBe(false);
    expect((await second.rpc('gui_release_snapshot', {chatId:one,expectedSessionId:job.expectedSessionId})).success).toBe(true);
    await second.frame(frame => frame.type==='gui_released' && frame.chatId===one);
    const released = second.frames.length;
    expect((await first.rpc('gui_job',job)).success).toBe(true);
    await second.frame(frame => frame.type==='session_settled' && frame.chatId===one,released);
    expect(second.frames.slice(released).some(frame=>frame.type==='message_end')).toBe(false);
    expect((await second.rpc('gui_get_snapshot',{chatId:one})).success).toBe(true);
    const fresh=await second.frame<GuiSnapshotFrame>(frame=>frame.type==='gui_snapshot' && frame.chatId===one,released);
    expect(fresh.snapshot.transcript.at(-1)?.message.content).toEqual(job.message);
    expect((await first.rpc('gui_history_search',{chatId:one,query:'parallel'})).data).toMatchObject({hits:[{index:2}]});
    // The catalog sends one text-only task from the active session to itself.
    const teamPrompt = (await Bun.file(join(ROOT, 'web/src/components/project-team.md')).text()).trim();
    const team = { ...job, source: one, sourceSession: job.expectedSessionId, message: teamPrompt };
    expect((await first.rpc('gui_job', { ...team, expectedProfile: 'old' })).success).toBe(false);
    const startTeam = first.frames.length;
    expect((await first.rpc('gui_job', team)).success).toBe(true);
    const delivered = await first.frame(f => f.type === 'message_end' && f.chatId === one, startTeam);
    expect(delivered.message).toMatchObject({ content: teamPrompt });
    await first.frame(f => f.type === 'session_settled' && f.chatId === one, startTeam);
    expect((await first.rpc('gui_runtime')).success).toBe(true);
    if (process.platform === 'win32') {
      const sampled = await first.rpc('gui_process_sample');
      expect(sampled.success).toBe(true);
      const data = sampled.data as import('./process-sample').ResourceSample;
      expect(Object.keys(data.chats).sort()).toEqual([one,two].sort());
      expect(data.chats[one].rss).toBeGreaterThan(0);
    }

    expect((await first.rpc('live_start', { chatId: one })).success).toBe(true);
    await second.frame(frame => frame.type === 'live_phase' && frame.chatId === one);
    expect((await second.rpc('live_start', { chatId: two })).success).toBe(true);
    expect((await second.rpc('live_start', { chatId: one })).error).toContain('уже есть');
    expect((await second.rpc('live_mute', { chatId: one, muted: true })).error).toContain('другом окне');
    expect((await second.rpc('live_stop', { chatId: one })).error).toContain('другом окне');

    const third = new Peer(base);
    peers.push(third);
    await third.opened;
    third.ws.close();
    await third.closed;
    expect((await first.rpc('live_mute', { chatId: one, muted: true })).success).toBe(true);
    first.ws.close();
    await first.closed;
    await second.frame(frame => frame.type === 'live_end' && frame.chatId === one);
    expect((await second.rpc('live_start', { chatId: one })).success).toBe(true);
    expect((await second.rpc('live_mute', { chatId: two, muted: true })).success).toBe(true);

    const afterRestart = second.frames.length;
    expect((await second.rpc('gui_restart', { chatId: one })).success).toBe(true);
    await second.ready(one, afterRestart);
    const replacement = new Peer(base, '/ws?chatId=' + one);
    peers.push(replacement);
    await replacement.opened;
    expect((await replacement.rpc('live_connect', { chatId: one })).success).toBe(true);
    expect((await replacement.rpc('gui_close', { chatId: one })).success).toBe(true);
    await second.frame(frame => frame.type === 'gui_closed' && frame.chatId === one);
  } finally {
    for (const peer of peers) peer.ws.close();
    await shutdown(child);
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}, 15_000);

test('dev proxies auth and health, recovers a failed Relay start and hands off a live authenticated session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-dev-'));
  const blockage = listen();
  const port = blockage.port!;
  const frontPort = listen();
  const devPort = frontPort.port!;
  await frontPort.stop(true);
  const base = new URL(`http://127.0.0.1:${devPort}`);
  const auth = new URL('/auth/session', base);
  const token = 'local-fixture-' + crypto.randomUUID();
  const peers: Peer[] = [];
  let child: Bun.Subprocess | undefined;
  try {
    const dev = launch('scripts/dev.ts', dir, port, devPort, token);
    child = dev;
    const failed = Promise.withResolvers<void>();
    void (async () => {
      let output = '';
      for await (const chunk of dev.stderr.pipeThrough(new TextDecoderStream())) {
        output = (output + chunk).slice(-4096);
        if (output.includes('повторный запуск')) failed.resolve();
      }
    })();
    const timeout = setTimeout(() => failed.reject(new Error('Relay did not report a retriable startup failure')), 3500);
    try { await failed.promise; } finally { clearTimeout(timeout); }
    expect(dev.exitCode).toBeNull();
    await blockage.stop(true);
    const oldGeneration = await generationAt(base);
    expect((await fetch(base)).ok).toBe(true);
    expect((await fetch(auth)).status).toBe(401);
    const video = new URL('/video', base);
    expect((await fetch(video)).status).toBe(401);
    expect((await fetch(video, {method:'POST', body:'video'})).status).toBe(401);
    const usage = new URL('/usage?provider=openai-codex', base);
    expect((await fetch(usage)).status).toBe(401);
    const loginHeaders = { origin: base.origin, 'sec-fetch-site': 'same-origin' };
    const invalid = await fetch(auth, { method: 'POST', headers: loginHeaders, body: 'wrong-token' });
    expect(invalid.status).toBe(401);
    expect(invalid.headers.has('set-cookie')).toBe(false);
    const tooLarge = await fetch(auth, { method: 'POST', headers: loginHeaders, body: 'x'.repeat(4097) });
    expect(tooLarge.status).toBe(413);
    for (const path of ['/ws', '/terminal']) {
      expect((await fetch(new URL(path, base), { headers: { origin: base.origin } })).status).toBe(401);
      const denied = new Peer(base, path);
      peers.push(denied);
      await expect(denied.opened).rejects.toThrow('WebSocket upgrade failed');
    }

    const entered = await fetch(auth, { method: 'POST', headers: loginHeaders, body: token });
    expect(entered.status).toBe(200);
    const setCookie = entered.headers.get('set-cookie')!;
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).not.toContain(token);
    const cookie = setCookie.split(';', 1)[0];
    expect((await fetch(auth, { headers: { cookie } })).status).toBe(200);
    expect(await (await fetch(usage, { headers: { cookie } })).json()).toMatchObject({ provider: 'openai-codex', accounts: [] });
    expect((await fetch(video, {method:'POST', headers:{cookie,origin:'https://other.invalid'}})).status).toBe(403);
    expect((await fetch(video, {method:'POST', headers:{cookie,...loginHeaders},body:'bad'})).status).toBe(415);

    const workspace = new Peer(base, '/ws', cookie);
    const terminal = new Peer(base, '/terminal', cookie);
    peers.push(workspace, terminal);
    await Promise.all([workspace.opened, terminal.opened]);
    const chatId = await workspace.create(dir);
    const prepared = await workspace.rpc('gui_export_html', { chatId });
    expect(prepared.success).toBe(true);
    const data = prepared.data as { url: string };
    const exportUrl = new URL(data.url, base);
    expect((await fetch(exportUrl)).status).toBe(401);
    const download = await fetch(exportUrl, { headers: { cookie } });
    expect(download.headers.get('content-disposition')).toContain('attachment');
    expect(await download.text()).toContain('<title>Relay fixture</title>');
    expect((await fetch(exportUrl, { headers: { cookie } })).status).toBe(404);

    const restart = await workspace.rpc('gui_restart_relay');
    expect(restart.data).toEqual({ accepted: true, generation: oldGeneration });
    await Promise.all([workspace.closed, terminal.closed]);
    const replacement = await generationAt(base, oldGeneration);
    expect(replacement).not.toBe(oldGeneration);
    expect((await fetch(auth, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(base)).ok).toBe(true);
    const current = new Peer(base, '/ws', cookie);
    peers.push(current);
    await current.opened;
    expect((await current.frame<GuiHelloFrame>(frame => frame.type === 'gui_hello')).tabs).toEqual([]);
  } finally {
    for (const peer of peers) peer.ws.close();
    await blockage.stop(true);
    await shutdown(child);
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}, 18_000);
