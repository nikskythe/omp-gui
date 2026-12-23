import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { VideoDraft } from './video';
import type { ChatInfo, ChatSnapshot, ChatTab, ImageAttachment, PromptDraft, QueueRecovery } from '../../server/types';

export const MAX_IMAGES = 4;

type EditorUpdate = NonNullable<ChatSnapshot['editorUpdate']>;
type Content = { text: string; images: ImageAttachment[]; video?: VideoDraft };
type StoredDraft = {
  text: string;
  uncertain?: boolean;
  // Council/notes are drafts, not implicit input to an autocomplete provider, even after reload.
  manualOnly?: boolean;
  initialRequestId?: string;
  recoveryId?: string;
  editorUpdateId?: string;
  // Only reference images from the snapshot. Never put image data into localStorage.
  restoredImages?: number[];
};

function draftKey(info?: ChatInfo) {
  if (!info) return 'home';
  const storage = info.storageId ?? 'profile:' + (info.profile ?? 'default');
  return JSON.stringify([storage, info.sessionId]);
}

function readDraft(raw: string | null): StoredDraft {
  try {
    if (raw) {
      const saved = JSON.parse(raw);
      if (typeof saved?.text === 'string') return saved;
    }
  } catch { /* Storage may be corrupt or unavailable. */ }
  return { text: '' };
}

/** A submission owns a particular revision, even if its tab is no longer active. */
class Draft {
  private storageKey: string;
  private saved: StoredDraft;
  private restored?: EditorUpdate;
  private unconfirmed?: PromptDraft;
  private listener?: () => void;
  private content: Content;
  private baseline: string | null = null;
  private queueRequest?: string;
  conflicted = false;

  constructor(readonly key: string) {
    this.storageKey = 'omp.draft.v2.' + key;
    let privateCopy: string | null = null;
    try {
      this.baseline = localStorage.getItem(this.storageKey);
      privateCopy = sessionStorage.getItem(this.storageKey);
      this.conflicted = privateCopy !== null;
      this.queueRequest = sessionStorage.getItem(this.storageKey + '.queue') ?? undefined;
    } catch { /* Storage is optional. */ }
    this.saved = readDraft(privateCopy ?? this.baseline);
    this.content = { text: this.saved.text, images: [] };
    if (this.saved.uncertain) this.unconfirmed = { message: this.saved.text.trim() };
  }

  subscribe = (listener: () => void) => {
    this.listener = listener;
    return () => { this.listener = undefined; };
  };
  snapshot = () => this.content;
  get uncertain() {
    if (!this.unconfirmed || this.unconfirmed.message !== this.content.text.trim()) return false;
    const { images } = this.unconfirmed;
    // After F5 local uploads are unavailable: keep the warning for the matching text.
    return !images || images === this.content.images || images.length === this.content.images.length &&
      images.every((image, i) => image.mimeType === this.content.images[i].mimeType && image.data === this.content.images[i].data);
  }
  get manualOnly() { return this.saved.manualOnly === true; }
  appendReference(text: string) {
    this.saved.manualOnly = true;
    this.change({ text: [this.content.text, text].filter(Boolean).join('\n\n') });
  }
  get editorUpdateId() { return this.saved.editorUpdateId; }

  restore(update: EditorUpdate) {
    if (this.restored?.id === update.id) return;
    this.restored = update;
    if (this.saved.editorUpdateId === update.id) {
      // A replay hydrates only the images the user kept, not the original text.
      if (update.images && Array.isArray(this.saved.restoredImages)) {
        const images = this.saved.restoredImages.map(i => update.images![i]).filter(Boolean);
        this.content = { ...this.content, images };
        if (this.unconfirmed) this.unconfirmed.images = images;
        this.listener?.();
      }
      return;
    }
    this.saved.editorUpdateId = update.id;
    if (update.fromTree && (this.content.text || this.content.images.length || this.content.video) &&
      !window.confirm('Заменить текущий черновик и вложения текстом из дерева сессии?')) {
      this.persist();
      return;
    }
    this.unconfirmed = update.outcomeUnknown ? { message: update.text.trim(), images: update.images ?? [] } : undefined;
    this.change({ text: update.text, images: update.images ?? [], video: undefined });
  }

  expectQueue(id: string) {
    this.queueRequest = id;
    try { sessionStorage.setItem(this.storageKey + '.queue', id); } catch { /* In-memory only. */ }
  }

  receiveQueue(recovery: QueueRecovery, manual = false) {
    if (!manual && this.queueRequest !== recovery.id) return false;
    if (this.saved.recoveryId !== recovery.id) {
      this.saved.recoveryId = recovery.id;
      const images = recovery.items.flatMap(item => item.images ?? []);
      this.change({
        text: [this.content.text, ...recovery.items.map(item => item.text)].filter(Boolean).join('\n'),
        images: images.length ? [...this.content.images, ...images] : this.content.images,
      });
    }
    return true;
  }

  get initialRequestId() { return this.saved.initialRequestId; }

  finishInitial(id: string) {
    if (this.saved.initialRequestId !== id) return;
    this.saved.initialRequestId = undefined;
    this.unconfirmed = undefined;
    this.change({ text: '', images: [], video: undefined });
  }

  resolveConflict(useLocal: boolean) {
    try {
      this.baseline = localStorage.getItem(this.storageKey);
      if (!useLocal) {
        this.saved = readDraft(this.baseline);
        this.content = { text: this.saved.text, images: [] };
        this.unconfirmed = this.saved.uncertain ? { message: this.saved.text.trim() } : undefined;
        this.restored = undefined;
      } else this.content = { ...this.content };
      this.conflicted = false;
      this.persist();
      this.listener?.();
    } catch { /* Leave the conflict visible if storage is unavailable. */ }
  }

  change(patch: Partial<Content>) {
    if (this.saved.initialRequestId) this.saved.initialRequestId = undefined;
    this.content = { ...this.content, ...patch };
    if (patch.images) {
      const source = this.restored?.images;
      this.saved.restoredImages = source ? patch.images.map(image => source.indexOf(image)).filter(i => i >= 0) : undefined;
    }
    this.persist();
    this.listener?.();
  }

  private serialized() {
    return this.saved.text || this.saved.editorUpdateId || this.saved.uncertain || this.saved.recoveryId ? JSON.stringify(this.saved) : null;
  }

  private persist() {
    this.saved.text = this.content.text;
    if (!this.saved.text) this.saved.manualOnly = undefined;
    this.saved.uncertain = this.uncertain || undefined;
    try {
      const value = this.serialized();
      const stored = localStorage.getItem(this.storageKey);
      // A stale tab must not overwrite a newer revision, even when it starts a send.
      if (this.conflicted || stored !== this.baseline && stored !== value) {
        this.conflicted = value !== null;
        if (value !== null) sessionStorage.setItem(this.storageKey, value);
        else sessionStorage.removeItem(this.storageKey);
        return;
      }
      if (value !== stored) {
        if (value === null) localStorage.removeItem(this.storageKey);
        else localStorage.setItem(this.storageKey, value);
      }
      this.baseline = value;
      sessionStorage.removeItem(this.storageKey);
    } catch { /* Keep the in-memory draft when storage is disabled or full. */ }
  }

  beginSend(tracksAdmission: boolean, initialRequestId?: string) {
    const sent = this.content;
    const editorUpdateId = this.saved.editorUpdateId;
    const previous = this.unconfirmed;
    if (tracksAdmission) {
      this.unconfirmed = { message: sent.text.trim(), images: sent.images };
      this.saved.initialRequestId = initialRequestId;
      // Synchronous: a reload may prevent even the disconnect handler from running.
      this.persist();
    }
    return (outcome: 'success' | 'rejected' | 'unknown') => {
      if (outcome === 'unknown') return;
      if (this.saved.editorUpdateId !== editorUpdateId) return;
      if (outcome === 'rejected') {
        this.saved.initialRequestId = undefined;
        this.unconfirmed = previous;
        this.persist();
        return;
      }
      this.unconfirmed = undefined;
      if (tracksAdmission) {
        this.saved.editorUpdateId = undefined;
        this.restored = undefined;
      }
      this.change({
        text: this.content === sent ? '' : this.content.text,
        images: this.content.images === sent.images ? [] : this.content.images,
        video: this.content.video === sent.video ? undefined : this.content.video,
      });
    };
  }
}

export function useDraft(info: ChatInfo | undefined, update: ChatSnapshot['editorUpdate'],
  tabs: Record<string, ChatTab>, inFlight: ReadonlySet<string>, loadingFiles?: string) {
  const [cache] = useState(() => new Map([['home', new Draft('home')]]));
  const key = useMemo(() => draftKey(info), [info]);
  const draft = useMemo(() => cache.get(key) ?? new Draft(key), [cache, key]);
  useLayoutEffect(() => {
    cache.set(key, draft);
    const open = new Set(Object.values(tabs).map(tab => draftKey(tab.info)));
    for (const id of cache.keys()) {
      if (id !== 'home' && id !== key && id !== loadingFiles && !open.has(id) && !inFlight.has(id)) cache.delete(id);
    }
  }, [cache, draft, key, tabs, inFlight, loadingFiles]);
  useLayoutEffect(() => {
    if (update) draft.restore(update);
    // gui_create only allocates a tab. Keep the original until admission or transfer to a session draft.
    const home = cache.get('home')!;
    const requestId = home.initialRequestId;
    if (!requestId) return;
    if (Object.values(tabs).some(tab => tab.info.initialRequestId === requestId && tab.info.initialAccepted) ||
      (info?.initialRequestId === requestId && (info.initialAccepted ||
        (update && !update.fromTree && draft.editorUpdateId === update.id)))) home.finishInitial(requestId);
  }, [cache, draft, update, info, tabs]);
  const content = useSyncExternalStore(draft.subscribe, draft.snapshot);
  return { draft, content };
}
