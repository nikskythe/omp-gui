import { useEffect, useRef, useState } from 'react';
import { ClipboardPaste, RotateCcw, SquareTerminal, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { MAX_RPC_REQUEST_BYTES } from '../../../server/types';
import '@xterm/xterm/css/xterm.css';
import './NativeTerminal.css';

type ServerMessage = { type: 'output'; data: string } | { type: 'exit'; code: number } | { type: 'error'; message: string };
type ClientMessage = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number };
type Phase = 'connecting' | 'running' | 'exited' | 'closed' | 'failed';

const phaseLabels: Record<Phase, string> = {
  connecting: 'Подключение…',
  running: 'Сессия запущена',
  exited: 'Процесс завершён',
  closed: 'Соединение закрыто',
  failed: 'Ошибка',
};

function terminalUrl(chatId?: string) {
  const url = new URL('/terminal', location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  if (chatId) url.searchParams.set('chatId', chatId);
  return url.href;
}

function themeFromCss() {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string) => style.getPropertyValue(name).trim() || undefined;
  return {
    fontFamily: read('--console'),
    theme: {
      background: read('--well'),
      foreground: read('--ink'),
      cursor: read('--accent'),
      cursorAccent: read('--well'),
      selectionBackground: read('--selection'),
    },
  };
}

const keyEvents = ['keydown', 'keyup', 'keypress'] as const;
const stopPropagation = (event: Event) => event.stopPropagation();

// Глобальные сочетания (window / .app-shell) не должны срабатывать от клавиш внутри диалога.
// Слушатель стоит на самом диалоге, поэтому xterm на своём textarea видит событие первым — в том числе Esc.
function isolateKeys(node: HTMLElement | null) {
  if (!node) return;
  for (const type of keyEvents) node.addEventListener(type, stopPropagation);
  return () => { for (const type of keyEvents) node.removeEventListener(type, stopPropagation); };
}

/** Встроенный терминал с отдельной сессией OMP TUI. Ничего не отправляет автоматически. */
export function NativeTerminal({ chatId, draft, close }: { chatId?: string; draft?: string; close(): void }) {
  const screen = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const terminal = useRef<Terminal | undefined>(undefined);
  const [generation, setGeneration] = useState(0);
  const [phase, setPhase] = useState<Phase>('connecting');
  const [exitCode, setExitCode] = useState<number | undefined>(undefined);
  const [error, setError] = useState('');

  useEffect(() => {
    const original = document.activeElement as HTMLElement | null;
    return () => { if (original?.isConnected) original.focus(); };
  }, []);

  useEffect(() => {
    const host = screen.current;
    if (!host) return;
    setPhase('connecting');
    setExitCode(undefined);
    setError('');

    const { fontFamily, theme } = themeFromCss();
    const term = new Terminal({ fontFamily, fontSize: 13, theme, cursorBlink: true, scrollback: 5000, allowProposedApi: false });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    terminal.current = term;
    // F6 уводит фокус из терминала к кнопкам диалога; все остальные клавиши (включая Esc и Tab) получает TUI.
    term.attachCustomKeyEventHandler((event) => {
      if (event.key !== 'F6' || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return true;
      if (event.type === 'keydown') { event.preventDefault(); closeButton.current?.focus(); }
      return false;
    });
    try { fit.fit(); } catch { /* контейнер ещё без размеров — ResizeObserver подгонит позже */ }
    term.focus();

    const socket = new WebSocket(terminalUrl(chatId));
    let finished = false;
    let receivedOutput = false;
    const send = (message: ClientMessage) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const payload = JSON.stringify(message);
      if (payload.length > MAX_RPC_REQUEST_BYTES / 3 && new Blob([payload]).size > MAX_RPC_REQUEST_BYTES) {
        setError('Вставка превышает 1 МиБ. Разделите текст на части.');
        return;
      }
      if (message.type === 'input') setError('');
      socket.send(payload);
    };
    let lastSize = '';
    const resize = () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const cols = Math.max(2, Math.min(1000, term.cols));
      const rows = Math.max(2, Math.min(500, term.rows));
      const size = `${cols}x${rows}`;
      if (size === lastSize) return;
      lastSize = size;
      send({ type: 'resize', cols, rows });
    };
    const finish = (next: Phase) => { if (!finished) { finished = true; setPhase(next); } };

    socket.onopen = () => {
      try { fit.fit(); } catch { /* размеры уже известны терминалу */ }
      resize();
    };
    socket.onmessage = (event) => {
      let message: ServerMessage;
      try { message = JSON.parse(String(event.data)) as ServerMessage; }
      catch { setError('Сервер прислал некорректное сообщение.'); return; }
      if (message.type === 'output') {
        if (!receivedOutput && !finished) {
          receivedOutput = true;
          setPhase('running');
        }
        term.write(message.data);
      } else if (message.type === 'exit') {
        setExitCode(message.code);
        finish('exited');
        term.write(`\r\n\x1b[2m[процесс завершён, код ${message.code}]\x1b[0m\r\n`);
      } else if (message.type === 'error') {
        setError(message.message);
        finish('failed');
      }
    };
    socket.onerror = () => { setError((current) => current || 'Не удалось подключиться к терминалу.'); finish('failed'); };
    socket.onclose = (event) => {
      if (!finished && event.reason) setError(event.reason);
      finish('closed');
    };

    const input = term.onData((data) => send({ type: 'input', data }));
    const binary = term.onBinary((data) => send({ type: 'input', data }));
    const resized = term.onResize(resize);

    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { try { fit.fit(); } catch { /* скрытый контейнер */ } });
    });
    observer.observe(host);

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      input.dispose();
      binary.dispose();
      resized.dispose();
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      socket.close();
      terminal.current = undefined;
      term.dispose();
    };
  }, [chatId, generation]);

  const status = phase === 'exited' && exitCode !== undefined ? `${phaseLabels.exited} (код ${exitCode})` : phaseLabels[phase];
  const dot = phase === 'running' ? '' : phase === 'connecting' ? 'connecting' : phase === 'failed' ? 'failed' : 'stopped';

  return <div className="overlay native-terminal-overlay">
    <section className="dialog native-terminal-dialog" role="dialog" aria-modal="true" aria-labelledby="native-terminal-title" aria-describedby="native-terminal-note" ref={isolateKeys}>
      <div className="dialog-head">
        <div>
          <h2 id="native-terminal-title"><SquareTerminal size={18} />Терминал OMP</h2>
          <p id="native-terminal-note">Отдельная сессия OMP. Закрытие панели или разрыв связи останавливает процесс, но не закрывает чат Relay.</p>
        </div>
        <div className="native-terminal-actions">
          {draft && <button className="outline" disabled={phase !== 'running'} title="Вставить текст черновика без отправки" onClick={() => { terminal.current?.paste(draft); terminal.current?.focus(); }}><ClipboardPaste size={15} />Вставить черновик</button>}
          {phase !== 'connecting' && phase !== 'running' && <button className="outline" onClick={() => setGeneration((value) => value + 1)}><RotateCcw size={15} />Запустить заново</button>}
          <button ref={closeButton} className="icon" aria-label="Закрыть терминал" onClick={close}><X size={18} /></button>
        </div>
      </div>
      <div className="native-terminal-status" role="status" aria-live="polite">
        <span className={`status-dot ${dot}`} aria-hidden="true" />
        <span>{status}</span>
        <span className="native-terminal-hint"><kbd>F6</kbd> — к кнопкам диалога</span>
      </div>
      {error && <p className="native-terminal-error" role="alert">{error}</p>}
      <div className="native-terminal-screen" ref={screen} onMouseDown={() => terminal.current?.focus()} />
    </section>
  </div>;
}
