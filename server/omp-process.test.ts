import { expect, jest, spyOn, test } from 'bun:test';
import { MessageChannel } from 'node:worker_threads';
import { OmpProcess } from './omp-process';
import { RPC_OUTCOME_UNKNOWN } from './rpc-policy';

const encoder = new TextEncoder();

function outputPipe() {
  let controller!: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(value) { controller = value; },
    cancel() { cancelled = true; },
  });
  return {
    stream,
    write(text: string) { controller.enqueue(encoder.encode(text)); },
    close() { if (!cancelled) controller.close(); },
    get cancelled() { return cancelled; },
  };
}

async function nextTurn() {
  const turn = Promise.withResolvers<void>();
  const { port1, port2 } = new MessageChannel();
  port1.once('message', () => turn.resolve());
  port2.postMessage(null);
  await turn.promise;
  port1.close();
  port2.close();
}

async function settled<T>(promise: Promise<T>) {
  const result = await Promise.race([promise.then(value => ({ value })), nextTurn()]);
  if (!result) throw new Error('Операция осталась незавершённой после обработки событий.');
  return result.value;
}

interface ProcessFixture {
  omp: OmpProcess;
  stdout: { write(text: string): void; readonly cancelled: boolean };
  stderr: { write(text: string): void; readonly cancelled: boolean };
  signals: NodeJS.Signals[];
  exit(code: number): void;
  eof(): void;
}

async function withChild(run: (fixture: ProcessFixture) => Promise<void>) {
  const stdout = outputPipe();
  const stderr = outputPipe();
  const exited = Promise.withResolvers<number>();
  const signals: NodeJS.Signals[] = [];
  let exitCode: number | null = null;
  let pipesClosed = false;
  const exit = (code: number) => {
    if (exitCode !== null) return;
    exitCode = code;
    exited.resolve(code);
  };
  const eof = () => {
    if (pipesClosed) return;
    pipesClosed = true;
    stdout.close();
    stderr.close();
  };
  const child = {
    get exitCode() { return exitCode; },
    exited: exited.promise,
    stdout: stdout.stream,
    stderr: stderr.stream,
    stdin: { write() {}, flush() {} },
    kill(signal: NodeJS.Signals) { signals.push(signal); },
    unref() {},
  };
  const spawn = spyOn(Bun, 'spawn').mockReturnValue(child as unknown as Bun.Subprocess);
  const previousCli = process.env.OMP_CLI;
  process.env.OMP_CLI = import.meta.path;
  jest.useFakeTimers();
  try {
    let omp: OmpProcess;
    try { omp = new OmpProcess(import.meta.dir); }
    finally {
      spawn.mockRestore();
      if (previousCli === undefined) delete process.env.OMP_CLI;
      else process.env.OMP_CLI = previousCli;
    }
    try { await run({ omp, stdout, stderr, signals, exit, eof }); }
    finally {
      exit(0);
      eof();
      await settled(omp.close());
    }
  } finally { jest.useRealTimers(); }
}

test('закрытие до ready не оставляет необработанного отклонения', () => withChild(async ({ omp, exit, eof }) => {
  const closing = omp.close();
  exit(0);
  eof();
  await settled(closing);
  await nextTurn(); // Обработчик ready появляется только после проверки необработанных отклонений.
  await expect(omp.ready).rejects.toThrow();
}));

test('последний ответ доставляется, но зависшие каналы не задерживают остальные RPC', () => withChild(async ({ omp, stdout, stderr, exit }) => {
  stdout.write('{"type":"ready"}\n');
  await settled(omp.ready);
  const pending = omp.request('prompt').catch(error => error);
  const last = omp.request('get_state', {}, { id: 'last' });
  await Promise.resolve();

  exit(23);
  await nextTurn();
  stderr.write('Диагностика процесса\n');
  stdout.write('{"type":"response","id":"last","success":true,"data":"последний ответ"}\n');

  expect(await settled(last)).toBe('последний ответ');
  jest.advanceTimersByTime(2500);
  expect(await settled(pending)).toMatchObject({
    cause: RPC_OUTCOME_UNKNOWN,
    message: expect.stringContaining('Диагностика процесса'),
  });
  expect(stdout.cancelled).toBe(true);
  expect(stderr.cancelled).toBe(true);
}));

test('закрытие принудительно останавливает OMP и завершает RPC даже без уведомления о выходе', () => withChild(async ({ omp, stdout, stderr, signals }) => {
  stdout.write('{"type":"ready"}\n');
  await settled(omp.ready);
  const pending = omp.request('prompt').catch(error => error);
  await Promise.resolve();

  const closing = Promise.all([omp.close(), omp.close()]);
  jest.advanceTimersByTime(2500);
  await settled(closing);
  expect(await settled(pending)).toMatchObject({ cause: RPC_OUTCOME_UNKNOWN });
  expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
  expect(stdout.cancelled).toBe(true);
  expect(stderr.cancelled).toBe(true);
}));
