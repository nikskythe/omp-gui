const panels = {
  sessions: { id: 'workspace-sessions', name: 'Ширина панели сессий', direction: 1 },
  agents: { id: 'workspace-agents', name: 'Ширина панели агентов', direction: -1 },
} as const;

type Side = keyof typeof panels;
type Range = { width: number; min: number; max: number; handle: HTMLElement };

const sides: Side[] = ['sessions', 'agents'];
const widthProperty = (side: Side) => `--${side}-width`;
const storageKey = (side: Side) => `relay.panel-width.${side}`;

export function panelDividerProps(side: Side) {
  return {
    className: `panel-divider panel-divider-${side}`,
    'data-panel-divider': side,
    role: 'separator',
    tabIndex: 0,
    'aria-controls': panels[side].id,
    'aria-orientation': 'vertical',
    'aria-label': panels[side].name,
    title: 'Перетащите разделитель или используйте стрелки. Двойной щелчок сбрасывает ширину.',
  } as const;
}

function saveWidth(side: Side, width?: number) {
  try {
    if (width === undefined) localStorage.removeItem(storageKey(side));
    else localStorage.setItem(storageKey(side), String(width));
  } catch {
    // Panel resizing still works when browser storage is disabled.
  }
}

function sideOf(target: EventTarget | null): Side | undefined {
  const side = target instanceof HTMLElement ? target.dataset.panelDivider : undefined;
  return side === 'sessions' || side === 'agents' ? side : undefined;
}

export function attachPanelResizers(element: HTMLDivElement | null) {
  const workspace = element?.querySelector<HTMLElement>('.workspace');
  if (!element || !workspace) return;
  const shell = element;
  const chat = workspace;

  type Drag = Range & {
    side: Side;
    pointer: number;
    start: number;
    current: number;
    previous: string;
  };
  let drag: Drag | undefined;
  for (const side of sides) {
    try {
      const width = Number(localStorage.getItem(storageKey(side)));
      if (Number.isFinite(width) && width > 0) setWidth(side, width);
    } catch {
      // Use the responsive default.
    }
  }

  function setWidth(side: Side, width: number) {
    shell.style.setProperty(widthProperty(side), `${width}px`);
  }

  function range(side: Side): Range | undefined {
    const pane = shell.querySelector<HTMLElement>('#' + panels[side].id);
    const handle = shell.querySelector<HTMLElement>(`[data-panel-divider="${side}"]`);
    if (!pane || !handle?.getClientRects().length) return;
    const css = getComputedStyle(shell);
    const min = parseFloat(css.getPropertyValue(`--${side}-min`));
    const limit = parseFloat(css.getPropertyValue(`--${side}-max`));
    const chatMin = parseFloat(css.getPropertyValue('--chat-min'));
    const width = Math.round(pane.getBoundingClientRect().width);
    const extra = Math.max(0, Math.floor(chat.getBoundingClientRect().width - chatMin));
    return { handle, width, min, max: Math.max(width, Math.min(limit, width + extra)) };
  }

  function refresh() {
    if (drag && !drag.handle.getClientRects().length) finish(true);
    for (const side of sides) {
      const sizes = range(side);
      if (!sizes) continue;
      sizes.handle.setAttribute('aria-valuemin', String(sizes.min));
      sizes.handle.setAttribute('aria-valuemax', String(sizes.max));
      sizes.handle.setAttribute('aria-valuenow', String(sizes.width));
      sizes.handle.setAttribute('aria-valuetext', `${sizes.width} пикселей`);
    }
  }

  function finish(cancel: boolean) {
    if (!drag) return;
    const { side, width, current, previous, handle, pointer } = drag;
    drag = undefined;
    delete shell.dataset.panelResizing;
    if (cancel || current === width) {
      if (previous) shell.style.setProperty(widthProperty(side), previous);
      else shell.style.removeProperty(widthProperty(side));
    } else saveWidth(side, current);
    if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
  }

  const controller = new AbortController();
  const options = { signal: controller.signal };
  shell.addEventListener('pointerdown', event => {
    const side = sideOf(event.target);
    if (!side || drag || event.button !== 0 || !event.isPrimary) return;
    const sizes = range(side);
    if (!sizes) return;
    event.preventDefault();
    sizes.handle.focus({ preventScroll: true });
    sizes.handle.setPointerCapture(event.pointerId);
    drag = { ...sizes, side, pointer: event.pointerId, start: event.clientX, current: sizes.width,
      previous: shell.style.getPropertyValue(widthProperty(side)) };
    shell.dataset.panelResizing = side;
  }, options);
  shell.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointer) return;
    const width = Math.min(drag.max, Math.max(drag.min, Math.round(drag.width +
      (event.clientX - drag.start) * panels[drag.side].direction)));
    if (width === drag.current) return;
    drag.current = width;
    setWidth(drag.side, width);
  }, options);
  window.addEventListener('pointerup', event => { if (event.pointerId === drag?.pointer) finish(false); }, options);
  window.addEventListener('pointercancel', event => { if (event.pointerId === drag?.pointer) finish(true); }, options);
  window.addEventListener('lostpointercapture', event => { if (event.pointerId === drag?.pointer) finish(true); }, options);
  window.addEventListener('blur', () => finish(true), options);
  shell.addEventListener('keydown', event => {
    if (event.key === 'Escape' && drag) { finish(true); return; }
    const side = sideOf(event.target);
    if (!side || event.altKey || event.ctrlKey || event.metaKey) return;
    const sizes = range(side);
    if (!sizes) return;
    const step = (event.shiftKey ? 40 : 16) * panels[side].direction;
    let width: number;
    switch (event.key) {
      case 'ArrowLeft': width = sizes.width - step; break;
      case 'ArrowRight': width = sizes.width + step; break;
      case 'Home': width = sizes.min; break;
      case 'End': width = sizes.max; break;
      default: return;
    }
    event.preventDefault();
    width = Math.min(sizes.max, Math.max(sizes.min, width));
    if (width !== sizes.width) {
      setWidth(side, width);
      saveWidth(side, width);
    }
  }, options);
  shell.addEventListener('dblclick', event => {
    const side = sideOf(event.target);
    if (!side) return;
    shell.style.removeProperty(widthProperty(side));
    saveWidth(side);
  }, options);

  const observer = new ResizeObserver(refresh);
  observer.observe(chat);
  observer.observe(shell);
  return () => { observer.disconnect(); controller.abort(); finish(true); };
}
