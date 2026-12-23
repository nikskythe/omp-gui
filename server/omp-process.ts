import { EventEmitter } from 'node:events';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { MAX_RPC_REQUEST_BYTES, validResponse, type ApprovalMode, type Frame, type ResponseFrame } from './types';
import { ompRequestTimeout, rpcAdmissionUnknown } from './rpc-policy';

const CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const STOP_GRACE_MS = 500;
const FORCE_STOP_WAIT_MS = 500;
const OUTPUT_DRAIN_MS = 500;
const packagePath = '@oh-my-pi/pi-coding-agent/dist/cli.js';
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function resolveLaunch(): [string, string] {
  const bun = process.env.OMP_BUN ?? process.execPath;
  const found = Bun.which('omp', { PATH: process.env.PATH });
  const cli = process.env.OMP_CLI ?? [
    process.env.APPDATA && join(process.env.APPDATA, 'npm/node_modules', packagePath),
    process.env.npm_config_prefix && join(process.env.npm_config_prefix, 'node_modules', packagePath),
    found && resolve(found, '../node_modules', packagePath),
    join(homedir(), '.bun/install/global/node_modules', packagePath),
    '/usr/local/lib/node_modules/' + packagePath,
  ].find((candidate) => candidate && existsSync(candidate));
  if (!cli || !existsSync(cli)) throw new Error('Не найден dist/cli.js OMP. Укажите путь в OMP_CLI.');
  return [bun, resolve(cli)];
}

type OutputReader = ReadableStreamDefaultReader<Uint8Array>;

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function approvalConfig(mode: ApprovalMode) {
  return `tools:\n  approvalMode: ${mode}\n`;
}

export class OmpProcess extends EventEmitter {
  private readonly child;
  private readonly startup = deferred<Frame>();
  private readonly pending = new Map<string, Deferred<ResponseFrame> & { type?: string }>();
  private maxFrameBytes = MAX_RPC_REQUEST_BYTES;
  private maxReassembledBytes = DEFAULT_MAX_REASSEMBLED_BYTES;
  private chunks?: { id: string; byteLength: number; parts: Buffer[] };
  private readonly exited: Promise<void>;
  private readonly startupTimer: ReturnType<typeof setTimeout>;
  private readonly stopDeadline = deferred<string>();
  private stopTimer?: ReturnType<typeof setTimeout>;
  private stopping = false;
  private readsCancelled = false;
  private stderr = '';
  private approvalWrite?: Promise<void>;
  readonly ready = this.startup.promise;

  static async startChat(cwd: string, args: string[], approval: ApprovalMode) {
    const directory = await mkdtemp(join(tmpdir(), 'relay-omp-'));
    try {
      await writeFile(join(directory, 'approval.yml'), approvalConfig(approval));
      // OMP watches explicit overlays. Pass this one last so the chat's mode wins without a fixed CLI override.
      return new OmpProcess(cwd, [...args, '--config', join(directory, 'approval.yml')], directory);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  constructor(cwd: string, args: string[] = [], private readonly configDirectory?: string) {
    super();
    this.child = Bun.spawn([...resolveLaunch(), '--mode', 'rpc-ui', '--cwd', cwd, ...args], {
      cwd, windowsHide: true, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    // Отменённый запуск может закрыть процесс, так и не запросив ready.
    void this.ready.catch(() => {});
    this.startupTimer = setTimeout(() => {
      this.stop('OMP не прислал ready за 15 секунд.' + (this.stderr ? '\n' + this.stderr.trim() : ''));
    }, 15_000);
    this.exited = this.waitForExit();
  }

  private async waitForExit() {
    const stdout = this.child.stdout.getReader();
    const stderr = this.child.stderr.getReader();
    const output = Promise.all([
      this.readFrames(stdout).catch((error: unknown) => {
        const message = errorText(error);
        this.emit('frame', { type: 'rpc_frame_error', error: message });
        this.stop(message);
      }),
      this.readText(stderr, chunk => { this.stderr = (this.stderr + chunk).slice(-3500); }).catch(() => {}),
    ]);
    const exit = await Promise.race([
      this.child.exited.catch(error => 'Не удалось дождаться завершения OMP: ' + errorText(error)),
      this.stopDeadline.promise,
    ]);
    this.stopping = true;
    clearTimeout(this.startupTimer);
    clearTimeout(this.stopTimer);

    let drained = false;
    if (typeof exit === 'number') {
      // Последний RPC-ответ может быть в буфере, а потомок OMP — всё ещё держать канал открытым.
      const drain = Promise.withResolvers<false>();
      const drainTimer = setTimeout(() => drain.resolve(false), OUTPUT_DRAIN_MS);
      drained = (await Promise.race([output, drain.promise])) !== false;
      clearTimeout(drainTimer);
    }
    if (!drained) {
      this.readsCancelled = true;
      this.chunks = undefined;
      void stdout.cancel().catch(() => {});
      void stderr.cancel().catch(() => {});
    }

    const reason = typeof exit === 'number' ? 'OMP завершился (код ' + exit + ').' : exit;
    const error = new Error(reason + (this.stderr ? '\n' + this.stderr.trim() : ''));
    this.startup.reject(error);
    for (const waiter of this.pending.values()) waiter.reject(waiter.type ? rpcAdmissionUnknown(waiter.type, error.message) : error);
    this.pending.clear();
    this.emit('exit', error);
    if (this.configDirectory) {
      await this.approvalWrite?.catch(() => {});
      await rm(this.configDirectory, { recursive: true, force: true, maxRetries: 3 }).catch(console.error);
    }
  }

  private stop(reason: string) {
    if (!this.running) return;
    this.stopping = true;
    clearTimeout(this.startupTimer);
    this.startup.reject(new Error(reason));
    this.signal('SIGTERM');
    this.stopTimer = setTimeout(() => {
      this.signal('SIGKILL');
      this.stopTimer = setTimeout(() => {
        this.child.unref();
        this.stopDeadline.resolve('Не удалось дождаться завершения процесса OMP.');
      }, FORCE_STOP_WAIT_MS);
    }, STOP_GRACE_MS);
  }

  private signal(signal: 'SIGTERM' | 'SIGKILL') {
    try { this.child.kill(signal); }
    catch (error) { console.error('Не удалось остановить OMP: ' + errorText(error)); }
  }

  async setApprovalMode(mode: ApprovalMode) {
    if (!this.configDirectory || !this.running) throw new Error('Процесс чата OMP недоступен.');
    if (this.approvalWrite) throw new Error('Режим подтверждения уже меняется.');
    const path = join(this.configDirectory, 'approval.yml');
    const next = path + '.tmp';
    this.approvalWrite = writeFile(next, approvalConfig(mode)).then(() => rename(next, path));
    try { await this.approvalWrite; }
    finally { this.approvalWrite = undefined; }
  }

  private async readText(reader: OutputReader, accept: (chunk: string) => void) {
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (this.readsCancelled) return;
        if (done) break;
        accept(decoder.decode(value, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail) accept(tail);
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  private async readFrames(reader: OutputReader) {
    let buffer = '';
    await this.readText(reader, chunk => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (line) this.acceptLine(line);
      }
      if (buffer.length > this.maxFrameBytes) throw new Error('Слишком большой незавершённый RPC-фрейм.');
    });
    if (this.readsCancelled) return;
    if (buffer.trim()) this.acceptLine(buffer.trim());
    if (this.chunks) this.chunkError('Неполный RPC-фрейм в конце вывода OMP.');
  }

  private acceptLine(line: string) {
    let frame: Frame;
    try {
      if (Buffer.byteLength(line) > this.maxFrameBytes) throw new Error('Слишком большой RPC-фрейм.');
      frame = JSON.parse(line);
      if (typeof frame?.type !== 'string') throw new Error('В RPC-фрейме отсутствует type.');
    } catch (error) {
      this.chunkError(errorText(error));
      return;
    }
    if (frame.type === 'rpc_chunk') {
      const logical = this.collectChunk(frame);
      if (logical) this.acceptFrame(logical);
      return;
    }
    if (this.chunks) this.chunkError('OMP прервал передачу RPC-фрейма.');
    this.acceptFrame(frame);
  }

  private acceptFrame(frame: Frame) {
    if (frame.type === 'ready') {
      clearTimeout(this.startupTimer);
      if (typeof frame.maxFrameBytes === 'number' && Number.isSafeInteger(frame.maxFrameBytes) && frame.maxFrameBytes > 0) {
        this.maxFrameBytes = Math.min(MAX_RPC_REQUEST_BYTES, frame.maxFrameBytes);
      }
      if (typeof frame.maxReassembledFrameBytes === 'number' && Number.isSafeInteger(frame.maxReassembledFrameBytes) && frame.maxReassembledFrameBytes > 0) {
        this.maxReassembledBytes = Math.min(DEFAULT_MAX_REASSEMBLED_BYTES, frame.maxReassembledFrameBytes);
      }
      if (!Array.isArray(frame.supportedProtocolVersions) || !frame.supportedProtocolVersions.includes(2)) {
        this.startup.resolve(frame);
      } else {
        const id = crypto.randomUUID();
        const waiter = deferred<ResponseFrame>();
        this.pending.set(id, waiter);
        const timer = setTimeout(() => waiter.reject(new Error('OMP не согласовал версию RPC.')), 5000);
        const finish = (version: unknown) => {
          clearTimeout(timer);
          this.pending.delete(id);
          this.startup.resolve(typeof version === 'number' ? { ...frame, protocolVersion: version } : frame);
        };
        void waiter.promise.then(response => finish(response.success ? 2 : undefined), () => finish(undefined));
        try { this.send({ type: 'negotiate_protocol', protocolVersion: 2, id }); }
        catch (error) { waiter.reject(error instanceof Error ? error : new Error(String(error))); }
      }
    }
    if (frame.type === 'response' && frame.id) {
      const waiter = this.pending.get(frame.id);
      if (!waiter) return;
      const command = waiter.type ?? 'negotiate_protocol';
      if (validResponse(frame, command)) waiter.resolve(frame);
      else waiter.reject(rpcAdmissionUnknown(command, 'Некорректный ответ OMP на ' + command + '.'));
      return;
    }
    this.emit('frame', frame);
  }

  private chunkError(error: string): undefined {
    this.chunks = undefined;
    this.emit('frame', { type: 'rpc_frame_error', error });
  }

  /** Protocol v2 sends the chunks of one logical frame contiguously, in order. */
  private collectChunk(frame: Frame): Frame | undefined {
    const { chunkId, index, count, byteLength, data } = frame;
    if (typeof chunkId !== 'string' || !chunkId || chunkId.length > 128 ||
      typeof index !== 'number' || !Number.isSafeInteger(index) ||
      typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) ||
      byteLength <= CHUNK_BYTES || byteLength > this.maxReassembledBytes ||
      typeof count !== 'number' || count !== Math.ceil(byteLength / CHUNK_BYTES) ||
      index < 0 || index >= count || typeof data !== 'string') {
      return this.chunkError('Некорректные параметры rpc_chunk-фрейма.');
    }

    const size = Math.min(CHUNK_BYTES, byteLength - index * CHUNK_BYTES);
    const padding = (3 - size % 3) % 3;
    if (data.length !== Math.ceil(size / 3) * 4 || /[^A-Za-z0-9+/=]/.test(data) ||
      data.indexOf('=') !== (padding ? data.length - padding : -1) ||
      (padding === 2 && !data.endsWith('=='))) {
      return this.chunkError('Некорректные данные rpc_chunk-фрейма.');
    }

    const entry = this.chunks ??= { id: chunkId, byteLength, parts: [] };
    if (entry.id !== chunkId || entry.byteLength !== byteLength || entry.parts.length !== index) {
      return this.chunkError('Нарушена последовательность rpc_chunk-фреймов.');
    }
    entry.parts.push(Buffer.from(data, 'base64'));
    if (entry.parts.length < count) return;
    this.chunks = undefined;

    try {
      const logical = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(entry.parts, byteLength))) as Frame;
      if (typeof logical?.type !== 'string' || logical.type === 'rpc_chunk') throw new Error('invalid type');
      return logical;
    } catch {
      return this.chunkError('Повреждённый rpc_chunk-фрейм.');
    }
  }

  get pid() { return this.running ? this.child.pid : undefined; }
  get running() { return !this.stopping && this.child.exitCode === null; }

  send(frame: Frame) {
    const line = JSON.stringify(frame) + '\n';
    if (Buffer.byteLength(line) > this.maxFrameBytes) throw new Error('Запрос превышает лимит RPC-фрейма (' + Math.round(this.maxFrameBytes / 1024) + ' КиБ). Уменьшите вложения.');
    this.writeLine(line);
  }

  private writeLine(line: string) {
    if (!this.running) throw new Error('Процесс OMP завершён.');
    this.child.stdin.write(line);
    this.child.stdin.flush();
  }

  async request<T = unknown>(type: string, params: Record<string, unknown> = {}, options: { id?: string; timeout?: number } = {}): Promise<T> {
    await this.ready;
    const id = options.id ?? crypto.randomUUID();
    if (this.pending.has(id)) throw new Error('Повторный id запроса.');
    const waiter = { ...deferred<ResponseFrame>(), type };
    this.pending.set(id, waiter);
    const timer = setTimeout(() => waiter.reject(rpcAdmissionUnknown(type, 'OMP не ответил на ' + type + '.')),
      options.timeout ?? ompRequestTimeout(type));
    try {
      this.send({ ...params, type, id });
      const response = await waiter.promise;
      if (!response.success) throw new Error(response.error || type, { cause: response.code });
      return response.data as T;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  async close() {
    this.stop('Процесс OMP закрывается.');
    await this.exited;
  }
}
