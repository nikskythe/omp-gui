import { RPC_OUTCOME_UNKNOWN } from './rpc-policy';
import type { Frame, PromptLoopState } from './types';

interface LoopRun {
  message: string;
  count: number;
  until: number;
  gate?: { mode: 'while' | 'until'; command: string };
}

export class PromptLoop {
  private config?: LoopRun;
  private state?: PromptLoopState;
  private prompt?: { id: string; started: boolean; yielded: boolean };
  private awaitingSettle = false;
  private checking = false;
  private timer?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;

  constructor(private readonly request: (type: string, params: Record<string, unknown>, id?: string) => Promise<unknown>,
    private readonly publish: (state?: PromptLoopState) => void) {}

  start(frame: Frame, gateSupported: boolean) {
    if (this.config) throw new Error('Цикл уже запущен.');
    const message = typeof frame.message === 'string' ? frame.message.trim() : '';
    if (!message || message.startsWith('/') || message.length > 32_000) throw new Error('Введите текст запроса, не команду (до 32 000 знаков).');
    const count = typeof frame.count === 'number' ? frame.count : 0;
    const minutes = typeof frame.minutes === 'number' ? frame.minutes : 0;
    if (!Number.isInteger(count) || count < 0 || count > 100 || !Number.isInteger(minutes) || minutes < 0 || minutes > 1440 ||
      (!count && !minutes)) throw new Error('Нужен предел: 1–100 повторов или 1–1440 минут.');
    const gate: LoopRun['gate'] = typeof frame.command === 'string' && frame.command.trim() && (frame.mode === 'while' || frame.mode === 'until')
      ? { mode: frame.mode, command: frame.command } : undefined;
    if (gate && (!gateSupported || frame.confirmed !== true)) throw new Error('Подтвердите проверку команды. Нужен OMP с Bash вне контекста.');
    const dueAt = minutes ? Date.now() + minutes * 60_000 : undefined;
    this.config = { message, count, until: dueAt ?? Infinity, gate };
    this.state = { status: 'running', iteration: 0, count, dueAt };
    this.publish(this.state);
    if (dueAt !== undefined) this.deadline = setTimeout(() => this.stop('completed'), Math.max(0, dueAt - Date.now()));
    this.advance();
  }

  pause() {
    if (this.state?.status !== 'running') return;
    if (this.checking) throw new Error('Дождитесь проверки Bash или остановите цикл.');
    clearTimeout(this.timer);
    this.state = { ...this.state, status: 'paused' };
    this.publish(this.state);
  }

  resume() {
    if (this.state?.status !== 'paused') return;
    this.state = { ...this.state, status: 'running' };
    this.publish(this.state);
    if (!this.prompt && !this.awaitingSettle) this.advance();
  }

  private advance() {
    const config = this.config;
    const state = this.state;
    if (!config || state?.status !== 'running') return;
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      if (this.state !== state) return;
      if ((config.count && state.iteration >= config.count) || Date.now() >= config.until) { this.stop('completed'); return; }
      if (state.iteration && config.gate) {
        try {
          const check = this.request('bash', { command: config.gate.command, excludeFromContext: true });
          this.checking = true;
          const output = await check;
          if (this.config !== config) return;
          this.checking = false;
          if (!output || typeof output !== 'object' || !('exitCode' in output) || typeof output.exitCode !== 'number' ||
            ('cancelled' in output && output.cancelled)) throw new Error('Проверка цикла не вернула код завершения.');
          if ((output.exitCode === 0) === (config.gate.mode === 'until')) { this.stop('completed'); return; }
        } catch (error) {
          if (this.config === config) this.stop('failed', error instanceof Error ? error.message : String(error));
          return;
        }
      }
      if (Date.now() >= config.until) { this.stop('completed'); return; }
      const prompt = this.prompt = { id: crypto.randomUUID(), started: false, yielded: false };
      this.state = { ...state, iteration: state.iteration + 1 };
      this.publish(this.state);
      try {
        // Never queue a loop prompt behind a run that Relay does not own.
        const output = await this.request('prompt', { message: config.message }, prompt.id);
        if (this.prompt === prompt && output && typeof output === 'object' && 'agentInvoked' in output && output.agentInvoked === false) {
          this.prompt = undefined;
          this.stop('failed', 'OMP не запустил запрос цикла.');
        }
      } catch (error) {
        if (this.prompt !== prompt) return;
        if (!(error instanceof Error && error.cause === RPC_OUTCOME_UNKNOWN)) this.prompt = undefined;
        this.stop('failed', error instanceof Error ? error.message : String(error));
      }
    }, 0);
  }

  observe(frame: Frame) {
    if (!this.config) return;
    const prompt = this.prompt;
    if (prompt && frame.type === 'prompt_result' && frame.id === prompt.id) {
      this.prompt = undefined;
      if (frame.status !== 'completed' || frame.agentInvoked !== true) { this.stop('failed', 'OMP не завершил запрос цикла.'); return; }
      if (frame.sessionSettled === true) this.advance();
      else this.awaitingSettle = true;
    } else if (prompt && frame.type === 'agent_start') {
      prompt.started = true;
    } else if (prompt?.started && (frame.type === 'agent_end' || (frame.type === 'agent_pause' && frame.yielded === true))) {
      // The result for this id can arrive after another turn already started.
      prompt.yielded = true;
    } else if (frame.type === 'session_settled' && this.awaitingSettle) {
      this.awaitingSettle = false;
      this.advance();
    }
  }

  stop(status: 'stopped' | 'completed' | 'failed' = 'stopped', error?: string, alreadyAborting?: 'prompt' | 'bash' | 'all') {
    if (!this.config || !this.state) return;
    const target = this.checking ? 'bash' : this.prompt && !this.prompt.yielded ? 'prompt' : undefined;
    this.checking = false;
    this.awaitingSettle = false;
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    this.config = undefined;
    this.prompt = undefined;
    const state = this.state = { ...this.state, status, error };
    this.publish(state);
    if (target && alreadyAborting !== target && alreadyAborting !== 'all') {
      void this.cancel(target === 'bash' ? 'abort_bash' : 'abort', state);
    }
  }

  private async cancel(type: 'abort' | 'abort_bash', state: PromptLoopState) {
    try { await this.request(type, {}); }
    catch (error) {
      if (this.state !== state) return;
      this.state = { ...state, status: 'failed',
        error: 'Не удалось прервать работу цикла: ' + (error instanceof Error ? error.message : String(error)) };
      this.publish(this.state);
    }
  }
}
