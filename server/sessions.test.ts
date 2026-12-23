import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { appendFile, mkdtemp, mkdir, open, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { deleteSession, effectiveSessionStorageIdentity, listSessions, newSessionDirectory } from './sessions';

const saved = {
  agent: process.env.PI_CODING_AGENT_DIR,
  sessions: process.env.OMP_SESSIONS_DIR,
  profile: process.env.OMP_PROFILE,
  piProfile: process.env.PI_PROFILE,
  cli: process.env.OMP_CLI,
  bun: process.env.OMP_BUN,
};
let root = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'relay-sessions-'));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.OMP_SESSIONS_DIR = join(root, 'sessions');
  process.env.OMP_CLI = join(root, 'missing-cli.js');
  process.env.OMP_BUN = process.execPath;
  delete process.env.OMP_PROFILE;
  delete process.env.PI_PROFILE;
});

afterEach(async () => {
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  restore('PI_CODING_AGENT_DIR', saved.agent);
  restore('OMP_SESSIONS_DIR', saved.sessions);
  restore('OMP_PROFILE', saved.profile);
  restore('PI_PROFILE', saved.piProfile);
  restore('OMP_CLI', saved.cli);
  restore('OMP_BUN', saved.bun);
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function writeSession(directory: string, name: string, id: string, title: string, mtime: Date) {
  await mkdir(directory, { recursive: true });
  const file = join(directory, name + '.jsonl');
  await writeFile(file, JSON.stringify({ type: 'title', title }) + '\n'
    + JSON.stringify({ type: 'session', id, cwd: '/work' }) + '\n');
  await utimes(file, mtime, mtime);
  return file;
}

test('the sessions override applies only to the inherited profile, including explicit aliases', () => {
  const override = join(root, 'sessions');
  const configRoot = join(homedir(), process.env.PI_CONFIG_DIR || '.omp');
  const review = join(configRoot, 'profiles', 'review', 'agent', 'sessions');
  const defaultSessions = join(root, 'agent', 'sessions');
  expect(effectiveSessionStorageIdentity()).toBe(override);
  expect(effectiveSessionStorageIdentity('default')).toBe(override);
  expect(effectiveSessionStorageIdentity('review')).toBe(review);

  process.env.PI_PROFILE = 'review';
  expect(effectiveSessionStorageIdentity()).toBe(override);
  expect(effectiveSessionStorageIdentity('review')).toBe(override);
  expect(effectiveSessionStorageIdentity('default')).toBe(defaultSessions);

  process.env.OMP_PROFILE = ' build ';
  expect(effectiveSessionStorageIdentity()).toBe(override);
  expect(effectiveSessionStorageIdentity('build')).toBe(override);
  expect(effectiveSessionStorageIdentity('review')).toBe(review);
  expect(effectiveSessionStorageIdentity('default')).toBe(defaultSessions);

  process.env.OMP_PROFILE = 'default';
  expect(effectiveSessionStorageIdentity('default')).toBe(override);
  process.env.OMP_PROFILE = '';
  expect(effectiveSessionStorageIdentity()).toBe(override);
  expect(effectiveSessionStorageIdentity('review')).toBe(review);

  delete process.env.OMP_SESSIONS_DIR;
  process.env.PI_CODING_AGENT_DIR = join(configRoot, 'profiles', 'review', 'agent');
  expect(effectiveSessionStorageIdentity()).toBe(join(configRoot, 'agent', 'sessions'));
});

test('новая сессия попадает в каталог проекта только у унаследованного профиля', async () => {
  process.env.OMP_CLI = join(import.meta.dir, 'test-fixtures', 'omp-rpc.ts');
  process.env.OMP_PROFILE = ' review ';
  const cwd = join(root, 'рабочие папки', 'проект');
  const alias = join(root, 'псевдоним');
  await mkdir(cwd, { recursive: true });
  await symlink(cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const directory = join(root, 'sessions', `-tmp-${basename(root)}-рабочие папки-проект`);

  expect(await newSessionDirectory(cwd, 'default')).toBeUndefined();
  expect(await newSessionDirectory(cwd, 'review')).toBe(directory);
  expect(await newSessionDirectory(alias)).toBe(directory);
  await writeSession(directory, 'saved', 'saved', 'Новая сессия', new Date());
  expect(await listSessions('review')).toMatchObject([{ id: 'saved', directory }]);

  delete process.env.OMP_SESSIONS_DIR;
  expect(await newSessionDirectory(cwd, 'review')).toBeUndefined();
});

test('session deletion resolves the profile package from OMP and releases its lease on a storage failure', async () => {
  const modules = join(root, 'node_modules', '@oh-my-pi');
  const omp = join(modules, 'pi-coding-agent');
  const utils = join(modules, 'pi-utils');
  const cli = join(omp, 'dist', 'cli.js');
  const source = join(omp, 'src', 'session');
  await mkdir(join(omp, 'dist'), { recursive: true });
  await mkdir(source, { recursive: true });
  await writeFile(cli, '');
  process.env.OMP_CLI = cli;
  process.env.OMP_PROFILE = 'review';
  const id = crypto.randomUUID();
  const transcript = await writeSession(join(root, 'sessions', 'project'), 'delete-me', id, 'Сессия', new Date());
  const marker = join(root, 'lease.txt');
  const storage = join(source, 'session-storage.ts');

  await expect(deleteSession(id)).rejects.toThrow('не поддерживает безопасное удаление сессии');
  await writeFile(storage, 'export class FileSessionStorage {}');
  await expect(deleteSession(id)).rejects.toThrow('не поддерживает безопасное удаление сессии');
  await writeFile(storage, 'throw new Error("storage initialization failed");');
  await expect(deleteSession(id)).rejects.toThrow('storage initialization failed');

  await writeFile(storage, `
    import { appendFileSync } from 'node:fs';
    export function tryAcquireSessionLease(id) {
      appendFileSync(${JSON.stringify(marker)}, "acquired:" + id + "\\n");
      return { release() { appendFileSync(${JSON.stringify(marker)}, "released\\n"); } };
    }
    export class FileSessionStorage {
      async deleteSessionWithArtifacts() { throw new Error("storage write failed"); }
    }
  `);
  await writeFile(join(source, 'session-header-id.ts'), `export function readSessionHeaderIdSync() { return ${JSON.stringify(id)}; }`);
  await mkdir(utils);
  await writeFile(join(utils, 'package.json'), JSON.stringify({ type: 'module', exports: { './dirs': { import: './profile.ts' } } }));
  await writeFile(join(utils, 'profile.ts'), `
    import { appendFileSync } from 'node:fs';
    export function setProfile(profile) {
      appendFileSync(${JSON.stringify(marker)}, "profile:" + profile + "\\n");
    }
  `);
  await expect(deleteSession(id, 'review')).rejects.toThrow('storage write failed');
  expect(await readFile(marker, 'utf8')).toBe(`profile:review\nacquired:${id}\nreleased\n`);
  expect(await Bun.file(transcript).exists()).toBe(true);
});

test('session summaries are cached and refreshed when the transcript changes', async () => {
  const directory = join(root, 'sessions', 'project');
  await mkdir(directory, { recursive: true });
  const id = crypto.randomUUID();
  const file = join(directory, '2026-01-01_00-00-00_' + id + '.jsonl');
  const header = { type: 'session', id, cwd: '/work', timestamp: new Date().toISOString() };
  const write = (title: string) => writeFile(file,
    JSON.stringify({ type: 'title', v: 1, title, updatedAt: new Date().toISOString(), pad: '' }) + '\n' + JSON.stringify(header) + '\n');

  await write('Первое имя');
  const first = await listSessions();
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ id, cwd: '/work', title: 'Первое имя' });
  expect((await listSessions())[0]?.title).toBe('Первое имя');

  await write('Второе, заметно более длинное имя');
  expect((await listSessions())[0]?.title).toBe('Второе, заметно более длинное имя');
});

test('история видит поздние смены названия и модели за пределами начала и конца длинного журнала', async () => {
  const directory = join(root, 'sessions', 'project');
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'long.jsonl');
  const entries = (rows: object[]) => rows.map(row => JSON.stringify(row) + '\n').join('');
  const toolResult = {
    type: 'message', message: { role: 'toolResult', content: 'я'.repeat(100_000), details: { type: 'model_change', model: 'не модель сессии' } },
  };
  const unrelated = entries([{ type: 'custom', customType: 'note' }]).repeat(60) + entries([toolResult]);
  await writeFile(file, entries([
    { type: 'session', id: 'long', cwd: '/work', title: 'Имя из заголовка' },
    { type: 'model_change', model: 'provider/first' },
  ]) + unrelated);
  expect(await listSessions()).toMatchObject([{ id: 'long', title: 'Имя из заголовка', model: 'provider/first' }]);

  await appendFile(file, entries([
    { type: 'model_change', model: 'provider/second' },
    { title: 'Позднее имя', type: 'title_change', source: 'user', timestamp: '2025-01-03T00:00:00Z' },
  ]) + unrelated + '{"type":"model_change","model":"незавершённая запись');
  expect(await listSessions()).toMatchObject([{ id: 'long', title: 'Позднее имя', model: 'provider/second' }]);
});

test('слот названия OMP обновляется на месте и сохраняет приоритет над более старым журналом', async () => {
  const directory = join(root, 'sessions', 'project');
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'renamed.jsonl');
  const slot = (title: string, updatedAt: string) => {
    const row = { type: 'title', v: 1, title, updatedAt, pad: '' };
    row.pad = ' '.repeat(256 - Buffer.byteLength(JSON.stringify(row) + '\n'));
    return JSON.stringify(row) + '\n';
  };
  const journal = [
    { type: 'session', id: 'renamed', cwd: '/work', title: 'Устаревший заголовок' },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Первый\n  запрос' }] } },
    { type: 'title_change', title: 'Из журнала', source: 'user', timestamp: '2025-01-02T00:00:00Z' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n';
  const before = new Date('2025-01-03T00:00:00Z');
  const after = new Date('2025-01-04T00:00:00Z');
  await writeFile(file, slot('', before.toISOString()) + journal);
  await utimes(file, before, before);
  expect(await listSessions()).toMatchObject([{ id: 'renamed', title: 'Первый запрос' }]);

  const handle = await open(file, 'r+');
  try { await handle.write(slot('После переименования', after.toISOString()), 0, 'utf8'); }
  finally { await handle.close(); }
  await utimes(file, after, after);
  expect(await listSessions()).toMatchObject([{ id: 'renamed', title: 'После переименования' }]);

  await appendFile(file, JSON.stringify({
    type: 'title_change', title: 'Новее слота', source: 'user', timestamp: '2025-01-05T00:00:00Z',
  }) + '\n');
  expect(await listSessions()).toMatchObject([{ id: 'renamed', title: 'Новее слота' }]);
});

test('history shows the newest duplicate but deletion refuses to remove either copy', async () => {
  const directory = join(root, 'sessions', 'project');
  const id = crypto.randomUUID();
  const other = crypto.randomUUID();
  const old = await writeSession(directory, 'old', id, 'Старое имя', new Date('2025-01-01T00:00:00Z'));
  await writeSession(directory, 'other', other, 'Другая сессия', new Date('2025-03-01T00:00:00Z'));
  const newest = await writeSession(join(root, 'sessions', 'copy'), 'new', id, 'Новое имя', new Date('2025-06-01T00:00:00Z'));

  expect(await listSessions()).toMatchObject([{ id, title: 'Новое имя' }, { id: other, title: 'Другая сессия' }]);
  await expect(deleteSession(id)).rejects.toThrow('Найдено несколько файлов с одним ID сессии');
  expect(await Bun.file(old).exists()).toBe(true);
  expect(await Bun.file(newest).exists()).toBe(true);
});

test('deletion detects a duplicate created by rewriting a cached transcript with unchanged size and mtime', async () => {
  const directory = join(root, 'sessions', 'project');
  const mtime = new Date('2025-01-01T00:00:00Z');
  await writeSession(directory, 'first', 'same', 'Первая', mtime);
  await writeSession(directory, 'second', 'copy', 'Вторая', mtime);
  expect((await listSessions()).map(item => item.id).sort()).toEqual(['copy', 'same']);

  await writeSession(directory, 'second', 'same', 'Вторая', mtime);
  await expect(deleteSession('same')).rejects.toThrow('Найдено несколько файлов с одним ID сессии');
});

test('a broken transcript is diagnosed without hiding readable history and blocks deletion', async () => {
  const directory = join(root, 'sessions', 'project');
  const mtime = new Date('2025-01-01T00:00:00Z');
  const id = crypto.randomUUID();
  const transcript = await writeSession(directory, 'good', id, 'Читаемая сессия', mtime);
  const unreadable = join(directory, 'broken.jsonl');
  await writeFile(unreadable, '{"type":"session","id":');
  const warnings = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await listSessions()).toMatchObject([{ id, title: 'Читаемая сессия' }]);
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining(unreadable), expect.stringContaining('заголовок сессии'));
    await expect(deleteSession(id)).rejects.toThrow('Не удалось полностью проверить историю сессий');
    expect(await Bun.file(transcript).exists()).toBe(true);

    const otherId = crypto.randomUUID();
    await writeSession(directory, 'broken', otherId, 'Исправлено', mtime);
    expect((await listSessions()).map(item => item.id).sort()).toEqual([id, otherId].sort());
  } finally { warnings.mockRestore(); }
});

test('listing reflects transcripts added or removed outside of Relay', async () => {
  const directory = join(root, 'sessions', 'project');
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const firstPath = await writeSession(directory, 'first', first, 'Первая', new Date('2025-01-01T00:00:00Z'));
  expect((await listSessions()).map((item) => item.id)).toEqual([first]);

  await writeSession(directory, 'second', second, 'Вторая', new Date('2025-02-01T00:00:00Z'));
  expect((await listSessions()).map((item) => item.id)).toEqual([second, first]);

  await rm(firstPath);
  expect((await listSessions()).map((item) => item.id)).toEqual([second]);
});

test('parallel listings agree and do not share cached summary objects', async () => {
  const directory = join(root, 'sessions', 'project');
  const id = crypto.randomUUID();
  await writeSession(directory, 'one', id, 'Имя сессии', new Date('2025-01-01T00:00:00Z'));

  const [first, second] = await Promise.all([listSessions(), listSessions()]);
  expect(first).toEqual(second);
  expect(first[0]).toMatchObject({ id, title: 'Имя сессии' });

  first[0].title = 'Изменено вызывающим';
  expect(second[0]?.title).toBe('Имя сессии');
  expect((await listSessions())[0]?.title).toBe('Имя сессии');
});

test('a failed scan is retried instead of being cached', async () => {
  const rootPath = join(root, 'sessions');
  await writeFile(rootPath, 'not a directory');
  await expect(listSessions()).rejects.toThrow();

  await rm(rootPath);
  const directory = join(rootPath, 'project');
  const id = crypto.randomUUID();
  await writeSession(directory, 'after-error', id, 'После ошибки', new Date('2025-01-01T00:00:00Z'));
  expect((await listSessions()).map((item) => item.id)).toEqual([id]);
});

test('поиск по журналам: без запуска OMP, вложений, мыслей и результатов инструментов, с выбором проекта', async () => {
  const { searchJournals } = await import('./sessions');
  const dir = join(root, 'sessions', 'project');
  const file = await writeSession(dir, 'first', 's1', 'Моя сессия', new Date());
  const messages = [
    {role:'user', content:'Метка в запросе'},
    {role:'assistant', content:[{type:'text',text:'Ответ с меткой'}, {type:'thinking',thinking:'невидимый'}, {type:'image',data:'невидимый'}]},
    {role:'toolResult',content:'невидимый'},
  ];
  await appendFile(file, messages.map(message=>JSON.stringify({type:'message', message})).join('\n')+'\n{"partial":');
  const before = await readFile(file);
  const result = await searchJournals(undefined,'МЕТК',0,'/work');
  expect(result).toMatchObject({total:1,scanned:1,skipped:0,rows:[{id:'s1',count:2,snippets:['Вы: Метка в запросе','Ответ: Ответ с меткой']}]});
  expect((await searchJournals(undefined,'невидимый')).rows).toHaveLength(0);
  expect((await searchJournals(undefined,'метк',0,'other')).total).toBe(0);
  expect(await readFile(file)).toEqual(before);
  await expect(searchJournals(undefined,'a',-1)).rejects.toThrow();
  for (let i=0;i<32;i++) await writeSession(dir,'other'+i,'other'+i,'chat',new Date());
  const page = await searchJournals(undefined,'метк');
  expect(page.next).toBe(32);
  expect((await searchJournals(undefined,'метк',page.next)).scanned).toBe(1);
});
