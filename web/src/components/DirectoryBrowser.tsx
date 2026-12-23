import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { CornerLeftUp, Folder, FolderPlus } from 'lucide-react';
import type { RpcClient } from '../api';

interface DirectoryListing {
  path: string;
  parent?: string;
  dirs: string[];
  missing?: string;
}

const childPath = (base: string, name: string) => base.replace(/[\\/]+$/, '') + '/' + name;

/** Выбор рабочей папки для диалога нового чата: обход файловой системы и создание новых папок на сервере Relay. */
export function DirectoryBrowser({ rpc, initial, onPick }: { rpc: Pick<RpcClient, 'request'>; initial: string; onPick(path: string): void }) {
  const [startPath] = useState(initial);
  const [listing, setListing] = useState<DirectoryListing>();
  const [phase, setPhase] = useState<'loading' | 'creating' | 'idle'>('loading');
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const request = useRef(0);
  const loading = phase === 'loading';
  const creating = phase === 'creating';

  async function open(path?: string) {
    const current = ++request.current;
    setPhase('loading');
    setError('');
    try {
      const result = await rpc.request<DirectoryListing>('gui_list_dir', undefined, path === undefined ? {} : { path });
      if (current === request.current) setListing(result);
    } catch (cause) {
      if (current === request.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (current === request.current) setPhase('idle');
    }
  }

  useEffect(() => {
    void open(startPath.trim() || undefined);
    return () => { ++request.current; };
  }, [rpc, startPath]);

  async function create(path: string, name?: string) {
    if (phase !== 'idle') return;
    const current = ++request.current;
    setPhase('creating');
    setError('');
    try {
      const { path: created } = await rpc.request<{ path: string }>('gui_make_dir', undefined, { path, name });
      if (current === request.current) {
        setName('');
        onPick(created);
      }
    } catch (cause) {
      if (current === request.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (current === request.current) setPhase('idle');
    }
  }

  function submitName(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter' || !listing || !name.trim()) return;
    event.preventDefault();
    void create(listing.path, name);
  }

  return <div className="dir-browser" aria-label="Выбор папки">
    <div className="dir-toolbar">
      <button type="button" className="icon outline" aria-label="На уровень выше" title={listing?.parent} disabled={!listing?.parent || creating}
        onClick={() => void open(listing?.parent)}><CornerLeftUp size={15} /></button>
      <code className="dir-path">{listing?.path ?? '…'}</code>
    </div>
    {listing?.missing && <p className="muted">Папка ещё не существует: <code>{listing.missing}</code>{' '}
      <button type="button" className="outline" disabled={phase !== 'idle'} onClick={() => void create(listing.missing!)}>Создать</button></p>}
    <div className="dir-list" aria-label="Папки" aria-busy={loading}>
      {loading && !listing && <p className="muted">Загрузка…</p>}
      {listing?.dirs.map(dir => <button key={dir} type="button" className="dir-row" disabled={creating} onClick={() => void open(childPath(listing.path, dir))}>
        <Folder size={14} /> <span>{dir}</span>
      </button>)}
      {listing && !listing.dirs.length && !loading && <p className="muted">Папок нет</p>}
    </div>
    <div className="dir-new">
      <input value={name} aria-label="Имя новой папки" placeholder="Новая папка" disabled={creating}
        onChange={(event) => setName(event.target.value)} onKeyDown={submitName} />
      <button type="button" className="outline" disabled={phase !== 'idle' || !listing || !name.trim()}
        onClick={() => listing && void create(listing.path, name)}><FolderPlus size={15} /> Создать</button>
    </div>
    {error && <p className="error-text" role="alert">{error}</p>}
    <div className="dialog-actions">
      <button type="button" className="primary" disabled={!listing || phase !== 'idle'} onClick={() => listing && onPick(listing.path)}>Выбрать эту папку</button>
    </div>
  </div>;
}