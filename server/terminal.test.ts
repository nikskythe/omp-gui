import { afterEach, expect, jest, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeTerminals, parseTerminalMessage, TerminalSession, terminalArgs, type TerminalSocket } from './terminal';

type Frame = { type: 'output'; data: string } | { type: 'exit'; code: number } | { type: 'error'; message: string };

/**
 * Fake OMP CLI: proves the child is alive and owned by exactly one panel, then never exits on its own.
 * The interval is inside a separate OS process, so fake timers in the test cannot control it.
 */
const FIXTURE = "console.log('FAKE_READY ' + process.pid);\nsetInterval(() => {}, 1000);\n";
const savedEnv = { cli: process.env.OMP_CLI, bun: process.env.OMP_BUN };
let workdir: string | undefined;

afterEach(async () => {
  try { await closeTerminals(); }
  finally {
    if (workdir) rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    workdir = undefined;
    restoreEnv('OMP_CLI', savedEnv.cli);
    restoreEnv('OMP_BUN', savedEnv.bun);
  }
});

function restoreEnv(key: 'OMP_CLI' | 'OMP_BUN', value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/** Point resolveLaunch() at a local fixture instead of any installed OMP or its config. */
function useFakeOmp(dir: string) {
  workdir = dir;
  const cli = join(dir, 'fake-omp-cli.js');
  writeFileSync(cli, FIXTURE);
  process.env.OMP_CLI = cli;
  process.env.OMP_BUN = process.execPath;
}

function fakeSocket(frames: Frame[]) {
  const state: { close?: { code?: number; reason?: string } } = {};
  const ws: TerminalSocket = {
    readyState: WebSocket.OPEN,
    send: (data) => { frames.push(JSON.parse(String(data))); return 0; },
    close: (code, reason) => { state.close = { code, reason }; },
  };
  return { ws, state };
}

function outputText(frames: Frame[]) {
  return frames.flatMap(frame => frame.type === 'output' ? [frame.data] : []).join('');
}

function childPid(frames: Frame[]) {
  const match = /FAKE_READY (\d+)/.exec(outputText(frames));
  return match ? Number(match[1]) : undefined;
}

// Real ConPTY child output and termination are platform events; fake timers cannot advance them.
async function eventually<T>(read: () => T | undefined, timeout = 8000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('Условие не выполнилось за ' + timeout + ' мс.');
    await Bun.sleep(10);
  }
}

const childAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
};

async function expectResolves(promise: Promise<unknown>, timeout = 2500) {
  const result = await Promise.race([promise.then(() => 'done' as const), Bun.sleep(timeout).then(() => 'timeout' as const)]);
  expect(result).toBe('done');
}

function startSession(dir: string, frames: Frame[]) {
  const { ws, state } = fakeSocket(frames);
  const session = new TerminalSession({ cwd: dir, launch: {} });
  session.open(ws);
  session.message(JSON.stringify({ type: 'resize', cols: 80, rows: 24 }));
  return { session, state };
}

interface TerminalEvents {
  frames: Frame[];
  socket: { close?: { code?: number } };
  output(text: string): void;
  ptyExit(status: number): void;
  processExit(code: number): void;
  readonly exitCode: number | null;
}

async function withTerminalEvents(run: (events: TerminalEvents) => Promise<void>) {
  const exit = Promise.withResolvers<number>();
  let exitCode: number | null = null;
  let callbacks: Bun.TerminalOptions;
  const processExit = (code: number) => {
    exitCode = code;
    exit.resolve(code);
  };
  const terminal = { close() {} } as Bun.Terminal;
  const proc = { terminal, exited: exit.promise, get exitCode() { return exitCode; }, kill: () => processExit(143) };
  const spawn = spyOn(Bun, 'spawn').mockImplementation(((_command: string[], options: { terminal: Bun.TerminalOptions }) => {
    callbacks = options.terminal;
    return proc;
  }) as unknown as typeof Bun.spawn);
  const previousCli = process.env.OMP_CLI;
  process.env.OMP_CLI = import.meta.path;
  const frames: Frame[] = [];
  jest.useFakeTimers();
  try {
    const { session, state } = startSession(import.meta.dir, frames);
    try {
      await run({
        frames, socket: state, processExit,
        output: text => callbacks.data?.(terminal, new TextEncoder().encode(text)),
        ptyExit: status => callbacks.exit?.(terminal, status, null),
        get exitCode() { return exitCode; },
      });
    } finally { session.close(); }
  } finally {
    jest.useRealTimers();
    spawn.mockRestore();
    restoreEnv('OMP_CLI', previousCli);
  }
}

test('терминал дочитывает поздний вывод после завершения процесса и передаёт его код после EOF', () => withTerminalEvents(async events => {
  events.processExit(17);
  await Promise.resolve();
  jest.advanceTimersByTime(150);
  expect(events.socket.close).toBeUndefined();

  events.output('Последняя строка');
  events.ptyExit(0);
  expect(events.frames).toEqual([{ type: 'output', data: 'Последняя строка' }, { type: 'exit', code: 17 }]);
  expect(events.socket.close?.code).toBe(1000);
}));

test('ошибка чтения PTY останавливает ещё живой процесс и закрывает терминал с ошибкой', () => withTerminalEvents(async events => {
  events.output('Перед ошибкой');
  events.ptyExit(1);
  await Promise.resolve();
  expect(events.exitCode).not.toBeNull();
  expect(events.frames).toEqual([
    { type: 'output', data: 'Перед ошибкой' },
    { type: 'error', message: expect.stringContaining('Ошибка чтения') },
  ]);
  expect(events.socket.close?.code).toBe(1011);
}));

test('чистый EOF до завершения процесса не подменяет его код', () => withTerminalEvents(async events => {
  events.ptyExit(0);
  expect(events.socket.close).toBeUndefined();
  events.processExit(9);
  await Promise.resolve();
  expect(events.frames).toEqual([{ type: 'exit', code: 9 }]);
}));

test('терминал завершает ожидание, даже если EOF не пришёл', () => withTerminalEvents(async events => {
  events.processExit(7);
  await Promise.resolve();
  jest.advanceTimersByTime(3000);
  expect(events.frames).toEqual([{ type: 'exit', code: 7 }]);
  expect(events.socket.close?.code).toBe(1000);
}));

test('чистый EOF при зависшем процессе ограничен таймаутом и приводит к ошибке', () => withTerminalEvents(async events => {
  events.ptyExit(0);
  jest.advanceTimersByTime(3000);
  expect(events.frames).toEqual([{ type: 'error', message: expect.stringContaining('процесс не завершился') }]);
  expect(events.socket.close?.code).toBe(1011);
}));

test('terminal frames accept only input text and bounded resize', () => {
  expect(parseTerminalMessage('{"type":"input","data":"\\u001b[A"}')).toEqual({ type: 'input', data: '\u001b[A' });
  expect(parseTerminalMessage('{"type":"resize","cols":120,"rows":40}')).toEqual({ type: 'resize', cols: 120, rows: 40 });
  for (const raw of ['nope', 'null', '{"type":"input","data":1}', '{"type":"resize","cols":0,"rows":40}',
    '{"type":"resize","cols":1e9,"rows":40}', '{"type":"resize","cols":80.5,"rows":24}', '{"type":"spawn","command":"cmd"}']) {
    expect(parseTerminalMessage(raw)).toBeUndefined();
  }
});

test('terminal launch is interactive, in a fresh session, and always asks approvals', () => {
  const args = terminalArgs({ cwd: 'C:/work', launch: { profile: 'review', tools: 'none', noExtensions: true } });
  expect(args.slice(0, 8)).toEqual(['--cwd', 'C:/work', '--profile', 'review', '--no-tools', '--no-extensions', '--approval-mode', 'always-ask']);
  expect(args).not.toContain('--mode');
  expect(args[8]).toBe('--session-id');
  expect(args[9]).toMatch(/^[0-9a-f-]{36}$/);
  expect(terminalArgs({ cwd: 'C:/work', launch: {} })[9]).not.toBe(args[9]);
});

test('a terminal panel owns its child and closeTerminals stops it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-terminal-'));
  useFakeOmp(dir);
  const frames: Frame[] = [];
  const { state } = startSession(dir, frames);

  const pid = await eventually(() => childPid(frames));
  expect(childAlive(pid)).toBe(true);

  await expectResolves(closeTerminals());
  await eventually(() => childAlive(pid) ? undefined : true);
  expect(frames.some(frame => frame.type === 'error')).toBe(true);
  expect(state.close).toEqual({ code: 1011, reason: 'Terminal error' });
});

test('each terminal owns a separate child and closeTerminals stops the rest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-terminal-'));
  useFakeOmp(dir);
  const framesA: Frame[] = [];
  const framesB: Frame[] = [];
  const a = startSession(dir, framesA);
  const b = startSession(dir, framesB);

  const [pidA, pidB] = await Promise.all([
    eventually(() => childPid(framesA)),
    eventually(() => childPid(framesB)),
  ]);
  expect(pidA).not.toBe(pidB);
  expect(outputText(framesA)).toContain('FAKE_READY ' + pidA);
  expect(outputText(framesB)).toContain('FAKE_READY ' + pidB);
  expect(outputText(framesA)).not.toContain('FAKE_READY ' + pidB);
  expect(outputText(framesB)).not.toContain('FAKE_READY ' + pidA);

  a.session.close();
  await eventually(() => childAlive(pidA) ? undefined : true);
  expect(childAlive(pidB)).toBe(true);

  await expectResolves(closeTerminals());
  await eventually(() => childAlive(pidB) ? undefined : true);
  expect(framesB.some(frame => frame.type === 'error')).toBe(true);
  expect(b.state.close).toEqual({ code: 1011, reason: 'Terminal error' });
});
