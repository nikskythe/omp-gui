import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { gitChanges } from '../git-status';
import type { ChatSnapshot, SessionSecretRef } from '../../../server/types';
import { useWorkspace } from '../state';
import { Dialog } from './ApprovalDialog';
import { Markdown } from './Message';

export type WorkspaceTool = 'omp' | 'git' | 'artifacts' | 'links';

export function WorkspaceTools({ chat, tool, close }: { chat: ChatSnapshot; tool: WorkspaceTool; close(): void }) {
  const { rpc, toast } = useWorkspace();
  const [data, setData] = useState<unknown>();
  const [content, setContent] = useState<{ file: string; text: string; staged?: boolean }>();
  const [scope, setScope] = useState('');
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [tab, setTab] = useState<'config' | 'plugins' | 'tools' | 'models' | 'secrets_list' | 'session_secrets'>('config');
  const id = chat.info.id;
  const busy = chat.state?.isStreaming || chat.state?.isCompacting;
  const request = (type: string, params?: Record<string, unknown>) => rpc.request(type, id, params);
  const sessionSecrets = (op: string, params?: Record<string, unknown>) => rpc.request<{ secrets: SessionSecretRef[] }>(
    'gui_session_secrets', id, { ...params, op, sessionId: chat.info.sessionId }, 20_000);
  const get = () => tool === 'git' ? request('gui_git', { action: 'status' }) : tool === 'artifacts' ? request('gui_local_artifact')
    : tab === 'tools' ? rpc.request('get_state', id) : tab === 'session_secrets' ? sessionSecrets('list')
      : request('gui_omp_tool', { action: tab, scope: tab === 'config' && scope || undefined });
  useEffect(() => {
    if (tool === 'links') return;
    let active = true;
    setData(undefined);
    setError('');
    void get().then(result => { if (active) setData(result); }, cause => { if (active) setError(String(cause.message ?? cause)); });
    return () => { active = false; };
  }, [id, tool, tab, scope]);

  async function perform(action: () => Promise<void>) {
    setWorking(true);
    setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setWorking(false); }
  }
  async function git(action: string, file?: string, staged?: boolean) {
    const result = await request('gui_git', { action, file, staged, message: action === 'commit' ? value : undefined });
    if (action === 'diff') setContent({ file: file!, text: String(result), staged });
    else {
      setContent(undefined);
      if (action === 'commit') setValue('');
      setData(await get());
    }
  }
  async function changeHunk(index: number, undo = false) {
    if (!content || (undo && !window.confirm(`Отменить именно этот фрагмент «${content.file}»?\nБудут потеряны ВСЕ правки внутри него, в том числе ваши. Индекс и другие фрагменты не изменятся.`))) return;
    await perform(async () => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content.text));
      const version = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      await request('gui_git', { action: undo ? 'undo_hunk' : 'hunk', file: content.file, index, staged: content.staged, version, confirmed: undo });
      setContent(undefined);
      setData(await get());
      await git('diff', content.file, content.staged);
    });
  }
  const changes = useMemo(() => tool === 'git' && typeof data === 'string' ? gitChanges(data) : [], [tool, data]);
  const hasConflicts = changes.some(change => change.conflict);
  const last = tool === 'links' ? (chat.partialMessage?.item.message.role === 'assistant'
    ? chat.partialMessage.item : chat.transcript.findLast(item => item.message.role === 'assistant'))?.message.content : undefined;
  const text = typeof last === 'string' ? last : last?.map(part => part.text ?? '').join('\n') ?? '';
  const links = [...new Set(text.match(/https?:\/\/[^\s<>\])"'`]+/g) ?? [])];
  const secretNames = data && typeof data === 'object' && 'names' in data && Array.isArray(data.names)
    ? data.names.filter((name): name is string => typeof name === 'string') : [];
  const ephemeral = data && typeof data === 'object' && 'secrets' in data && Array.isArray(data.secrets)
    ? data.secrets as SessionSecretRef[] : [];
  const title = { omp: 'Настройки OMP', git: 'Изменения Git', artifacts: 'Артефакты сессии', links: 'Ссылки из ответа' }[tool];
  return <Dialog title={title} onClose={close}>
    <div className="new-form">
      {error && <p className="inline-error" role="alert">{error}</p>}
      {tool === 'omp' && <>
        <label>Раздел <select value={tab} disabled={working} onChange={event => {
          setValue(''); setKey(''); setTab(event.target.value as typeof tab);
        }}>
          <option value="config">Настройки</option><option value="plugins">Плагины</option><option value="tools">Инструменты</option>
          <option value="models">Модели</option><option value="secrets_list">Сохранённые секреты</option>
          {chat.native?.sessionSecrets && <option value="session_secrets">Секреты сессии</option>}
        </select></label>
        {tab === 'config' && <label>Слой <select value={scope} disabled={working} onChange={event => setScope(event.target.value)}>
          <option value="">Действующие</option><option value="global">Пользовательские</option><option value="project">Проектные</option>
        </select></label>}
        {data !== undefined && tab !== 'session_secrets' && <pre className="workspace-output">{tab === 'tools' ?
          JSON.stringify(data && typeof data === 'object' && 'dumpTools' in data ? data.dumpTools : [], null, 2)
          : typeof data === 'string' ? data : JSON.stringify(data, null, 2)}</pre>}
        {tab === 'config' && <form className="new-form" onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void perform(async () => { await request('gui_omp_tool', { action: 'config_set', key, value }); setValue(''); setData(await get()); });
        }}>
          <label>Ключ пользовательской настройки <input value={key} onChange={event => setKey(event.target.value)} required /></label>
          <label>Значение <input value={value} onChange={event => setValue(event.target.value)} required /></label>
          <button disabled={working}>Сохранить для пользователя</button>
        </form>}
        {(tab === 'config' || tab === 'models') && <button type="button" disabled={working} onClick={() => void perform(async () => {
          await request('gui_omp_tool', { action: 'edit_config', scope: tab === 'models' ? 'models' : scope });
        })}>Открыть файл в редакторе</button>}
        {tab === 'tools' && chat.commands.some(entry => entry.name === 'mcp') && <button type="button" disabled={working || busy}
          onClick={() => void perform(async () => { await request('prompt', { message: '/mcp list' }); close(); })}>Показать серверы MCP в чате</button>}
        {tab === 'plugins' && <button disabled={working || busy} onClick={() => void perform(async () => {
          await request('prompt', { message: '/reload-plugins' }); setData(await get());
        })}>Перезагрузить плагины в чате</button>}
        {tab === 'plugins' && <div>
          <label>Имя плагина <input value={key} onChange={event => setKey(event.target.value)} /></label>
          {(['enable', 'disable'] as const).map(action => <button key={action} disabled={working || busy || !key.trim()} onClick={() => void perform(async () => {
            await request('gui_omp_tool', { action, name: key.trim() }); setData(await get());
          })}>{action === 'enable' ? 'Включить' : 'Отключить'}</button>)}
        </div>}
        {tab === 'secrets_list' && <form className="new-form" onSubmit={(event) => {
          event.preventDefault();
          void perform(async () => {
            try { await request('gui_omp_tool', { action: 'secrets_add', name: key, value }); }
            finally { setValue(''); }
            setData(await get());
          });
        }}>
          <label>Имя секрета <input value={key} onChange={event => setKey(event.target.value)} required /></label>
          <label>Значение <input autoComplete="new-password" type="password" value={value} onChange={event => setValue(event.target.value)} required /></label>
          <button disabled={working}>Сохранить секрет</button>
          {secretNames.map(name => <button key={name} type="button" disabled={working} onClick={() => {
            if (window.confirm(`Удалить секрет ${name}?`)) void perform(async () => {
              await request('gui_omp_tool', { action: 'secrets_rm', name });
              setData(await get());
            });
          }}>Удалить {name}</button>)}
        </form>}
        {tab === 'session_secrets' && <>
          <form className="new-form" onSubmit={(event) => {
            event.preventDefault();
            void perform(async () => {
              try { setData(await sessionSecrets('add', { value })); }
              finally { setValue(''); }
            });
          }}>
            <label>Значение временного секрета <input type="password" autoComplete="new-password" value={value}
              onChange={event => setValue(event.target.value)} required /></label>
            <button disabled={working}>Добавить до закрытия сессии</button>
          </form>
          {ephemeral.map(secret => <div className="workspace-file" key={secret.id}>
            <code>#{secret.n} · @s:{secret.id}</code>
            <button onClick={() => void perform(async () => {
              await navigator.clipboard.writeText('@s:' + secret.id);
              toast('Ссылка на секрет скопирована');
            })}>Копировать ссылку</button>
            <button disabled={working} onClick={() => void perform(async () => {
              setData(await sessionSecrets('remove', { secretId: secret.id }));
            })}>Убрать</button>
          </div>)}
        </>}
      </>}
      {tool === 'git' && <>
        <button disabled={working} onClick={() => void perform(async () => setData(await get()))}>Обновить</button>
        {hasConflicts && <p role="status">Коммит недоступен: разрешите конфликты в рабочей копии и добавьте результат в индекс.</p>}
        {changes.map(({ file, staged, unstaged, untracked, conflict }) => <div key={(untracked ? '?' : ':') + file} className="workspace-file">
          <code>{file}</code>{conflict && <strong>Конфликт</strong>}
          {unstaged && !untracked && <button disabled={working} onClick={() => void perform(() => git('diff', file))}>Diff</button>}
          {staged && <button disabled={working} onClick={() => void perform(() => git('diff', file, true))}>Diff индекса</button>}
          {unstaged && <button disabled={working || busy} onClick={() => {
            if (!conflict || window.confirm(`Вы разрешили конфликт «${file}»? Записать текущее состояние файла в индекс?`)) void perform(() => git(conflict ? 'resolve' : 'stage', file));
          }}>{conflict ? 'Отметить как разрешённый' : 'В индекс'}</button>}
          {staged && <button disabled={working || busy} onClick={() => void perform(() => git('unstage', file))}>Из индекса</button>}
        </div>)}
        {data !== undefined && !changes.length && !error && <p>Нет доступных для выбора изменений.</p>}
        <label>Сообщение коммита <textarea value={value} onChange={event => setValue(event.target.value)} /></label>
        <button disabled={working || busy || hasConflicts || !value.trim() || !changes.some(change => change.staged)} onClick={() => {
          if (window.confirm('Создать коммит из всего текущего индекса Git?')) void perform(() => git('commit'));
        }}>Создать коммит</button>
      </>}
      {tool === 'artifacts' && Array.isArray(data) && (data.length ? data.map(file => <button key={file} disabled={working} onClick={() => void perform(async () => {
        setContent({ file, text: String(await request('gui_local_artifact', { name: file })) });
      })}>{file}</button>) : <p>Нет текстовых артефактов.</p>)}
      {tool === 'links' && (links.length ? links.map(url => <a key={url} href={url} target="_blank" rel="noopener noreferrer">{url}</a>) : <p>В последнем ответе нет HTTP-ссылок.</p>)}
      {content && <section><h3>{content.file}</h3>{/\.md$/i.test(content.file) && tool === 'artifacts' ? <Markdown text={content.text} />
        : tool === 'git' && !changes.some(change => change.file === content.file && change.conflict) && /^@@ -\d/m.test(content.text) && !/^(?:new file mode|deleted file mode|old mode|new mode)/m.test(content.text)
          ? content.text.split(/(?=^@@ -\d)/m).map((chunk, index) => <div key={index}>
            <pre className="workspace-output diff-preview">{chunk.split('\n').map((line, n) => <span key={n} className={line.startsWith('+') ? 'ins' : line.startsWith('-') ? 'del' : ''}>{line}{'\n'}</span>)}</pre>
            {index > 0 && <>
              <button disabled={working || busy} onClick={() => void changeHunk(index - 1)}>{content.staged ? 'Убрать фрагмент из индекса' : 'Добавить фрагмент в индекс'}</button>
              {!content.staged && <button className="undo-hunk" disabled={working || busy} onClick={() => void changeHunk(index - 1, true)}>Отменить фрагмент…</button>}
            </>}
          </div>) : <pre className="workspace-output">{content.text || 'Нет вывода'}</pre>}</section>}
    </div>
  </Dialog>;
}
