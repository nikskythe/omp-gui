import { expect, setSystemTime, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PromptLoop } from './prompt-loop';
import { RPC_OUTCOME_UNKNOWN } from './rpc-policy';
import { ScheduledPrompts } from './scheduled-prompts';
import type { PromptLoopState } from './types';

function nextTurn() {
  const turn = Promise.withResolvers<void>();
  setImmediate(turn.resolve);
  return turn.promise;
}

for (const scenario of [
  { name: 'iteration limit', prompts: 2, gates: 0 },
  { name: 'until success', mode: 'until', exitCode: 0, prompts: 1, gates: 1 },
  { name: 'until failure', mode: 'until', exitCode: 1, prompts: 2, gates: 1 },
  { name: 'while failure', mode: 'while', exitCode: 1, prompts: 1, gates: 1 },
  { name: 'time limit', expires: true, prompts: 1, gates: 0 },
  { name: 'provider error', failed: true, prompts: 1, gates: 0 },
]) test(`loop stops at ${scenario.name}`, async () => {
  const done = Promise.withResolvers<PromptLoopState>();
  let prompts = 0;
  let gates = 0;
  const loop = new PromptLoop(async (type, _params, id) => {
    if (type === 'bash') { gates++; return { exitCode: scenario.exitCode }; }
    prompts++;
    if (scenario.expires) setSystemTime(Date.now() + 120_000);
    loop.observe({ type: 'prompt_result', id: 'foreign-id', status: 'aborted', agentInvoked: true });
    loop.observe({ type: 'prompt_result', id, status: scenario.failed ? 'error' : 'completed', agentInvoked: true, sessionSettled: false });
    loop.observe({ type: 'session_settled' });
    loop.observe({ type: 'session_settled' });
  }, state => { if (state && state.status !== 'running') done.resolve(state); });
  try {
    loop.start({ type: 'gui_loop_start', message: 'request', count: 2, minutes: 1,
      mode: scenario.mode, command: scenario.mode && 'test', confirmed: true }, true);
    const result = await done.promise;
    expect(result.status).toBe(scenario.failed ? 'failed' : 'completed');
    expect(prompts).toBe(scenario.prompts);
    expect(gates).toBe(scenario.gates);
  } finally { loop.stop(); setSystemTime(); }
});

test('stopping during a shell check prevents a follow-up when the check returns', async () => {
  const checking = Promise.withResolvers<void>();
  const shellResult = Promise.withResolvers<{ exitCode: number }>();
  const calls: string[] = [];
  const loop = new PromptLoop(async (type, _params, id) => {
    calls.push(type);
    if (type === 'bash') { checking.resolve(); return shellResult.promise; }
    if (type === 'prompt') loop.observe({ type: 'prompt_result', id, status: 'completed', agentInvoked: true, sessionSettled: true });
  }, () => {});
  loop.start({ type: 'gui_loop_start', message: 'request', count: 4, mode: 'while', command: 'test', confirmed: true }, true);
  await checking.promise;
  loop.stop();
  shellResult.resolve({ exitCode: 0 });
  await nextTurn();
  expect(calls).toEqual(['prompt', 'bash', 'abort_bash']);
});

for (const phase of ['paused', 'settling', 'admission', 'yielded', 'bash'] as const) {
  test(`loop deadline expires during ${phase} and cancels only its own active work`, async () => {
    const done = Promise.withResolvers<PromptLoopState>();
    const pending = Promise.withResolvers<undefined>();
    const calls: string[] = [];
    const loop = new PromptLoop(async (type, _params, id) => {
      calls.push(type);
      if (type === 'bash' || (type === 'prompt' && phase === 'admission')) return pending.promise;
      if (type !== 'prompt') return;
      if (phase === 'yielded') {
        loop.observe({ type: 'agent_start' });
        loop.observe({ type: 'agent_end' });
        loop.observe({ type: 'agent_start' }); // Subsequent work does not belong to this prompt.
        return;
      }
      if (phase === 'paused') loop.pause();
      loop.observe({ type: 'prompt_result', id, status: 'completed', agentInvoked: true,
        sessionSettled: phase === 'paused' || phase === 'bash' });
    }, state => {
      if (state?.status === 'running' && state.iteration === 0) setSystemTime(state.dueAt! - 150);
      if (state?.status === 'completed' || state?.status === 'failed') done.resolve(state);
    });
    try {
      loop.start({ type: 'gui_loop_start', message: 'request', minutes: 1,
        mode: phase === 'bash' ? 'while' : undefined, command: 'test', confirmed: true }, true);
      expect(await done.promise).toMatchObject({ status: 'completed', iteration: 1 });
      expect(calls).toEqual(phase === 'bash' ? ['prompt', 'bash', 'abort_bash'] : phase === 'admission' ? ['prompt', 'abort'] : ['prompt']);
    } finally { loop.stop(); pending.resolve(undefined); setSystemTime(); }
  });
}

test('loop fails when a local response has no prompt result to wait for', async () => {
  const done = Promise.withResolvers<PromptLoopState>();
  const calls: string[] = [];
  const loop = new PromptLoop(async type => {
    calls.push(type);
    return { agentInvoked: false };
  }, state => { if (state?.status === 'failed') done.resolve(state); });
  try {
    loop.start({ type: 'gui_loop_start', message: 'request', count: 2 }, false);
    expect(await done.promise).toMatchObject({ status: 'failed', iteration: 1 });
    expect(calls).toEqual(['prompt']);
  } finally { loop.stop(); }
});

test('pause lets the current turn settle without consuming the next iteration', async () => {
  const first = Promise.withResolvers<string>();
  const done = Promise.withResolvers<void>();
  let prompts = 0;
  const loop = new PromptLoop(async (_type, _params, id) => {
    if (++prompts === 1) first.resolve(id!);
    else loop.observe({ type: 'prompt_result', id, status: 'completed', agentInvoked: true, sessionSettled: true });
  }, state => { if (state?.status === 'completed') done.resolve(); });
  try {
    loop.start({ type: 'gui_loop_start', message: 'request', count: 2 }, false);
    const id = await first.promise;
    loop.pause();
    loop.observe({ type: 'prompt_result', id, status: 'completed', agentInvoked: true, sessionSettled: true });
    await nextTurn();
    expect(prompts).toBe(1);
    loop.resume();
    await done.promise;
    expect(prompts).toBe(2);
  } finally { loop.stop(); }
});

test('a slow session with over 20 due jobs cannot block deliveries to other sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-schedule-slow-'));
  const slow = Promise.withResolvers<boolean>();
  const sent: string[] = [];
  let busyAttempts = 0;
  const schedule = new ScheduledPrompts(async job => {
    if (job.sessionId === 'busy') { busyAttempts++; return slow.promise; }
    sent.push(job.sessionId);
    return true;
  }, join(root, 'schedule.sqlite'));
  const dueAt = Date.now() + 60_000;
  const ticks: Promise<void>[] = [];
  try {
    for (let i = 0; i < 21; i++) schedule.add('busy', {}, dueAt + i, `request ${i}`);
    for (let i = 0; i < 12; i++) schedule.add(`ready${i}`, {}, dueAt + 21 + i, `request ${i}`);
    setSystemTime(dueAt + 100);
    ticks.push(schedule.tick());
    await nextTurn();
    expect(busyAttempts).toBe(1);
    expect(sent).toContain('ready0');
    const lateDue = Date.now() + 60_000;
    schedule.add('late', {}, lateDue, 'added during a slow delivery');
    setSystemTime(lateDue);
    for (let i = 0; i < 12 && !sent.includes('late'); i++) {
      ticks.push(schedule.tick());
      await nextTurn();
    }
    expect(sent).toContain('late');
    expect(new Set(sent).size).toBe(13);
    slow.resolve(false);
    await Promise.all(ticks);
    await schedule.tick();
    expect(busyAttempts).toBe(1);
    setSystemTime(lateDue + 10_000);
    await schedule.tick();
    expect(busyAttempts).toBe(2);
  } finally {
    slow.resolve(false);
    await Promise.all(ticks);
    schedule.close();
    setSystemTime();
    await rm(root, { force: true, recursive: true });
  }
});

test('the scheduler bounds concurrent claims even with many independent sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-schedule-limit-'));
  const release = Promise.withResolvers<boolean>();
  let started = 0;
  const schedule = new ScheduledPrompts(async () => { started++; return release.promise; }, join(root, 'schedule.sqlite'));
  const ticks: Promise<void>[] = [];
  try {
    const dueAt = Date.now() + 60_000;
    for (let i = 0; i < 24; i++) schedule.add(`session${i}`, {}, dueAt, 'request');
    setSystemTime(dueAt);
    ticks.push(schedule.tick());
    await nextTurn();
    expect(started).toBeGreaterThan(1);
    expect(started).toBeLessThan(24);
    const inFlight = started;
    ticks.push(schedule.tick());
    await nextTurn();
    expect(started).toBe(inFlight);
    release.resolve(true);
    await Promise.all(ticks);
    await schedule.tick();
    expect(started).toBeGreaterThan(inFlight);
  } finally {
    release.resolve(false);
    await Promise.all(ticks);
    schedule.close();
    setSystemTime();
    await rm(root, { force: true, recursive: true });
  }
});

test('early busy sessions back off instead of indefinitely hiding later due jobs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-schedule-fair-'));
  const attempted: string[] = [];
  const schedule = new ScheduledPrompts(async job => {
    attempted.push(job.sessionId);
    return job.sessionId === 'ready';
  }, join(root, 'schedule.sqlite'));
  try {
    const dueAt = Date.now() + 60_000;
    for (let i = 0; i < 24; i++) schedule.add(`busy${i}`, {}, dueAt + i, 'retry later');
    schedule.add('ready', {}, dueAt + 24, 'deliver now');
    setSystemTime(dueAt + 100);
    for (let i = 0; i < 25; i++) await schedule.tick();
    expect(attempted).toContain('ready');
    expect(attempted.filter(id => id === 'busy0')).toHaveLength(1);
    expect(schedule.list('ready')).toEqual([]);
  } finally { schedule.close(); setSystemTime(); await rm(root, { force: true, recursive: true }); }
});

test('Relay isolates jobs with the same session and profile in different effective histories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-schedule-storage-'));
  const path = join(root, 'schedule.sqlite');
  const previousStorage = process.env.OMP_SESSIONS_DIR;
  const previousProfile = process.env.OMP_PROFILE;
  const attempted: string[] = [];
  const first = new ScheduledPrompts(async job => { attempted.push(`first:${job.message}`); return true; }, path);
  const second = new ScheduledPrompts(async job => { attempted.push(`second:${job.message}`); return true; }, path);
  try {
    process.env.OMP_PROFILE = 'default';
    process.env.OMP_SESSIONS_DIR = join(root, 'first');
    const dueAt = Date.now() + 60_000;
    const [job] = first.add('session', { profile: 'default' }, dueAt, 'first job');
    expect(first.list('session', undefined).map(item => item.id)).toEqual([job.id]);
    first.add('removed', {}, dueAt, 'will be removed');
    first.removeSession('removed', 'default');
    expect(first.list('removed')).toEqual([]);

    process.env.OMP_SESSIONS_DIR = join(root, 'second');
    second.add('session', {}, dueAt + 1, 'second job');
    expect(second.cancel('session', 'default', job.id).map(item => item.message)).toEqual(['second job']);
    setSystemTime(dueAt + 100);
    await second.tick();
    second.removeSession('session');
    expect(attempted).toEqual(['second:second job']);

    process.env.OMP_SESSIONS_DIR = join(root, 'first');
    expect(first.list('session')).toMatchObject([{ id: job.id, status: 'pending' }]);
    await first.tick();
    expect(attempted).toEqual(['second:second job', 'first:first job']);
  } finally {
    first.close();
    second.close();
    if (previousStorage === undefined) delete process.env.OMP_SESSIONS_DIR;
    else process.env.OMP_SESSIONS_DIR = previousStorage;
    if (previousProfile === undefined) delete process.env.OMP_PROFILE;
    else process.env.OMP_PROFILE = previousProfile;
    setSystemTime();
    await rm(root, { force: true, recursive: true });
  }
});

test('scheduled prompts survive reopening; failed and unacknowledged deliveries are not retried', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-schedule-'));
  const path = join(root, 'schedule.sqlite');
  const sent: string[] = [];
  const first = new ScheduledPrompts(async job => { sent.push(job.message); return true; }, path);
  let second: ScheduledPrompts | undefined;
  try {
    const [closed] = first.add('session1', { profile: 'review', tools: 'none' }, Date.now() + 60_000, 'cancel me');
    first.add('session1', { profile: 'review', tools: 'none' }, Date.now() + 60_000, 'deliver');
    first.add('session2', { profile: 'other' }, Date.now() + 60_000, 'failed');
    first.add('session2', { profile: 'other' }, Date.now() + 60_000, 'unacknowledged');
    expect(first.cancel('session2', 'other', closed.id)).toHaveLength(2);
    first.cancel('session1', 'review', closed.id);
    await first.tick();
    expect(sent).toEqual([]);
    first.close();
    second = new ScheduledPrompts(async job => {
      sent.push(job.message);
      if (job.message === 'failed') throw new Error('test refusal');
      if (job.message === 'unacknowledged') throw new Error('ack timeout', { cause: 'RPC_OUTCOME_UNKNOWN' });
      expect(JSON.parse(job.launchJson).tools).toBe('none');
      return true;
    }, path);
    setSystemTime(Date.now() + 120_000);
    await second.tick();
    await second.tick();
    expect(sent.sort()).toEqual(['deliver', 'failed', 'unacknowledged']);
    expect(second.list('session1', 'review')).toEqual([]);
    const failures = second.list('session2', 'other');
    expect(failures.find(job => job.message === 'failed')).toMatchObject({ status: 'failed', error: 'test refusal' });
    const unknown = failures.find(job => job.message === 'unacknowledged')!;
    expect(unknown).toMatchObject({ status: 'unknown', error: 'ack timeout' });
    expect(second.cancel('session2', 'other', unknown.id).map(job => job.message)).toEqual(['failed']);
  } finally { if (second) second.close(); else first.close(); setSystemTime(); await rm(root, { force: true, recursive: true }); }
});

for (const outcome of ['sent', 'failed', 'unknown', 'busy'] as const) {
  test(`сбой записи результата (${outcome}) не заставляет Relay повторять доставку`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'relay-schedule-completion-'));
    const path = join(root, 'schedule.sqlite');
    const attempted: string[] = [];
    const sender = new ScheduledPrompts(async job => {
      attempted.push(`sender:${job.id}`);
      if (outcome === 'failed') throw new Error('Отказ');
      if (outcome === 'unknown') throw new Error('Нет подтверждения', { cause: RPC_OUTCOME_UNKNOWN });
      return outcome === 'sent';
    }, path);
    const peer = new ScheduledPrompts(async job => { attempted.push(`peer:${job.id}`); return true; }, path);
    try {
      const dueAt = Date.now() + 60_000;
      const [job] = sender.add('session', {}, dueAt, 'Отложенный запрос');
      const db = new Database(path);
      try {
        const operation = outcome === 'sent' ? "DELETE ON schedule WHEN OLD.status = 'sending'"
          : outcome === 'busy' ? 'UPDATE OF nextAttempt ON schedule'
          : "UPDATE OF status ON schedule WHEN OLD.status = 'sending'";
        db.exec(`CREATE TRIGGER block_completion BEFORE ${operation}
          BEGIN SELECT RAISE(ABORT, 'Сбой записи результата'); END;`);
        setSystemTime(dueAt);
        await sender.tick();
        expect(peer.cancel('session', undefined, job.id)).toMatchObject([{ id: job.id, status: 'sending' }]);
        await peer.tick();
        expect(attempted).toEqual([`sender:${job.id}`]);
      } finally {
        db.exec('DROP TRIGGER IF EXISTS block_completion');
        db.close();
      }

      // Закрытый экземпляр тоже должен сохранить результат, не принимая новые задания.
      if (outcome === 'unknown') sender.close();
      await sender.tick();
      await peer.tick();
      expect(attempted).toEqual([`sender:${job.id}`]);
      if (outcome === 'sent') {
        expect(peer.list('session')).toEqual([]);
      } else if (outcome === 'busy') {
        expect(peer.list('session')).toMatchObject([{ id: job.id, status: 'pending' }]);
        setSystemTime(dueAt + 10_000);
        await peer.tick();
        expect(attempted).toEqual([`sender:${job.id}`, `peer:${job.id}`]);
        expect(peer.list('session')).toEqual([]);
      } else {
        expect(peer.list('session')).toMatchObject([{
          id: job.id, status: outcome, error: outcome === 'failed' ? 'Отказ' : 'Нет подтверждения',
        }]);
      }
    } finally {
      sender.close();
      peer.close();
      await sender.tick();
      setSystemTime();
      await rm(root, { force: true, recursive: true });
    }
  });
}

test('a live sender cannot be dismissed by another Relay, but its interrupted send can', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-schedule-owner-'));
  const path = join(root, 'schedule.sqlite');
  const attempted: string[] = [];
  const schedule = new ScheduledPrompts(async job => { attempted.push(job.id); return true; }, path);
  try {
    const dueAt = Date.now() + 60_000;
    const [job] = schedule.add('session', {}, dueAt, 'test delivery');
    const claimed = Promise.withResolvers<void>();
    const child = Bun.spawn([process.execPath, '-e', `
      import { ScheduledPrompts } from ${JSON.stringify(import.meta.resolve('./scheduled-prompts'))};
      Date.now = () => ${dueAt};
      const schedule = new ScheduledPrompts(async () => {
        process.send("claimed");
        // This attempt cannot finish before the parent terminates the child.
        await new Response(Bun.stdin.stream()).text();
        return true;
      }, ${JSON.stringify(path)});
      await schedule.tick();
      schedule.close();
    `], {
      ipc(message) { if (message === 'claimed') claimed.resolve(); },
      stdin: 'pipe',
      stderr: 'inherit',
    });
    try {
      await Promise.race([claimed.promise, child.exited.then(code => { throw new Error('Sender exited: ' + code); })]);
      expect(schedule.list('session')[0]).toMatchObject({ id: job.id, status: 'sending' });
      expect(schedule.cancel('session', undefined, job.id)[0]).toMatchObject({ id: job.id, status: 'sending' });
    } finally { child.kill(); await child.exited; }

    setSystemTime(dueAt);
    await schedule.tick();
    expect(attempted).toEqual([]);
    expect(schedule.list('session')[0]).toMatchObject({ id: job.id, status: 'unknown' });
    expect(schedule.cancel('session', undefined, job.id)).toEqual([]);
  } finally { schedule.close(); setSystemTime(); await rm(root, { force: true, recursive: true }); }
});

test('legacy pending jobs stay unclaimed until a Relay finds their sessions in its history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-schedule-legacy-storage-'));
  const path = join(root, 'schedule.sqlite');
  const previousStorage = process.env.OMP_SESSIONS_DIR;
  const previousProfile = process.env.OMP_PROFILE;
  const db = new Database(path);
  try {
    db.exec(`CREATE TABLE schedule (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, profile TEXT, message TEXT NOT NULL,
      dueAt INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT, launchJson TEXT NOT NULL
    );
    INSERT INTO schedule VALUES
      ('job', 'session', 'default', 'legacy', 0, 'pending', NULL, '{"profile":"default"}'),
      ('cancelled', 'cancel', 'default', 'cancelled', 0, 'pending', NULL, '{}'),
      ('removed', 'remove', 'default', 'removed', 0, 'pending', NULL, '{}');`);
  } finally { db.close(); }
  const attempted: string[] = [];
  const first = new ScheduledPrompts(async () => { attempted.push('wrong history'); return true; }, path);
  const second = new ScheduledPrompts(async job => { attempted.push(job.message); return true; }, path);
  try {
    process.env.OMP_PROFILE = 'default';
    process.env.OMP_SESSIONS_DIR = join(root, 'missing');
    await first.tick();
    expect(attempted).toEqual([]);

    const sessions = join(root, 'history');
    const project = join(sessions, 'project');
    await mkdir(project, { recursive: true });
    await Bun.write(join(project, 'session.jsonl'), JSON.stringify({ type: 'session', id: 'session', cwd: project }) + '\n');
    process.env.OMP_SESSIONS_DIR = sessions;
    expect(second.list('session')).toMatchObject([{ id: 'job', status: 'pending' }]);
    expect(second.cancel('cancel', undefined, 'cancelled')).toEqual([]);
    second.removeSession('remove');
    expect(second.list('remove', 'default')).toEqual([]);
    await second.tick();
    expect(attempted).toEqual(['legacy']);
    expect(second.list('session')).toEqual([]);
  } finally {
    first.close();
    second.close();
    if (previousStorage === undefined) delete process.env.OMP_SESSIONS_DIR;
    else process.env.OMP_SESSIONS_DIR = previousStorage;
    if (previousProfile === undefined) delete process.env.OMP_PROFILE;
    else process.env.OMP_PROFILE = previousProfile;
    await rm(root, { force: true, recursive: true });
  }
});

test('legacy sending rows without a verifiable owner can be dismissed after migration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-schedule-legacy-'));
  const path = join(root, 'schedule.sqlite');
  const db = new Database(path);
  try {
    db.exec(`CREATE TABLE schedule (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, profile TEXT, message TEXT NOT NULL,
      dueAt INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT, launchJson TEXT NOT NULL
    );
    INSERT INTO schedule VALUES ('job', 'session', NULL, 'message', 0, 'sending', NULL, '{}');`);
  } finally { db.close(); }
  const schedule = new ScheduledPrompts(async () => true, path);
  try {
    expect(schedule.list('session')[0]).toMatchObject({ id: 'job', status: 'unknown' });
    expect(schedule.cancel('session', undefined, 'job')).toEqual([]);
  } finally { schedule.close(); await rm(root, { force: true, recursive: true }); }
});
