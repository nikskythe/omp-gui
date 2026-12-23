import type { AgentMessage, Frame } from './types';

const WINDOW_MS = 40;
const now = () => performance.now();

function defer(callback: () => void, delay: number): () => void {
  const timer = setTimeout(callback, delay);
  timer.unref();
  return () => clearTimeout(timer);
}

function updateId(frame: Frame): string | undefined {
  if (frame.type === 'tool_execution_update') {
    // Frames without a replacement result can carry other state and act as barriers.
    if (frame.result == null && frame.partialResult == null) return;
    if (typeof frame.toolCallId === 'string') return frame.toolCallId || undefined;
    return;
  }
  if (frame.type !== 'message_update') return;
  const { messageId } = frame;
  const message = frame.message as AgentMessage | undefined;
  if (!message?.role || message.role === 'toolResult') return;
  if (typeof messageId === 'string') return messageId || undefined;
  if (typeof messageId === 'number' && Number.isFinite(messageId)) return String(messageId);
}

function latestUpdate(previous: Frame | undefined, frame: Frame): Frame {
  if (frame.type !== 'tool_execution_update' || !previous) return frame;
  const args = frame.args ?? previous.args;
  const toolName = frame.toolName ?? previous.toolName;
  return args === frame.args && toolName === frame.toolName ? frame : { ...frame, args, toolName };
}

interface UpdateWindow {
  id: string;
  type: string;
  until: number;
  pending?: Frame;
  cancel?: () => void;
}

export class MessageUpdates {
  private window?: UpdateWindow;
  private publishing = false;
  private queued?: Frame[];
  private next = 0;

  constructor(private readonly publish: (frame: Frame) => void,
    private readonly clock = now, private readonly schedule = defer) {}

  push(frame: Frame) {
    const id = updateId(frame);
    const window = this.window;
    if (window && window.id === id && window.type === frame.type) {
      const time = this.clock();
      // Results/messages are snapshots, not deltas. Preserve optional tool metadata
      // from an update we skip because the transcript reducer carries it forward.
      const latest = latestUpdate(window.pending, frame);
      if (time < window.until) {
        window.pending = latest;
        window.cancel ??= this.schedule(() => this.expire(window), window.until - time);
        return;
      }
      this.takePending();
      this.window = { id: window.id, type: frame.type, until: time + WINDOW_MS };
      this.emit(latest);
      return;
    }

    const pending = this.takePending();
    if (id !== undefined) this.window = { id, type: frame.type, until: this.clock() + WINDOW_MS };
    if (pending) this.emit(pending, frame);
    else this.emit(frame);
  }

  /** Deliver the latest update before reading or replacing the snapshot. */
  flush() {
    do {
      const pending = this.takePending();
      if (pending) this.emit(pending);
      if (this.publishing) this.drain();
    } while (this.window); // Publishing may have admitted another update before the snapshot.
  }

  cancel() {
    this.takePending();
    this.queued = undefined;
    this.next = 0;
  }

  private takePending() {
    const window = this.window;
    this.window = undefined;
    window?.cancel?.();
    return window?.pending;
  }

  private expire(window: UpdateWindow) {
    if (this.window !== window || !window.pending) return;
    this.window = { id: window.id, type: window.type, until: this.clock() + WINDOW_MS };
    this.emit(window.pending);
  }

  private emit(frame: Frame, after?: Frame) {
    if (this.publishing) {
      const queue = this.queued ??= [];
      queue.push(frame);
      if (after) queue.push(after);
      return;
    }
    // Queue the barrier before publishing the pending frame: a callback may push again.
    if (after) this.queued = [after];
    this.publishing = true;
    try {
      this.publish(frame);
      this.drain();
    } finally {
      this.publishing = false;
      this.queued = undefined;
      this.next = 0;
    }
  }

  private drain() {
    while (this.queued) {
      const frame = this.queued[this.next++]!;
      if (this.next === this.queued.length) {
        this.queued = undefined;
        this.next = 0;
      }
      this.publish(frame);
    }
  }
}
