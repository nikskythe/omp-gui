import type { ServerWebSocket } from 'bun';
import { launchArgs } from './launch-options';
import { errorText, resolveLaunch } from './omp-process';
import type { ChatLaunchOptions } from './types';

/** Workspace and launch configuration of the chat a native terminal panel belongs to. */
export interface TerminalTarget {
  cwd: string;
  launch: ChatLaunchOptions;
}

export type TerminalMessage = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number };
export type TerminalSocket = Pick<ServerWebSocket, 'send' | 'close' | 'readyState'>;

const MAX_TERMINALS = 8;
const START_TIMEOUT_MS = 10_000;
const FLUSH_DELAY_MS = 8;
const FLUSH_CHARS = 256 * 1024;
const EXIT_WAIT_MS = 1000;
const SHUTDOWN_WAIT_MS = 3000;
const sessions = new Set<TerminalSession>();

const dimension = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 2 && value <= max;

export function parseTerminalMessage(raw: string | Buffer): TerminalMessage | undefined {
  let frame: unknown;
  try { frame = JSON.parse(String(raw)); }
  catch { return; }
  if (!frame || typeof frame !== 'object') return;
  const { type, data, cols, rows } = frame as Record<string, unknown>;
  if (type === 'input' && typeof data === 'string') return { type, data };
  if (type === 'resize' && dimension(cols, 1000) && dimension(rows, 500)) return { type, cols, rows };
}

/** Interactive TUI in a fresh session: never RPC, never the chat's session, approvals always asked. */
export function terminalArgs(target: TerminalTarget): string[] {
  return ['--cwd', target.cwd, ...launchArgs(target.launch), '--approval-mode', 'always-ask', '--session-id', crypto.randomUUID()];
}

/** One native OMP TUI process per `/terminal` socket; started by the first resize, killed on disconnect. */
export class TerminalSession {
  private ws?: TerminalSocket;
  private proc?: Bun.Subprocess;
  private readonly decoder = new TextDecoder();
  private pending = '';
  private flushTimer?: ReturnType<typeof setTimeout>;
  private startTimer?: ReturnType<typeof setTimeout>;
  private exitTimer?: ReturnType<typeof setTimeout>;
  private exitCode?: number;
  private ptyEnded = false;
  private done = false;

  constructor(private readonly target: TerminalTarget) {}

  open(ws: TerminalSocket) {
    this.ws = ws;
    if (sessions.size >= MAX_TERMINALS) return this.fail('Открыто слишком много терминалов OMP.');
    sessions.add(this);
    this.startTimer = setTimeout(() => this.fail('Терминал не получил размер окна.'), START_TIMEOUT_MS);
  }

  message(raw: string | Buffer) {
    if (this.done || this.ptyEnded || this.exitCode !== undefined) return;
    const message = parseTerminalMessage(raw);
    if (!message) {
      this.dispose();
      this.ws?.close(1007, 'Invalid frame');
    } else if (message.type === 'input') this.proc?.terminal?.write(message.data);
    else if (this.proc) this.proc.terminal?.resize(message.cols, message.rows);
    else this.start(message.cols, message.rows);
  }

  /** Socket closed by the client or the server. */
  close() {
    this.dispose();
  }

  shutdown(): Promise<unknown> {
    const proc = this.proc;
    this.fail('Relay завершает работу.');
    return proc ? Promise.race([proc.exited.catch(() => {}), Bun.sleep(SHUTDOWN_WAIT_MS)]) : Promise.resolve();
  }

  private start(cols: number, rows: number) {
    clearTimeout(this.startTimer);
    let proc: Bun.Subprocess;
    try {
      const target = this.target;
      const { WT_SESSION, TERM_PROGRAM, TERM_PROGRAM_VERSION, VSCODE_PID, KITTY_WINDOW_ID, WEZTERM_PANE, ...env } = process.env;
      proc = this.proc = Bun.spawn([...resolveLaunch(), ...terminalArgs(target)], {
        cwd: target.cwd,
        env: { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
        terminal: {
          cols, rows, name: 'xterm-256color',
          data: (_terminal, data) => this.output(data),
          exit: (_terminal, status) => {
            if (this.done) return;
            if (status !== 0) return this.fail('Ошибка чтения терминала OMP.');
            this.ptyEnded = true;
            this.completeExit();
          },
        },
      });
    } catch (error) {
      return this.fail('Не удалось запустить OMP: ' + errorText(error));
    }
    void proc.exited.then(code => {
      if (this.done) return;
      this.exitCode = code;
      this.completeExit();
    }, error => this.fail('Не удалось дождаться завершения терминала OMP: ' + errorText(error)));
  }

  private completeExit() {
    if (this.ptyEnded && this.exitCode !== undefined) return this.finish(this.exitCode);
    this.exitTimer ??= setTimeout(() => {
      if (this.exitCode === undefined) this.fail('Терминал OMP закрылся, но процесс не завершился.');
      else this.finish(this.exitCode);
    }, EXIT_WAIT_MS);
  }

  private output(data: Uint8Array) {
    if (this.done) return;
    this.pending += this.decoder.decode(data, { stream: true });
    if (this.pending.length >= FLUSH_CHARS) this.flush();
    else this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_DELAY_MS);
  }

  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.pending) return;
    this.send({ type: 'output', data: this.pending });
    this.pending = '';
  }

  private send(frame: { type: 'output'; data: string } | { type: 'exit'; code: number } | { type: 'error'; message: string }) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  private finish(code: number) {
    if (this.done) return;
    this.pending += this.decoder.decode();
    this.flush();
    this.send({ type: 'exit', code });
    this.dispose();
    this.ws?.close(1000, 'Exited');
  }

  private fail(message: string) {
    if (this.done) return;
    this.pending += this.decoder.decode();
    this.flush();
    this.send({ type: 'error', message });
    this.dispose();
    this.ws?.close(1011, 'Terminal error');
  }

  private dispose() {
    if (this.done) return;
    this.done = true;
    sessions.delete(this);
    clearTimeout(this.startTimer);
    clearTimeout(this.flushTimer);
    clearTimeout(this.exitTimer);
    this.pending = '';
    const proc = this.proc;
    if (!proc) return;
    // Kill before closing: ClosePseudoConsole can block on a live child on older Windows builds.
    if (proc.exitCode === null) proc.kill();
    proc.terminal?.close();
  }
}

export function closeTerminals() {
  return Promise.all(Array.from(sessions, session => session.shutdown()));
}
