import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AgentMessage, SessionSummary } from './types';
import { agentDirectory, effectiveProfile } from './profile';
import { resolveLaunch } from './omp-process';
import { collectCommand } from './workspace-tools';

/** OMP_SESSIONS_DIR относится только к унаследованному профилю, в том числе к default. */
function sessionStorageOverride(profile?: string): string | undefined {
  const override = process.env.OMP_SESSIONS_DIR;
  if (override !== undefined && effectiveProfile(profile) === effectiveProfile()) return resolve(override);
}

export function effectiveSessionStorageIdentity(profile?: string): string {
  return sessionStorageOverride(profile) ?? resolve(agentDirectory(profile), 'sessions');
}

function withoutWindowsPathPrefix(path: string) {
  if (process.platform !== 'win32' || !path.startsWith('\\\\?\\')) return path;
  const rest = path.slice(4);
  if (/^[a-z]:/i.test(rest)) return rest;
  return /^unc\\/i.test(rest) ? '\\\\' + rest.slice(4) : path;
}

async function equivalentPath(path: string) {
  const absolute = resolve(withoutWindowsPathPrefix(path));
  // Как в OMP, сохраняем исходный абсолютный путь, если канонизировать его не удалось.
  return withoutWindowsPathPrefix(await realpath(absolute).catch(() => absolute));
}

/** Путь OMP для проекта в переопределённом корне; OMP сам создаёт каталог при сохранении. */
export async function newSessionDirectory(cwd: string, profile?: string, explicit = false): Promise<string | undefined> {
  const root = explicit ? effectiveSessionStorageIdentity(profile) : sessionStorageOverride(profile);
  if (root === undefined) return;

  // OMP sessionDirForCwd: временные проекты имеют приоритет над домашними, включая TEMP внутри дома.
  const [project, temp, home] = await Promise.all([equivalentPath(cwd), equivalentPath(tmpdir()), equivalentPath(homedir())]);
  const encode = (path: string) => path.replace(/[/\\:]/g, '-');
  const fromTemp = relative(temp, project);
  if (!fromTemp.startsWith('..') && !isAbsolute(fromTemp)) {
    return join(root, fromTemp ? '-tmp-' + encode(fromTemp) : '-tmp');
  }
  const fromHome = relative(home, project);
  if (!fromHome.startsWith('..') && !isAbsolute(fromHome)) return join(root, '-' + encode(fromHome));
  return join(root, '--' + encode(resolve(withoutWindowsPathPrefix(cwd)).replace(/^[/\\]/, '')) + '--');
}

export type IndexedSession = SessionSummary & { directory: string; path: string };

/**
 * Parsed summaries keyed by transcript path; invalidated by mtime and size, so a busy session list does not re-read
 * every file. Entries for transcripts gone from a scanned root are dropped there.
 */
const summaries = new Map<string, { mtimeMs: number; size: number; summary: IndexedSession }>();

/**
 * Single-flight listings keyed by effective sessions root. Deletion does its own fresh scan rather than
 * relying on a possibly already in-flight listing or on cached transcript headers.
 */
const listings = new Map<string, Promise<IndexedSession[]>>();

export function listSessions(profile?: string) {
  const root = effectiveSessionStorageIdentity(profile);
  let listing = listings.get(root);
  if (!listing) {
    const newest = new Map<string, IndexedSession>();
    listing = scanSessions(root, readSummary, session => {
      const previous = newest.get(session.id);
      if (!previous || session.updated > previous.updated ||
        (session.updated === previous.updated && session.path < previous.path)) newest.set(session.id, session);
    }).then(() => [...newest.values()].sort((a, b) => b.updated - a.updated))
      .finally(() => { listings.delete(root); });
    listings.set(root, listing);
  }
  return listing.then(sessions => sessions.map(session => ({ ...session })));
}

async function scanSessions<T>(root: string, read: (path: string) => Promise<T>, visit: (session: T) => void) {
  const projects = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw new Error(`Не удалось открыть каталог истории: ${root}. ${error.message}`, { cause: error });
  });
  let firstFailure: string | undefined;
  function failed(path: string, error: unknown) {
    firstFailure ??= path;
    console.warn(`Relay: Не удалось прочитать историю сессий (${path}):`, error instanceof Error ? error.message : String(error));
  }

  const files = (await Promise.all(projects.filter(dir => dir.isDirectory()).map(async (dir) => {
    const directory = join(root, dir.name);
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      return entries.filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
        .map(entry => join(directory, entry.name));
    } catch (error) {
      failed(directory, error);
      return [];
    }
  }))).flat();
  for (let i = 0; i < files.length; i += 24) {
    await Promise.all(files.slice(i, i + 24).map(async (path) => {
      let session;
      try {
        session = await read(path);
      } catch (error) {
        summaries.delete(path);
        failed(path, error);
        return;
      }
      visit(session);
    }));
  }
  if (!firstFailure) {
    const prefix = root.endsWith(sep) ? root : root + sep;
    const present = new Set(files);
    for (const path of summaries.keys()) {
      if (!present.has(path) && path.startsWith(prefix)) summaries.delete(path);
    }
  }
  return firstFailure;
}

export async function deleteSession(id: string, profile?: string) {
  const root = effectiveSessionStorageIdentity(profile);
  const found: { path?: string; duplicate: boolean } = { duplicate: false };
  const firstFailure = await scanSessions(root, readSessionIdentity, session => {
    if (session.id !== id) return;
    if (found.path) found.duplicate = true;
    else found.path = session.path;
  });
  if (firstFailure) throw new Error(`Не удалось полностью проверить историю сессий. Удаление отменено: ${firstFailure}`);
  if (found.duplicate) throw new Error('Найдено несколько файлов с одним ID сессии. Удаление отменено.');
  const { path } = found;
  if (!path) throw new Error('Сессия не найдена в истории.');
  const [bun, cli] = resolveLaunch();
  await collectCommand([bun, import.meta.dir + '/../scripts/drop-session.ts', cli, root, path, id, profile ?? ''], process.cwd());
  summaries.delete(path);
}

type SessionHeader = Pick<SessionSummary, 'id' | 'cwd' | 'title'>;

function invalidHeader() {
  return new Error('Не удалось прочитать заголовок сессии.');
}

async function transcriptStat(path: string) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error('Это не файл сессии.');
  return info;
}

async function readSessionIdentity(path: string) {
  const { size } = await transcriptStat(path);
  const { id } = await readJournal(path, size);
  return { id, path };
}

async function readSummary(path: string): Promise<IndexedSession> {
  const info = await transcriptStat(path);
  const cached = summaries.get(path);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.summary;

  let latestTitle: string | undefined;
  let firstPrompt = '';
  let model: string | undefined;
  const header = await readJournal(path, info.size, (line, slotUpdatedAt) => {
    // OMP пишет type первым. Для других порядков ключей оставляем проверку по всей строке.
    const prefix = '{"type":"';
    if (line.startsWith(prefix)) {
      if (!line.startsWith('model_change"', prefix.length) && !line.startsWith('title_change"', prefix.length) &&
        (firstPrompt || !line.startsWith('message"', prefix.length) || !line.includes('"user"'))) return;
    } else if (!line.includes('"model_change"') && !line.includes('"title_change"') &&
      (firstPrompt || !line.includes('"user"'))) return;
    let entry;
    try { entry = JSON.parse(line); } catch { return; } // Последняя запись может ещё дописываться.
    if (entry?.type === 'model_change') {
      const selected = entry.model;
      if (typeof selected === 'string' && selected) model = selected;
      else if (typeof selected?.id === 'string' && selected.id) {
        model = typeof selected.provider === 'string' && selected.provider ? `${selected.provider}/${selected.id}` : selected.id;
      }
    } else if (entry?.type === 'title_change' && typeof entry.title === 'string') {
      // Слот может быть новее журнала (например, после форка); при совпадении времени он авторитетен.
      if (slotUpdatedAt === undefined || (typeof entry.timestamp === 'string' && Date.parse(entry.timestamp) > slotUpdatedAt)) {
        latestTitle = entry.title;
      }
    } else if (!firstPrompt && entry?.type === 'message' && entry.message?.role === 'user') {
      const content = entry.message.content;
      const text = Array.isArray(content) ? content.find(part => part?.type === 'text')?.text : content;
      if (typeof text === 'string') {
        for (const match of text.matchAll(/\S+/g)) {
          if (firstPrompt) firstPrompt += ' ';
          firstPrompt += match[0].slice(0, 100 - firstPrompt.length);
          if (firstPrompt.length === 100) break;
        }
      }
    }
  });

  const title = (latestTitle ?? header.title).trim() || firstPrompt || 'Без названия';
  const summary: IndexedSession = { ...header, title, updated: info.mtimeMs, directory: dirname(path), path };
  if (model !== undefined) summary.model = model;
  summaries.set(path, { mtimeMs: info.mtimeMs, size: info.size, summary });
  return summary;
}

async function readJournal(
  path: string, size: number, visit?: (line: string, slotUpdatedAt: number | undefined) => void,
): Promise<SessionHeader> {
  let slotTitle: string | undefined;
  let slotUpdatedAt: number | undefined;
  let header: SessionHeader | undefined;
  function accept(line: string) {
    if (header) { visit?.(line, slotUpdatedAt); return; }
    if (!line.trim()) return;
    let entry;
    try { entry = JSON.parse(line); } catch { throw invalidHeader(); }
    if (slotTitle === undefined && entry?.type === 'title' && typeof entry.title === 'string') {
      slotTitle = entry.title;
      if (visit && typeof entry.updatedAt === 'string') {
        const updatedAt = Date.parse(entry.updatedAt);
        if (Number.isFinite(updatedAt)) slotUpdatedAt = updatedAt;
      }
    } else if (entry?.type === 'session' && typeof entry.id === 'string' && typeof entry.cwd === 'string') {
      header = { id: entry.id, cwd: entry.cwd, title: slotTitle ?? (typeof entry.title === 'string' ? entry.title : '') };
    } else {
      throw invalidHeader();
    }
  }

  if (!size) throw invalidHeader();
  let remainder = '';
  for await (const chunk of Bun.file(path).slice(0, size).stream().pipeThrough(new TextDecoderStream())) {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      accept(remainder + chunk.slice(start, end));
      if (header && !visit) return header;
      remainder = '';
      start = end + 1;
    }
    // Не ищем перенос повторно в накопленном хвосте длинной записи.
    if (start < chunk.length) remainder += chunk.slice(start);
  }
  if (remainder) accept(remainder);
  if (!header) throw invalidHeader();
  return header;
}

export interface JournalMatches {
  rows: { id: string; cwd: string; title: string; count: number; snippets: string[] }[];
  total: number;
  scanned: number;
  skipped: number;
  next?: number;
}

/** Read only plain messages in the journal owner's history. No OMP subprocess or persistent text index. */
export async function searchJournals(profile: string | undefined, query: unknown, start: unknown = 0, project?: unknown): Promise<JournalMatches> {
  if (typeof query !== 'string' || !query.trim() || query.length > 512 ||
    typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 ||
    project !== undefined && typeof project !== 'string') throw new Error('Проверьте параметры поиска в истории.');
  const needle = query.trim().toLocaleLowerCase();
  const journals = (await listSessions(profile)).filter(item => project === undefined || item.cwd === project);
  const page: JournalMatches = { rows: [], total: journals.length, scanned: 0, skipped: 0 };
  const deadline = performance.now() + 2000;
  let pos = start;
  for (; pos < journals.length; pos++) {
    if (pos > start && (pos - start >= 32 || performance.now() > deadline)) break;
    const { id, title, cwd, path } = journals[pos];
    try {
      const snippets: string[] = [];
      let count = 0;
      const { size } = await transcriptStat(path);
      const header = await readJournal(path, size, line => {
        if (!line.includes('"message"') || (!line.includes('"user"') && !line.includes('"assistant"'))) return;
        let entry;
        try { entry = JSON.parse(line); } catch { return; }
        const msg: AgentMessage | undefined = entry?.message;
        if (entry?.type !== 'message' || (msg?.role !== 'assistant' && msg?.role !== 'user')) return;
        const text: string = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content)
          ? msg.content.flatMap(item => item?.type === 'text' && typeof item.text === 'string' ? [item.text] : []).join('\n') : '';
        const offset = text.toLocaleLowerCase().indexOf(needle);
        if (offset < 0) return;
        count++;
        if (snippets.length < 3) snippets.push((msg.role === 'user' ? 'Вы: ' : 'Ответ: ') + text.slice(Math.max(0, offset - 60), offset + 160).replace(/\s+/g,' '));
      });
      if (header.id !== id || header.cwd !== cwd) { page.skipped++; continue; }
      page.scanned++;
      if (count) page.rows.push({ id, title, cwd, count, snippets });
    } catch { page.skipped++; }
  }
  if (pos < journals.length) page.next = pos;
  return page;
}
