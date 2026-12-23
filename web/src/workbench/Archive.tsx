import { useState } from 'react';
import type { JournalMatches } from '../../../server/sessions';
import { useWorkspace } from '../state';

export function Archive() {
  const { store, connected, rpc } = useWorkspace();
  const current = store.active ? store.tabs[store.active]?.info : undefined;
  const [query, setQuery] = useState('');
  const [projectOnly,setProject] = useState(!!current);
  const [page,setPage] = useState<JournalMatches>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  async function search(start = 0) {
    if (busy || !connected || !query.trim()) return;
    setBusy(true); setError('');
    try {
      const next = await rpc.request<JournalMatches>('gui_archive_search', current?.id, {
        query, start, project: projectOnly ? current?.cwd : undefined,
        expectedSessionId: current?.sessionId,
      }, 45000);
      setPage(old => !start || !old ? next : { ...next, scanned: old.scanned + next.scanned, skipped: old.skipped + next.skipped,
        rows: [...new Map([...old.rows,...next.rows].map(row => [row.id, row])).values()] });
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  }
  return <>
    <h3>Сохранённые сессии</h3>
    <p>Обычный текст вопросов и ответов во всех ветках, включая закрытые чаты. Поиск только в хранилище {current ? 'этой сессии' : 'по умолчанию'}, без запуска OMP.</p>
    <form onSubmit={e=>{ e.preventDefault(); void search(); }}>
      <input type="search" aria-label="Текст в истории" disabled={busy} maxLength={512} value={query} onChange={e => { setQuery(e.target.value); setPage(undefined); setError(''); }} />
      {current && <label><input type="checkbox" disabled={busy} checked={projectOnly} onChange={e=>{ setProject(e.target.checked); setPage(undefined); }}/> Только {current.cwd}</label>}
      <button className="outline" disabled={!connected || busy || !query.trim() || !!current?.codexLogin}>Поиск в истории</button>
    </form>
    {busy && <small role="status">Читаю журналы…</small>}
    {error && <small role="alert">{error}</small>}
    {page && <><small>Проверено {page.scanned} / {page.total} · пропущено {page.skipped} · найдено сессий {page.rows.length}</small>
      {page.rows.map(row => <article className="wb-card" key={row.id}><strong>{row.title}</strong><small>{row.cwd} · сообщений: {row.count}</small>
        {row.snippets.map((s,i) => <div key={i}>{s}</div>)}
      </article>)}
      {page.next !== undefined && <button className="outline" disabled={busy || !connected} onClick={()=>void search(page.next)}>Искать дальше</button>}
    </>}
  </>;
}
