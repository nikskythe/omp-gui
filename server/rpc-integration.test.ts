import { expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { ChatManager } from './chats';
import { OmpProcess } from './omp-process';
import { ompRequestTimeout, relayRequestTimeout, RPC_OUTCOME_UNKNOWN } from './rpc-policy';
import type { ChatInfo, ChatSnapshot, Envelope, Frame, GuiSnapshotFrame, HistoryPage, SessionState, SessionSummary } from './types';

async function withFakeOmp(run: (cwd: string) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), 'relay-rpc-test-'));
  const env = { OMP_CLI: join(import.meta.dir, 'test-fixtures', 'omp-rpc.ts'), OMP_BUN: process.execPath,
    LOCALAPPDATA: cwd, OMP_SESSIONS_DIR: join(cwd, 'sessions'), OMP_PROFILE: '', PI_PROFILE: '',
    PI_CONFIG_DIR: relative(homedir(), join(cwd, 'config')), PI_CODING_AGENT_DIR: join(cwd, 'config', 'agent'), OMP_AUTH_BROKER_URL: '' };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try { await run(cwd); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(cwd, { force: true, recursive: true, maxRetries: 3 });
  }
}

test('RPC v2 reassembles a large response and recovers after an incomplete frame', () => withFakeOmp(async cwd => {
  const omp = new OmpProcess(cwd);
  const events: Frame[] = [];
  omp.on('frame', frame => events.push(frame));
  try {
    expect(await omp.ready).toMatchObject({ protocolVersion: 2 });
    expect(await omp.request('fixture_incomplete')).toBe('continued');
    expect(events.filter(frame => frame.type === 'rpc_frame_error')).toHaveLength(1);
    expect(await omp.request('fixture_large')).toBe('я'.repeat(530_000));
    expect(await omp.request<SessionState>('get_state')).toMatchObject({ sessionId: 'unbound' });
  } finally { await omp.close(); }
}));
test('every chat enables OMP auto-retry before becoming ready and does so again after restart', () => withFakeOmp(async cwd => {
  const autoRetries: boolean[] = [];
  const observed: string[] = [];
  const ready = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let readyCount = 0;
  const prompt = Promise.withResolvers<boolean>();
  const manager = new ChatManager(frame => {
    if (frame.type === 'gui_snapshot') {
      const status = (frame as GuiSnapshotFrame).snapshot.info.status;
      observed.push(`gui_snapshot:${status}`);
      if (status === 'ready') ready[readyCount++]?.resolve();
    } else {
      observed.push(frame.type);
    }
    if (frame.type === 'fixture_auto_retry') autoRetries.push(frame.enabled === true);
    if (frame.type === 'fixture_prompt') prompt.resolve(frame.autoRetryEnabled === true);
  });
  try {
    const { id } = await manager.handle({ type: 'gui_create', cwd }) as ChatInfo;
    await ready[0].promise;
    expect(autoRetries).toEqual([true]);
    expect(observed.indexOf('fixture_auto_retry')).toBeLessThan(observed.indexOf('gui_snapshot:ready'));
    await manager.handle({ type: 'prompt', chatId: id, message: 'configured retry' });
    expect(await prompt.promise).toBe(true);
    await manager.handle({ type: 'gui_restart', chatId: id });
    await ready[1].promise;
    expect(autoRetries).toEqual([true, true]);
  } finally { await manager.close(); }
}));

test('a late state refresh cannot roll back the current task on reconnect mid-turn', () => withFakeOmp(async cwd => {
  const ready = Promise.withResolvers<void>();
  const refreshed = Promise.withResolvers<SessionState>();
  const manager = new ChatManager(frame => {
    if (frame.type === 'gui_snapshot' && (frame as GuiSnapshotFrame).snapshot.info.status === 'ready') ready.resolve();
    if (frame.type === 'gui_state' && (frame.state as SessionState).isStreaming) refreshed.resolve(frame.state as SessionState);
  });
  try {
    const { id } = await manager.handle({ type: 'gui_create', cwd }) as ChatInfo;
    await ready.promise;
    await manager.handle({ type: 'prompt', chatId: id, message: 'todo race' });
    const expected = [{ name: 'Ревью', tasks: [{ content: 'Проверить сеть', status: 'in_progress' }] }];
    expect((await refreshed.promise).todoPhases).toEqual(expected);
    manager.sendSnapshot(id, frame => expect(frame.snapshot.state?.todoPhases).toEqual(expected));
  } finally { await manager.close(); }
}));

test('automatically switches to the next Codex profile after an exhausted balance', () => withFakeOmp(async cwd => {
  const profile = 'relay-codex-aaaaaaaaaaaa';
  const nextProfile = 'relay-codex-bbbbbbbbbbbb';
  for (const name of [profile, nextProfile]) {
    const profileRoot = join(cwd, 'config', 'profiles', name);
    await mkdir(join(profileRoot, 'agent'), { recursive: true });
    await Bun.write(join(profileRoot, '.relay-codex'), '');
    await Bun.write(join(profileRoot, 'agent', 'agent.db'), '');
  }

  let latest: ChatSnapshot | undefined;
  const seenProfiles = new Set<string>();
  let changed = Promise.withResolvers<void>();
  const retried = Promise.withResolvers<void>();
  const manager = new ChatManager(frame => {
    if (frame.type === 'message_end' && (frame.message as { role?: string } | undefined)?.role === 'user') retried.resolve();
    if (frame.type === 'gui_snapshot') {
      latest = (frame as GuiSnapshotFrame).snapshot;
      if (latest.info.activeProfile) seenProfiles.add(latest.info.activeProfile);
      changed.resolve();
      changed = Promise.withResolvers<void>();
    }
  });
  async function waitFor(match: () => boolean) {
    while (!match()) await changed.promise;
  }

  try {
    const info = await manager.handle({ type: 'gui_create', cwd }) as ChatInfo;
    await waitFor(() => latest?.info.status === 'ready');
    await manager.handle({ type: 'prompt', chatId: info.id, message: 'balance exhausted' });
    await waitFor(() => latest?.info.status === 'ready' && latest.info.activeProfile === nextProfile);
    await retried.promise;
    expect((await manager.handle({ type: 'get_state', chatId: info.id }) as SessionState).model?.provider).toBe('openai-codex');
    expect(seenProfiles).toEqual(new Set([nextProfile]));
  } finally {
    await manager.close();
  }
}));

test('Codex rechecks replenished profiles on a new prompt without looping on a stale usage report', () => withFakeOmp(async cwd => {
  const stale = 'relay-codex-aaaaaaaaaaaa';
  const restored = 'relay-codex-bbbbbbbbbbbb';
  const report = (remainingFraction: number) => JSON.stringify({
    reports: [{ limits: [{ amount: { remainingFraction } }] }],
  });
  const ready = Promise.withResolvers<void>();
  const errors: string[] = [];
  let outcome = Promise.withResolvers<string>();
  const prompts: string[] = [];
  let active = 'default';
  const manager = new ChatManager(frame => {
    if (frame.type === 'gui_snapshot') {
      const { info } = (frame as GuiSnapshotFrame).snapshot;
      if (info.status === 'ready') {
        active = info.activeProfile ?? 'default';
        ready.resolve();
      }
    }
    if (frame.type === 'fixture_prompt') prompts.push(active);
    if (frame.type === 'notice' && frame.level === 'error') {
      errors.push(String(frame.message));
      outcome.resolve('stopped');
    }
    if (frame.type === 'message_end') outcome.resolve('delivered');
  });
  try {
    const { id: chatId } = await manager.handle({ type: 'gui_create', cwd }) as ChatInfo;
    await ready.promise;
    async function send() {
      outcome = Promise.withResolvers<string>();
      await manager.handle({ type: 'prompt', chatId, message: 'balance exhausted' });
      return outcome.promise;
    }
    expect(await send()).toBe('stopped');
    expect(errors.at(-1)).toContain('Других профилей');
    for (const profile of [stale, restored]) {
      const root = join(cwd, 'config', 'profiles', profile);
      await Bun.write(join(root, 'agent', 'agent.db'), '');
      await Bun.write(join(root, '.relay-codex'), '');
    }
    const usage = join(cwd, `${restored}.usage.json`);
    await Bun.write(usage, JSON.stringify({ reports: [] }));
    expect(await send()).toBe('stopped');
    expect(errors.at(-1)).toContain('подтвердить');
    await Bun.write(usage, report(0));
    expect(await send()).toBe('stopped');
    expect(errors.at(-1)).toContain('сброса');
    expect(prompts).toEqual(['default', 'default', 'default']);

    // The first positive report is stale: the live request still gets 402. Do not retry the original profile.
    await Bun.write(join(cwd, `${stale}.usage.json`), report(1));
    await Bun.write(join(cwd, 'default.usage.json'), report(1));
    expect(await send()).toBe('stopped');
    expect(prompts.slice(3)).toEqual(['default', stale]);
    await Bun.write(usage, report(0.5));
    expect(await send()).toBe('delivered');
    expect(prompts.slice(5)).toEqual([stale, restored]);
  } finally { await manager.close(); }
}));

test('admission has a separate deadline; timeout and process exit before acknowledgement are not refusals', () => withFakeOmp(async cwd => {
  for (const type of ['prompt', 'abort_and_prompt', 'resume']) {
    expect(ompRequestTimeout(type)).toBeGreaterThan(15_000);
    expect(relayRequestTimeout(type)).toBeGreaterThan(ompRequestTimeout(type));
  }
  expect(relayRequestTimeout('gui_export_html')).toBeGreaterThan(ompRequestTimeout('export_html'));
  const omp = new OmpProcess(cwd);
  const completed = Promise.withResolvers<string | undefined>();
  const interrupted = Promise.withResolvers<void>();
  omp.on('frame', (frame: Frame) => {
    if (frame.type === 'prompt_result') completed.resolve(frame.id);
    if (frame.type === 'fixture_admitting' && frame.id === 'interrupted') interrupted.resolve();
  });
  try {
    await omp.ready;
    const mismatched = await omp.request('prompt', { message: 'wrong reply' }).catch(error => error);
    expect(mismatched).toMatchObject({ cause: RPC_OUTCOME_UNKNOWN, message: expect.stringContaining('Некорректный ответ') });
    const timedOut = await omp.request('prompt', { message: 'hold admission' }, { id: 'admission', timeout: 30 }).catch(error => error);
    expect(timedOut).toMatchObject({ cause: RPC_OUTCOME_UNKNOWN });
    await omp.request('release_admission');
    expect(await completed.promise).toBe('admission');

    const pending = omp.request('prompt', { message: 'hold admission' }, { id: 'interrupted' }).catch(error => error);
    await interrupted.promise;
    await omp.close();
    expect(await pending).toMatchObject({ cause: RPC_OUTCOME_UNKNOWN });
  } finally { await omp.close(); }
}));

test('ChatManager deduplicates profile aliases, restores and restarts a saved session, then switches to a clean transcript', () => withFakeOmp(async cwd => {
  const directory = join(cwd, 'sessions', 'project');
  await mkdir(directory, { recursive: true });
  const messages = Array.from({ length: 60 }, (_, index) => ({ role: 'user', content: `сохранённый запрос ${index}` }));
  await Bun.write(join(directory, 'saved.jsonl'), [
    JSON.stringify({ type: 'session', id: 'saved', cwd }),
    JSON.stringify({ type: 'model_change', model: { provider: 'openai-codex', id: 'gpt-6.3-astra' } }),
    ...messages.map(message => JSON.stringify({ type: 'message', message })),
    '',
  ].join('\n'));
  let notify: ((frame: Envelope) => void) | undefined;
  let restored = false;
  const refreshed = Promise.withResolvers<void>();
  const manager = new ChatManager(frame => {
    if (frame.type === 'notice' && String(frame.message).includes('восстановлен')) restored = true;
    if (restored && frame.type === 'gui_stats') refreshed.resolve();
    notify?.(frame);
  });
  async function snapshot(id: string, match: (frame: GuiSnapshotFrame) => boolean) {
    const result = Promise.withResolvers<GuiSnapshotFrame>();
    const onFrame = (frame: Envelope) => {
      if (frame.type === 'gui_snapshot' && frame.chatId === id && match(frame as GuiSnapshotFrame)) result.resolve(frame as GuiSnapshotFrame);
    };
    notify = onFrame;
    manager.sendSnapshot(id, onFrame);
    try { return (await result.promise).snapshot; }
    finally { notify = undefined; }
  }

  try {
    const opened = await manager.handle({ type: 'gui_open', sessionId: 'saved', restore: true }) as ChatInfo;
    const alias = await manager.handle({ type: 'gui_open', sessionId: 'saved', profile: 'default' }) as ChatInfo;
    expect(alias.id).toBe(opened.id);
    await expect(manager.handle({ type: 'gui_delete_session', sessionId: 'saved', profile: 'default' })).rejects.toThrow('закройте вкладку');
    const ready = (frame: GuiSnapshotFrame) => frame.snapshot.info.status === 'ready';
    const loaded = await snapshot(opened.id, ready);
    expect(loaded.transcript.map(item => item.message)).toEqual(messages);
    // Restore finishes after the ready snapshot; wait for its subsequent refresh.
    await refreshed.promise;
    await manager.handle({ type: 'gui_restart', chatId: opened.id });
    expect((await snapshot(opened.id, ready)).info.sessionId).toBe('saved');
    await manager.handle({ type: 'set_session_name', name: 'Прошлая сессия', chatId: opened.id });
    await manager.handle({ type: 'new_session', chatId: opened.id });
    const fresh = await snapshot(opened.id, frame => frame.snapshot.info.sessionId === 'new-session');
    expect(fresh.transcript).toEqual([]);
    expect(fresh.info.title).toBeUndefined();
    await expect(manager.handle({ type: 'prompt', chatId: opened.id, expectedSessionId: 'saved', message: 'ошибка' }))
      .rejects.toThrow('Сессия изменилась');
    await manager.handle({ type: 'prompt', chatId: opened.id, message: 'новый запрос' });
    expect((await snapshot(opened.id, ready)).transcript.map(item => item.message.content)).toEqual(['новый запрос']);
    const { url } = await manager.handle({ type: 'gui_export_html', chatId: opened.id }) as { url: string };
    const token = url.split('/').at(-1)!;
    const html = manager.download(token);
    expect(html && new TextDecoder().decode(html)).toContain('<title>Relay fixture</title>');
    expect(manager.download(token)).toBeUndefined();
  } finally { await manager.close(); }
}));

for (const failAt of ['state', 'page']) test(`session switch blocks concurrent and later writes on ${failAt} failure`, () => withFakeOmp(async cwd => {
  const ready = Promise.withResolvers<string>();
  const failed = Promise.withResolvers<GuiSnapshotFrame>();
  const manager = new ChatManager(frame => {
    if (frame.type !== 'gui_snapshot') return;
    const snapshot = frame as GuiSnapshotFrame;
    if (snapshot.snapshot.info.status === 'ready') ready.resolve(snapshot.chatId);
    if (snapshot.snapshot.info.status === 'failed') failed.resolve(snapshot);
  });
  try {
    await manager.handle({ type: 'gui_create', cwd });
    const chatId = await ready.promise;
    const change = manager.handle({ type: 'new_session', chatId, failAt });
    await expect(manager.handle({ type: 'prompt', chatId, message: 'during' })).rejects.toThrow('синхронизации');
    const error = await change.catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('синхронизировать');
    expect((await failed.promise).snapshot.info.error).toContain('Перезапустите');
    await expect(manager.handle({ type: 'prompt', chatId, message: 'after' })).rejects.toThrow('не готов');
  } finally { await manager.close(); }
}));

test('cancelling a summary or retry leaves the active loop intact; stopping targets its own turn', () => withFakeOmp(async cwd => {
  const started = Promise.withResolvers<string>();
  const prompt = Promise.withResolvers<void>();
  let loop: unknown;
  const manager = new ChatManager(frame => {
    if (frame.type === 'gui_stats') started.resolve(frame.chatId!);
    if (frame.type === 'fixture_admitting') prompt.resolve();
    if (frame.type === 'gui_loop_update') loop = frame.state;
  });
  try {
    await manager.handle({ type: 'gui_create', cwd });
    const chatId = await started.promise;
    await manager.handle({ type: 'gui_loop_start', chatId, message: 'hold admission', count: 2 });
    await prompt.promise;
    await manager.handle({ type: 'abort_retry', chatId });
    await manager.handle({ type: 'abort_branch_summary', chatId });
    expect(loop).toMatchObject({ status: 'running' });
    await manager.handle({ type: 'gui_loop_stop', chatId });
    expect(loop).toMatchObject({ status: 'stopped' });
  } finally { await manager.close(); }
}));

test('closing a tab cannot silently discard a first request pending admission', () => withFakeOmp(async cwd => {
  const admitting = Promise.withResolvers<void>();
  const manager = new ChatManager(frame => { if (frame.type === 'fixture_admitting') admitting.resolve(); });
  try {
    const { id } = await manager.handle({ type: 'gui_create', cwd, message: 'hold admission' }) as ChatInfo;
    await expect(manager.handle({ type: 'gui_close', chatId: id })).rejects.toThrow('Первый запрос');
    await admitting.promise;
    await expect(manager.handle({ type: 'gui_close', chatId: id })).rejects.toThrow('Первый запрос');
    await manager.handle({ type: 'gui_close', chatId: id, confirmed: true });
    expect(() => manager.sendSnapshot(id, () => {})).toThrow('Чат не найден');
  } finally { await manager.close(); }
}));

test('late statistics cannot replace a newer sample, RPC history retains pagination and failed tools stop', () => withFakeOmp(async cwd => {
  const firstSample = Promise.withResolvers<string>();
  const pending = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<GuiSnapshotFrame>();
  const manager = new ChatManager(frame => {
    if (frame.type === 'gui_stats') firstSample.resolve(frame.chatId!);
    if (frame.type === 'fixture_stats_pending') pending.resolve();
    if (frame.type === 'fixture_stats_released') released.resolve();
    if (frame.type === 'gui_snapshot' && (frame as GuiSnapshotFrame).snapshot.info.status === 'failed') failed.resolve(frame as GuiSnapshotFrame);
  });
  try {
    await manager.handle({ type: 'gui_create', cwd });
    const chatId = await firstSample.promise;
    await manager.handle({ type: 'prompt', chatId, message: 'stats race' });
    await pending.promise;
    manager.sendSnapshot(chatId, () => {});
    await released.promise;
    await manager.handle({ type: 'get_state', chatId });
    manager.sendSnapshot(chatId, frame => expect(frame.snapshot.stats?.tokens.input).toBe(20));
    expect(await manager.handle({ type: 'gui_agent_transcript', chatId, subagentId: 'a' }))
      .toMatchObject({ hasMore: true, nextByte: 20 });
    const failure = await manager.handle({ type: 'prompt', chatId, message: 'fail tool' }).catch(error => error);
    expect(failure).toMatchObject({ cause: RPC_OUTCOME_UNKNOWN });
    expect((await failed.promise).snapshot.tools.running).toMatchObject({ running: false, failed: true });
  } finally { await manager.close(); }
}));

test('a failed host-tool reply does not break unrelated output from the OMP process', () => withFakeOmp(async cwd => {
  const ready = Promise.withResolvers<string>();
  const frames: Envelope[] = [];
  const manager = new ChatManager(frame => {
    frames.push(frame);
    if (frame.type === 'gui_snapshot' && (frame as GuiSnapshotFrame).snapshot.info.status === 'ready') {
      ready.resolve(frame.chatId!);
    }
  });
  const send = OmpProcess.prototype.send;
  const fault = spyOn(OmpProcess.prototype, 'send').mockImplementation(function (this: OmpProcess, frame: Frame) {
    if (frame.type === 'host_tool_result') throw new Error('test write failure');
    return send.call(this, frame);
  });
  try {
    await manager.handle({ type: 'gui_create', cwd });
    const chatId = await ready.promise;
    await manager.handle({ type: 'prompt', chatId, message: 'host round trip' });
    expect(frames.find(frame => frame.type === 'notice')?.message).toContain('Не удалось ответить OMP');
    expect(frames.find(frame => frame.type === 'rpc_frame_error')).toBeUndefined();
    expect((await manager.handle({ type: 'get_state', chatId }) as SessionState).sessionId).toBeTruthy();
  } finally {
    fault.mockRestore();
    await manager.close();
  }
}));

test('new Codex grants stay in independent profiles across cancellation, closing and reopening', () => withFakeOmp(async cwd => {
  const root = join(cwd, 'config');
  const original = join(root, 'agent', 'agent.db');
  await Bun.write(original, 'original accounts');
  const cli = join(cwd, 'dist', 'cli.ts');
  await Bun.write(cli, Bun.file(process.env.OMP_CLI!));
  process.env.OMP_CLI = cli;
  await Bun.write(join(cwd, 'node_modules/@oh-my-pi/pi-utils/dirs.js'), `
    import { join } from 'node:path';
    export function setProfile(name) { globalThis.testProfile = name; }
    export function getAgentDbPath() { return join(process.env.PI_CODING_AGENT_DIR, 'agent.db'); }
  `);
  const vault = join(cwd, 'node_modules/@oh-my-pi/pi-ai/auth/credential-cipher.js');
  await Bun.write(vault, 'export async function loadCredentialCipher() { return {}; }');
  await Bun.write(join(cwd, 'node_modules/@oh-my-pi/pi-ai/auth-storage.js'), `
    import { setImmediate } from 'node:timers/promises';
    export class SqliteAuthCredentialStore {
      static async open(path, options) {
        if (options.encrypt !== true) throw Error('Refusing plaintext storage');
        return path;
      }
    }
    export class AuthStorage {
      constructor(path) {
        return { close() {}, oauth: { async login(provider, ui) {
          const answer = await ui.onPrompt({ message: 'Test consent', riskAcknowledgement: true });
          if (answer !== 'yes') throw Error('Cancelled');
          ui.onAuth({ url: 'https://example.invalid/' });
          if (provider === 'openai-codex') {
            // OMP offers manual paste concurrently with waiting for the browser.
            const controller = new AbortController();
            const paste = ui.onManualCodeInput
              ? ui.onManualCodeInput(controller.signal)
              : ui.onPrompt({ message: 'Paste the authorization code' });
            try {
              const method = await Promise.race([paste, setImmediate('browser')]);
              if (method !== 'browser') throw Error('Browser flow interrupted');
            } finally { controller.abort(); }
          }
          await Bun.write(path, globalThis.testProfile + ':' + provider);
          return { type: 'oauth' };
        } } };
      }
    }
  `);
  const prompts = new Map<string, string>();
  const snapshots = new Map<string, ChatSnapshot>();
  let changed = Promise.withResolvers<void>();
  const manager = new ChatManager(frame => {
    if (frame.type === 'extension_ui_request' && frame.method === 'input') prompts.set(frame.chatId!, frame.id!);
    if (frame.type === 'gui_snapshot') snapshots.set(frame.chatId!, (frame as GuiSnapshotFrame).snapshot);
    changed.resolve();
    changed = Promise.withResolvers<void>();
  });
  async function waitFor(match: () => boolean) {
    while (!match()) await changed.promise;
  }
  async function signIn(source: ChatInfo, providerId: string, cancel = false) {
    const next = await manager.handle({ type: 'gui_codex_login', chatId: source.id, providerId,
      expectedSessionId: source.sessionId, profile: source.profile, launch: { profile: 'default' } }) as ChatInfo;
    await waitFor(() => prompts.has(next.id) || snapshots.get(next.id)?.info.status === 'failed');
    if (!prompts.has(next.id)) throw new Error(snapshots.get(next.id)?.info.error);
    await manager.handle({ type: 'extension_ui_response', id: prompts.get(next.id), chatId: next.id, value: cancel ? 'no' : 'yes' });
    await waitFor(() => snapshots.has(next.id) && snapshots.get(next.id)?.info.status !== 'starting');
    const result = snapshots.get(next.id)!;
    expect(result.info.status).toBe(cancel ? 'failed' : 'ready');
    expect(result.dialogs).toEqual([]);
    return result.info;
  }
  try {
    const source = await manager.handle({ type: 'gui_create', cwd }) as ChatInfo;
    await waitFor(() => snapshots.get(source.id)?.info.status === 'ready');
    for (const providerId of ['openai-codex', 'openai-codex-device']) {
      await expect(manager.handle({ type: 'login', chatId: source.id, providerId })).rejects.toThrow('отдельный профиль');
    }
    const a = await signIn(source, 'openai-codex');
    const b = await signIn(a, 'openai-codex-device');
    expect(a.profile).not.toBe(b.profile);
    expect(a.storageId).not.toBe(b.storageId);
    expect(a.storageId).not.toBe(source.storageId);
    const cancelled = await signIn(b, 'openai-codex', true);
    prompts.delete(cancelled.id);
    await manager.handle({ type: 'gui_restart', chatId: cancelled.id });
    await waitFor(() => prompts.has(cancelled.id) || snapshots.get(cancelled.id)?.info.status !== 'starting');
    expect(snapshots.get(cancelled.id)?.info.profile).not.toBe(cancelled.profile);
    expect(prompts.has(cancelled.id)).toBe(true);
    await manager.handle({ type: 'gui_close', chatId: cancelled.id });
    expect(await manager.handle({ type: 'gui_codex_profiles' })).toEqual([a.profile, b.profile].sort());
    for (const info of [a, b]) {
      const agent = join(root, 'profiles', info.profile!, 'agent');
      expect(await Bun.file(join(agent, 'agent.db')).text()).toBe(info.profile + (info === a ? ':openai-codex' : ':openai-codex-device'));
      await Bun.write(join(agent, 'sessions', 'project', 'same.jsonl'), JSON.stringify({ type: 'session', id: 'same', cwd }) + '\n');
      await manager.handle({ type: 'gui_close', chatId: info.id });
    }
    const sessions = await manager.handle({ type: 'gui_list_sessions', includeCodex: true }) as SessionSummary[];
    expect(sessions.map(session => session.profile).sort()).toEqual([a.profile, b.profile].sort());
    for (const info of [a, b]) {
      const reopened = await manager.handle({ type: 'gui_open', sessionId: 'same', profile: info.profile }) as ChatInfo;
      await waitFor(() => snapshots.has(reopened.id) && snapshots.get(reopened.id)?.info.status !== 'starting');
      expect(snapshots.get(reopened.id)?.info).toMatchObject({ status: 'ready', profile: info.profile, storageId: info.storageId });
    }
    expect(await Bun.file(original).text()).toBe('original accounts');
    expect(await manager.handle({ type: 'get_state', chatId: source.id })).toMatchObject({ sessionId: source.sessionId });
    await Bun.write(vault, 'export async function loadCredentialCipher() { return undefined; }');
    const denied = await manager.handle({ type: 'gui_codex_login', chatId: source.id, providerId: 'openai-codex',
      expectedSessionId: source.sessionId }) as ChatInfo;
    await waitFor(() => prompts.has(denied.id) || snapshots.get(denied.id)?.info.status === 'failed');
    expect(prompts.has(denied.id)).toBe(false);
    expect(await manager.handle({ type: 'gui_codex_profiles' })).toEqual([a.profile, b.profile].sort());
    process.env.OMP_AUTH_BROKER_URL = 'https://example.invalid';
    await expect(manager.handle({ type: 'gui_codex_login', cwd, providerId: 'openai-codex' })).rejects.toThrow('общий брокер');
  } finally { await manager.close(); }
}));

test('profile switching resumes one journal, rejects stale, busy and signed-out targets and rolls back a failed open', () => withFakeOmp(async cwd => {
  const root = join(cwd, 'config');
  const a = 'relay-codex-aaaaaaaaaaaa';
  const b = 'relay-codex-bbbbbbbbbbbb';
  const broken = 'relay-codex-ffffffffffff';
  const signedOut = 'relay-codex-000000000000';
  const db = (profile: string) => profile ? join(root, 'profiles', profile, 'agent', 'agent.db') : join(root, 'agent', 'agent.db');
  const profiles = ['', a, b, broken, signedOut];
  for (const profile of profiles) {
    await Bun.write(db(profile), `original:${profile}`);
    if (profile) await Bun.write(join(root, 'profiles', profile, '.relay-codex'), '');
  }
  const journal = join(cwd, 'sessions', 'project', 'saved.jsonl');
  await Bun.write(journal, [
    JSON.stringify({ type: 'session', id: 'saved', cwd }),
    JSON.stringify({ type: 'message', message: { role: 'user', content: 'first message' } }),
  ].join('\n') + '\n');
  const ready = Promise.withResolvers<ChatSnapshot>();
  const fresh = Promise.withResolvers<ChatSnapshot>();
  const manager = new ChatManager(frame => {
    if (frame.type !== 'gui_snapshot') return;
    const { snapshot } = frame as GuiSnapshotFrame;
    if (snapshot.info.status === 'starting') return;
    (snapshot.info.sessionId === 'saved' ? ready : fresh).resolve(snapshot);
  });
  try {
    const { id: chatId, storageId } = await manager.handle({ type: 'gui_open', sessionId: 'saved' }) as ChatInfo;
    const first = await ready.promise;
    expect(first.info.status).toBe('ready');
    const change = (expectedProfile: string, profile: string) => manager.handle({
      type: 'gui_switch_profile', chatId, expectedSessionId: 'saved', expectedProfile, profile,
    }) as Promise<ChatInfo>;
    const report = async () => {
      await manager.handle({ type: 'prompt', chatId, message: 'report profile' });
      let result!: ChatSnapshot;
      manager.sendSnapshot(chatId, frame => { result = frame.snapshot; });
      expect(result.info).toMatchObject({ id: chatId, cwd, storageId, sessionId: 'saved', status: 'ready' });
      expect(result.info.profile).toBeUndefined();
      return result.transcript.map(row => row.message.content);
    };
    // Await the child pipe outside Bun's synchronous toThrow matcher on Windows.
    async function rejected(request: Promise<unknown>) {
      const result = await request.catch(error => error);
      expect(result).toBeInstanceOf(Error);
    }
    await rejected(change('', 'relay-codex-111111111111'));
    await rejected(change('', signedOut));
    await manager.handle({ type: 'live_start', chatId });
    await rejected(change('', a));
    await manager.handle({ type: 'live_stop', chatId });
    const firstChange = change('', a);
    await rejected(change('', b));
    expect((await firstChange).activeProfile).toBe(a);
    await rejected(change('', b));
    await rejected(manager.handle({ type: 'logout', chatId, expectedProfile: '', credentialId: 1 }));
    expect(await report()).toEqual(['first message', `${a}: 1 prior messages`]);
    expect((await change(a, b)).activeProfile).toBe(b);
    expect(await report()).toEqual(['first message', `${a}: 1 prior messages`, `${b}: 2 prior messages`]);
    await rejected(change(b, broken));
    expect((await report()).at(-1)).toBe(`${b}: 3 prior messages`);
    expect((await change(b, '')).activeProfile).toBeUndefined();
    expect((await report()).at(-1)).toBe('workspace: 4 prior messages');
    expect((await manager.handle({ type: 'gui_open', sessionId: 'saved' }) as ChatInfo).id).toBe(chatId);
    expect(await manager.handle({ type: 'gui_list_sessions', includeCodex: true })).toHaveLength(1);
    const empty = await manager.handle({ type: 'gui_create', cwd, launch: { profile: a } }) as ChatInfo;
    await fresh.promise;
    const switched = await manager.handle({ type: 'gui_switch_profile', chatId: empty.id, profile: '',
      expectedProfile: a, expectedSessionId: empty.sessionId }) as ChatInfo;
    expect(switched).toMatchObject({ id: empty.id, profile: a, activeProfile: '', storageId: empty.storageId, sessionId: empty.sessionId, status: 'ready' });
    expect((await manager.handle({ type: 'get_state', chatId: empty.id }) as SessionState).model?.provider).toBe('openai-codex');
    for (const profile of profiles) expect(await Bun.file(db(profile)).text()).toBe(`original:${profile}`);
  } finally { await manager.close(); }
}));

test('profile switching reloads the resumed journal after replacing OMP', () => withFakeOmp(async cwd => {
  const root = join(cwd, 'config');
  const profile = 'relay-codex-aaaaaaaaaaaa';
  await Bun.write(join(root, 'profiles', profile, 'agent', 'agent.db'), 'fixture');
  await Bun.write(join(root, 'profiles', profile, '.relay-codex'), '');

  const journal = join(cwd, 'sessions', 'project', 'switch-rehydrate.jsonl');
  await Bun.write(journal, [
    JSON.stringify({ type: 'session', id: 'switch-rehydrate', cwd }),
    JSON.stringify({ type: 'message', message: { role: 'user', content: 'исходное сообщение' } }),
  ].join('\n') + '\n');

  let latest: ChatSnapshot | undefined;
  let changed = Promise.withResolvers<void>();
  const manager = new ChatManager(frame => {
    if (frame.type !== 'gui_snapshot') return;
    latest = (frame as GuiSnapshotFrame).snapshot;
    changed.resolve();
    changed = Promise.withResolvers<void>();
  });
  async function waitFor(match: () => boolean) {
    while (!match()) await changed.promise;
  }

  try {
    await manager.handle({ type: 'gui_open', sessionId: 'switch-rehydrate' });
    await waitFor(() => latest?.info.status === 'ready');
    await manager.handle({
      type: 'gui_switch_profile', chatId: latest!.info.id, expectedSessionId: 'switch-rehydrate',
      expectedProfile: '', profile,
    });
    await waitFor(() => latest?.info.status === 'ready' && latest.info.activeProfile === profile);
    expect(latest!.transcript.map(row => row.message.content)).toEqual([
      'исходное сообщение', 'сообщение, появившееся при переключении',
    ]);
  } finally {
    await manager.close();
  }
}));

test('history delivers a tail, pages older results and rejects a cursor after switching', () => withFakeOmp(async cwd => {
  const directory = join(cwd, 'sessions', 'project');
  await mkdir(directory, { recursive: true });
  const messages = [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'tool' }, { type: 'toolCall', id: 'lost' }] },
    { role: 'toolResult', toolCallId: 'tool', content: 'old output' },
    ...Array.from({ length: 130 }, (_, i) => ({ role: 'user', content: String(i) })),
  ];
  await Bun.write(join(directory, 'saved.jsonl'), [
    JSON.stringify({ type: 'session', id: 'saved', cwd }),
    ...messages.map(message => JSON.stringify({ type: 'message', message })), '',
  ].join('\n'));
  const ready = Promise.withResolvers<ChatSnapshot>();
  const manager = new ChatManager(frame => {
    if (frame.type === 'gui_snapshot') {
      const { snapshot } = frame as GuiSnapshotFrame;
      if (snapshot.info.status === 'ready') ready.resolve(snapshot);
    }
  });
  try {
    await manager.handle({ type: 'gui_open', sessionId: 'saved' });
    const tail = await ready.promise;
    expect(tail.transcript.at(-1)?.message.content).toBe('129');
    expect(tail.tools.tool).toBeUndefined();
    const chatId = tail.info.id;
    const request = { type: 'gui_history_page', chatId, historyId: tail.historyId, before: tail.historyOffset };
    const previous = await manager.handle(request) as HistoryPage;
    expect(previous.tools.tool.result).toMatchObject({ content: 'old output' });
    expect(previous.tools.lost).toMatchObject({ running: false, interrupted: true });
    expect(previous.transcript.concat(tail.transcript).map(row => row.message)).toEqual(messages.filter(m => m.role !== 'toolResult'));
    await manager.handle({ type: 'new_session', chatId });
    await expect(manager.handle(request)).rejects.toThrow('История изменилась');
    await expect(manager.handle({ type: 'gui_close', chatId, expectedSessionId: 'saved' })).rejects.toThrow('Сессия изменилась');
  } finally { await manager.close(); }
}));

for (const type of ['gui_stop_all', 'abort_and_restore_queue']) test(`${type}: a lost reply preserves queued text and images until acknowledged`, () => withFakeOmp(async cwd => {
  const ready = Promise.withResolvers<string>();
  const manager = new ChatManager(frame => { if (frame.type === 'gui_stats') ready.resolve(frame.chatId!); });
  try {
    await manager.handle({ type: 'gui_create', cwd });
    const chatId = await ready.promise;
    await manager.handle({ type, chatId, id: 'rescue' });
    let snapshot: ChatSnapshot | undefined;
    const reconnect = () => manager.subscribe(chatId, frame => {
      if (frame.type === 'gui_snapshot') snapshot = frame.snapshot;
    });
    await manager.handle({ type: 'gui_queue_received', chatId, recoveryId: 'other' });
    reconnect();
    expect(snapshot?.queueRecovery?.items.map(item => item.text)).toEqual(['уточнение', 'позже']);
    expect(snapshot?.queueRecovery?.items[1].images?.[0].data).toBe('YQ==');
    await manager.handle({ type: 'gui_queue_received', chatId, recoveryId: 'rescue' });
    reconnect();
    expect(snapshot?.queueRecovery).toBeUndefined();
  } finally { await manager.close(); }
}));

test('closing a starting tab waits for the spawned process to exit', () => withFakeOmp(async cwd => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const start = OmpProcess.startChat;
  let child: OmpProcess | undefined;
  const spawn = spyOn(OmpProcess, 'startChat').mockImplementation(async (...args) => {
    started.resolve();
    await release.promise;
    return child = await start(...args);
  });
  const manager = new ChatManager(() => {});
  try {
    const chat = await manager.handle({ type: 'gui_create', cwd }) as ChatInfo;
    await started.promise;
    const closing = manager.handle({ type: 'gui_close', chatId: chat.id });
    release.resolve();
    await closing;
    expect(child?.running).toBe(false);
  } finally { spawn.mockRestore(); release.resolve(); await manager.close(); }
}));

test('startup failure restores the initial text and attachment without sending them again', () => withFakeOmp(async cwd => {
  process.env.OMP_CLI = join(cwd, 'unavailable-omp.ts');
  const failed = Promise.withResolvers<GuiSnapshotFrame>();
  const manager = new ChatManager(frame => {
    if (frame.type === 'gui_snapshot' && (frame as GuiSnapshotFrame).snapshot.info.status === 'failed') {
      failed.resolve(frame as GuiSnapshotFrame);
    }
  });
  const image = { type: 'image', data: 'YQ==', mimeType: 'image/png' };
  try {
    await manager.handle({ type: 'gui_create', cwd, message: 'initial message', images: [image] });
    const { snapshot } = await failed.promise;
    expect(snapshot.editorUpdate).toMatchObject({ text: 'initial message', images: [image] });
    expect(snapshot.editorUpdate?.outcomeUnknown).toBeUndefined();
    expect(snapshot.transcript).toEqual([]);
  } finally { await manager.close(); }
}));
