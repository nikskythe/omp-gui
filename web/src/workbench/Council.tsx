import { useEffect, useRef, useState } from 'react';
import type { ChatSnapshot } from '../../../server/types';
import { useWorkspace } from '../state';
import { lastText, scope } from './model';
import { useSaved } from './storage';

const origin = 'http://127.0.0.1:4317';
const modes = { council:'Обсудить в совете', quick:'Второе мнение', research:'Проверить решение', audit:'Аудит проекта', changes:'Проверить изменения', recheck:'Перепроверить находки' };
type Mode = keyof typeof modes;
function url() { return `${origin}/?theme=${document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'}#agents`; }

/** A dedicated port stays alive across panel switches. No task, directory, profile or answer goes in the URL. */
export function useCouncil() {
  const { toast } = useWorkspace();
  const [results, setResults] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<Record<string, string>>({});
  const sessions = useRef(new Map<string, () => void>());
  useEffect(() => () => { for (const close of sessions.current.values()) close(); }, []);
  function send(name: string, task: string, mode: Mode, directory: string) {
    if (!task.trim() || task.length > 8000 || !/^http:\/\/(127\.0\.0\.1|localhost):(3777|5173)$/.test(location.origin)) {
      toast('Для обмена откройте локальный GUI на порту 3777 или 5173. Можно скопировать текст вручную.'); return;
    }
    const child = window.open(url() + '-bridge', '_blank');
    if (!child) { toast('Разрешите открытие вкладок или скопируйте задачу.'); return; }
    sessions.current.get(name)?.();
    const channel = new MessageChannel();
    function status(text: string) { setProgress(prev => ({ ...prev, [name]: text })); }
    function close() {
      window.clearTimeout(timer); window.clearInterval(watch);
      window.removeEventListener('message', ready);
      channel.port1.close(); sessions.current.delete(name);
    }
    function ready(event: MessageEvent) {
      if (event.origin !== origin || event.source !== child || event.data !== 'relay-council-ready-v1') return;
      window.removeEventListener('message', ready);
      child!.postMessage({ type:'relay-draft-v1', task, mode, directory }, origin, [channel.port2]);
    }
    const timer = window.setTimeout(() => { close(); status('Нет связи. Проверьте запуск новой версии Council на порту 4317.'); }, 20000);
    const watch = window.setInterval(() => { if (child.closed) { close(); status('Вкладка совета закрыта.'); } }, 2500);
    sessions.current.set(name, close);
    channel.port1.onmessage = ({ data }) => {
      if (data === 'accepted') { window.clearTimeout(timer); status('Черновик передан. После завершения нажмите «Вернуть в OMP GUI» в совете.'); return; }
      if (data?.type !== 'relay-verdict-v1' || typeof data.text !== 'string' || !data.text.trim() || data.text.length > 64000) return;
      setResults(prev => ({ ...prev, [name]: data.text }));
      status('Получен вердикт. Проверьте его перед использованием.');
      toast('Совет вернул решение в исходный чат.');
      channel.port1.postMessage('received');
      window.clearInterval(watch);
    };
    window.addEventListener('message', ready);
    status('Подключение к локальному совету…');
  }
  return { send, results, progress, clear(name: string) {
    sessions.current.get(name)?.(); setResults(prev => ({ ...prev, [name]: '' })); setProgress(prev => ({ ...prev, [name]: '' }));
  } };
}
export function CouncilPanel({ chat, bridge, insert, draft }: { chat?: ChatSnapshot; bridge: ReturnType<typeof useCouncil>;
  insert(text: string): void; draft(): string }) {
  const { capture, toast } = useWorkspace();
  const name = scope(chat?.info);
  const [input, save, volatile] = useSaved('council.'+name, { task:'', mode:'council' as Mode }, 'sessionStorage');
  const [project, setProject] = useState(false);
  const result = bridge.results[name];
  const { task, mode } = input;
  function add(text: string) {
    if (!text.trim()) { toast('Нет текста для добавления'); return; }
    save({ ...input, task: [task, text].filter(Boolean).join('\n\n') });
  }
  return <>
    <h3>Relay Council</h3>
    <p>Передаются только текст ниже и выбранный путь. Запускайте обсуждение отдельно, после проверки файлов, моделей и бюджета.</p>
    <select aria-label="Режим совета" value={mode} onChange={e => save({ task, mode:e.target.value as Mode })}>
      {Object.entries(modes).map(([m,title]) => <option key={m} value={m}>{title}</option>)}
    </select>
    <div className="wb-row">
      <button className="outline" onClick={() => add(draft())}>+ Черновик</button>
      {chat && <><button className="outline" onClick={() => add(lastText(chat, 'user'))}>+ Вопрос</button>
        <button className="outline" onClick={() => add(lastText(chat, 'assistant'))}>+ Ответ</button></>}
    </div>
    <textarea rows={7} aria-label="Задача совета" placeholder="Задача, критерии и ограничения…" value={task} onChange={e => save({ mode, task:e.target.value })} />
    <small className={task.length > 8000 ? 'warn' : ''}>{task.length} / 8 000 · {volatile ? 'не сохранено' : 'временный черновик'}</small>
    {chat && <label><input type="checkbox" checked={project} onChange={e => setProject(e.target.checked)} /> Приложить путь: {chat.info.cwd}</label>}
    {['audit','changes','recheck'].includes(mode) && <small>Нужна папка. Для сравнения и перепроверки укажите исходную задачу в совете.</small>}
    <button className="primary" disabled={task.length > 8000} onClick={() => {
      const currentTask = task.trim() || draft().trim();
      if (!currentTask) { toast('Добавьте текст в черновик или задачу совета.'); return; }
      bridge.send(name, currentTask, mode, chat && project ? chat.info.cwd : '');
    }}>Передать черновик в совет ↗</button>
    <div className="wb-row"><a href={url()} target="_blank" rel="noopener noreferrer">Открыть без данных ↗</a>
      <button className="outline" disabled={!task} onClick={() => void navigator.clipboard.writeText(task).then(() => toast('Задача скопирована'), capture)}>Копировать</button></div>
    <p role="status">{bridge.progress[name]}</p>
    {result && <article className="wb-card"><strong>Решение совета</strong><pre>{result}</pre>
      <button className="outline" onClick={() => insert('Перепроверь выводы ниже по исходникам, без изменения файлов.\n\n' + result)}>Проверить · в черновик</button>
      <button className="outline" onClick={() => insert('Реализуй согласованные пункты после сверки с кодом. Сохрани пользовательские правки, не затрагивай авторизацию. Затем проверь результат.\n\n' + result)}>Реализовать · в черновик</button>
    </article>}
    <button className="outline" onClick={() => { bridge.clear(name); save({ task:'', mode:'council' }); setProject(false); }}>Очистить и отключить обмен</button>
  </>;
}
