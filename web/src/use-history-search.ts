import { useEffect, useMemo, useState } from 'react';
import type { ChatSnapshot, HistoryPage } from '../../server/types';
import type { SearchBatch } from '../../server/workbench';
import { createMessageSearch } from './message-tools';
import { useWorkspace } from './state';

export function useHistorySearch(chat: ChatSnapshot | undefined, query: string, selected: number) {
  const { rpc, connected } = useWorkspace();
  const id = chat?.info.id, historyId = chat?.historyId;
  const remote = !!(id && historyId && chat.historyOffset && query);
  const needle = query.trim().toLocaleLowerCase();
  const cache = useMemo(() => query && !remote ? createMessageSearch() : undefined, [!!query, remote, id, historyId]);
  const local = useMemo(() => {
    const matches: number[] = [];
    if (cache && needle && chat) chat.transcript.forEach(({ message }, index) => {
      if (cache(chat.partialMessage?.index === index ? chat.partialMessage.item.message : message, chat.tools, needle)) matches.push(index);
    });
    return matches;
  }, [needle, cache, chat?.transcript, chat?.partialMessage, chat?.tools]);
  const [results, setResults] = useState<{ key: string; positions: number[]; keys: string[] }>();
  const [page, setPage] = useState<HistoryPage>();
  const [error, setError] = useState('');
  const [more, setMore] = useState(false);
  const version = JSON.stringify([id, historyId, needle, chat?.transcript.length, !!chat?.state?.isStreaming]);
  useEffect(() => {
    setError(''); setMore(false); setResults(undefined); setPage(undefined);
    if (!remote || !needle || !connected) return;
    let alive = true;
    async function run() {
      const positions: number[] = [], keys: string[] = [];
      let start: number | undefined;
      do {
        const batch: SearchBatch = await rpc.request('gui_history_search', id, { query: needle, historyId, start });
        if (!alive || batch.historyId !== historyId) return;
        for (const hit of batch.hits) { positions.push(hit.index); keys.push(hit.key); }
        start = batch.next;
        if (positions.length >= 5000 && start !== undefined) { setMore(true); break; }
      } while (start !== undefined);
      setResults({ key: version, positions, keys });
    }
    const timer = setTimeout(() => { void run().catch(e => { if (alive) setError(e.message); }); }, 180);
    return () => { alive = false; clearTimeout(timer); };
  }, [remote, connected, version, id, historyId, needle, rpc]);
  const found = results?.key === version ? results : undefined;
  const matches = remote ? found?.positions ?? [] : local;
  const cursor = Math.min(selected, matches.length - 1);
  const absolute = matches[cursor];
  const key = found?.keys[cursor];
  const older = remote && absolute < (chat?.historyOffset ?? 0);
  const loaded = older && page?.historyId === historyId && page?.transcript[absolute - page.historyOffset]?.key === key;
  useEffect(() => {
    if (!older || loaded || !connected) return;
    let alive = true;
    setError('');
    void rpc.request<HistoryPage>('gui_history_hit', id, { historyId, index: absolute, key })
      .then(result => { if (alive) setPage(result); }, cause => { if (alive) setError(cause.message); });
    return () => { alive = false; };
  }, [connected, older, loaded, id, historyId, key, absolute, rpc]);
  const view = useMemo(() => loaded && chat && page ? { ...chat, ...page, partialMessage: undefined, orphanToolIds: [] } : chat,
    [loaded, chat, page]);
  const position = absolute === undefined || (older && !loaded) ? undefined : absolute - (remote ? view?.historyOffset ?? 0 : 0);
  return { view, position, matches, cursor, more, error: remote && (connected ? error : 'Нет связи'), loading: remote && (!found || (older && !loaded)) };
}
