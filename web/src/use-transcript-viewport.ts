import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HISTORY_PAGE_SIZE, type ChatSnapshot } from '../../server/types';
import { TRANSCRIPT_WINDOW, windowedTranscript } from './transcript-window';
import { useWorkspace } from './state';

type Anchor = { node: HTMLElement; top: number };

/** An absolute row number survives both a prepend and a streaming append. */
export function useTranscriptViewport(chat: ChatSnapshot | undefined, draftKey: string, loading: boolean,
  searching: boolean, match: number | undefined) {
  const { loadEarlier, capture, connected } = useWorkspace();
  const scroller = useRef<HTMLDivElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const anchor = useRef<Anchor | undefined>(undefined);
  const following = useRef(true);
  const [first, setFirst] = useState<number>();
  const [request, setRequest] = useState<string>();
  const pending = useRef<string | undefined>(undefined);
  const [failed, setFailed] = useState<string>();
  const offset = chat?.historyOffset ?? 0;
  const transcript = chat?.transcript;
  const historyId = chat?.historyId;
  const pageKey = historyId + ':' + offset;
  const earlierRequested = first !== undefined && first < offset;
  const start = match !== undefined ? match - Math.floor(TRANSCRIPT_WINDOW / 2)
    : first === undefined ? undefined : first - offset;
  const page = useMemo(() => windowedTranscript(transcript ?? [], start), [transcript, start]);
  const absoluteFirst = offset + page.first;
  const matchKey = match === undefined ? undefined : transcript?.[match]?.key;
  const busy = request === pageKey;
  const atTail = first === undefined && match === undefined;

  const tail = useCallback(() => {
    anchor.current = undefined;
    following.current = true;
    setFirst(undefined);
    const area = scroller.current;
    if (area) area.scrollTop = area.scrollHeight;
  }, []);

  useLayoutEffect(() => {
    tail();
    setFailed(undefined);
  }, [draftKey, historyId, loading, tail]);

  // Observe actual geometry, not individual tokens, tool frames or statistics updates.
  useLayoutEffect(() => {
    const area = scroller.current;
    if (!area) return;
    const pin = () => {
      if (!following.current || searching) return;
      const bottom = area.scrollHeight - area.clientHeight;
      if (Math.abs(bottom - area.scrollTop) > 1) area.scrollTop = bottom;
    };
    pin();
    const observer = new ResizeObserver(pin);
    observer.observe(area);
    if (log.current) observer.observe(log.current);
    return () => observer.disconnect();
  }, [loading, searching, !!transcript?.length, chat?.info.status, atTail]);

  useLayoutEffect(() => {
    const saved = anchor.current;
    if (saved && !earlierRequested) {
      anchor.current = undefined;
      if (saved.node.isConnected && scroller.current) {
        scroller.current.scrollTop += saved.node.getBoundingClientRect().top - saved.top;
      }
    }
    if (matchKey !== undefined) scroller.current?.querySelector('.search-hit')?.scrollIntoView({ block: 'center' });
  }, [absoluteFirst, earlierRequested, matchKey]);

  useEffect(() => {
    if (!connected || !chat || !offset || !historyId || (searching || !earlierRequested) || pending.current || failed === pageKey) return;
    pending.current = pageKey;
    setRequest(pageKey);
    void loadEarlier(chat).catch(error => {
      setFailed(pageKey);
      capture(error);
    }).finally(() => {
      pending.current = undefined;
      setRequest(undefined);
    });
  }, [connected, chat, offset, historyId, earlierRequested, searching, request, failed, pageKey, loadEarlier, capture]);

  function remember(area: HTMLElement) {
    const top = area.getBoundingClientRect().top;
    for (const row of area.querySelectorAll<HTMLElement>('[data-message-key]')) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > top) { anchor.current = { node: row, top: rect.top }; return; }
    }
  }

  function shift(earlier: boolean) {
    const area = scroller.current;
    if (!area || busy) return;
    following.current = false;
    remember(area);
    setFailed(undefined);
    const step = earlier ? Math.min(HISTORY_PAGE_SIZE, page.first || offset) : Math.min(HISTORY_PAGE_SIZE, page.later);
    setFirst(absoluteFirst + (earlier ? -step : step));
  }

  function onScroll() {
    const area = scroller.current;
    if (!area || searching) return;
    const distance = area.scrollHeight - area.clientHeight - area.scrollTop;
    if (distance <= 2 && !page.later) {
      following.current = true;
      anchor.current = undefined;
      setFirst(undefined);
      return;
    }
    following.current = false;
    if (busy || earlierRequested) {
      remember(area);
    } else if (area.scrollTop < 120 && absoluteFirst && distance > 2) {
      shift(true);
    } else if (distance < 120 && page.later) {
      shift(false);
    } else if (first === undefined) setFirst(absoluteFirst);
  }

  return { scroller, log, page, absoluteFirst, atTail, tail, shift, onScroll, busy, failed: failed === pageKey };
}
