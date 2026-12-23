import { dirname, join, relative, resolve, sep } from 'node:path';
import { readFile, realpath } from 'node:fs/promises';
import { serializePathMutation } from './path-mutations';
import { ompFeature } from './omp-feature';
import { errorText, resolveLaunch } from './omp-process';
import { effectiveProfile } from './profile';
import { collectCommand } from './workspace-tools';
import type { SkillAction, SkillListData, SkillRunResult } from './types';

export const SKILL_ACTIONS: readonly SkillAction[] = ['list', 'search', 'info', 'install', 'update', 'uninstall'];
const JSON_ACTIONS: readonly SkillAction[] = ['list', 'search', 'info'];
const GLOBAL_ACTIONS: readonly SkillAction[] = ['install', 'update', 'uninstall'];
const CONFIRM_ACTIONS: readonly SkillAction[] = ['install', 'update'];
const SCOPED_NAME = /^@[a-z0-9][a-z0-9_]*\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BARE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function skillActionOf(raw: unknown): SkillAction {
  if (typeof raw === 'string' && (SKILL_ACTIONS as readonly string[]).includes(raw)) return raw as SkillAction;
  throw new Error('Укажите действие: list, search, info, install, update или uninstall.');
}

export function skillArgsOf(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 32) throw new Error('Некорректные аргументы команды.');
  const args: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('Некорректный аргумент команды.');
    const arg = item.trim();
    if (!arg || arg.length > 512 || arg.includes('\0')) throw new Error('Некорректный аргумент команды.');
    args.push(arg);
  }
  return args;
}

function validateTargets(action: SkillAction, args: string[]) {
  // OMP's skill parser accepts options after positional arguments. Only Relay
  // assembles flags; never let a user-supplied target be parsed as one.
  if (args.some(arg => arg.trimStart().startsWith('-'))) {
    throw new Error('Аргументы навыков не должны начинаться с «-».');
  }
  switch (action) {
    case 'list':
      if (args.length > 1) throw new Error('Укажите не более одного каталога.');
      break;
    case 'search':
      if (!args.length) throw new Error('Введите поисковый запрос.');
      break;
    case 'info':
    case 'install':
      if (action === 'info' && args.length !== 1) throw new Error('Укажите один навык в формате @автор/имя.');
      if (args.some(arg => {
        const version = arg.indexOf('@', 1);
        return version === -1 ? !SCOPED_NAME.test(arg)
          : version === arg.length - 1 || !SCOPED_NAME.test(arg.slice(0, version));
      })) throw new Error('Укажите навыки в формате @автор/имя или @автор/имя@версия.');
      break;
    case 'update':
      if (args.some(arg => !SCOPED_NAME.test(arg))) throw new Error('Укажите навыки в формате @автор/имя.');
      break;
    case 'uninstall':
      if (!args.length || args.some(arg => !SCOPED_NAME.test(arg) && !BARE_NAME.test(arg))) {
        throw new Error('Укажите имя навыка или @автор/имя.');
      }
  }
}

interface SkillRegistry {
  manifest: string;
  lock: string;
}

interface SkillLocations {
  global: SkillRegistry;
  project?: SkillRegistry;
  store: string;
}

async function skillLocations([bun, cli]: [string, string], cwd: string, profile?: string, globalOnly = false): Promise<SkillLocations> {
  const argv = [bun, import.meta.path, cli, effectiveProfile(profile) ?? 'default'];
  if (globalOnly) argv.push('global');
  return JSON.parse(await collectCommand(argv, cwd));
}

async function readRegistry<T>(file: string): Promise<Record<string, T>> {
  try {
    const registry: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
      throw new SyntaxError(`Некорректный реестр навыков: ${file}.`);
    }
    if (!('skills' in registry)) return {};
    const entries = registry.skills;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      throw new SyntaxError(`Некорректный список навыков: ${file}.`);
    }
    return entries as Record<string, T>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

async function uninstallIds(targets: string[], manifest: string): Promise<string[]> {
  if (targets.every(name => name.startsWith('@'))) return targets;
  const ids = Object.keys(await readRegistry<string>(manifest)).filter(id => SCOPED_NAME.test(id));
  return targets.map(name => {
    if (name.startsWith('@')) return name;
    const matches = ids.filter(id => id.endsWith('/' + name));
    if (matches.length > 1) throw new Error(`Имя навыка «${name}» неоднозначно: ${matches.join(', ')}. Укажите полный @автор/имя.`);
    if (matches.length === 0) throw new Error(`Навык «${name}» не найден в выбранном реестре: ${manifest}.`);
    return matches[0];
  });
}

/** Связываем строку обнаружения с записью активного реестра по пути пакета, а не по имени из SKILL.md. */
async function addUninstallTargets(list: SkillListData, locations: SkillLocations) {
  const store = await realpath(locations.store).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!store) return;

  for (const [source, registry] of [
    ['skillshare:project', locations.project], ['skillshare:user', locations.global],
  ] as const) {
    if (!registry) continue;
    const rows = list.skills.filter(skill => skill.source === source);
    if (!rows.length) continue;
    let entries: Record<string, { version: string }>;
    try {
      entries = await readRegistry<{ version: string }>(registry.lock);
    } catch (error) {
      // Само обнаружение OMP уже сообщает об ошибках чтения lock-файла.
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    for (const skill of rows) {
      const discoveredPath = resolve(skill.filePath);
      const canonicalPath = await realpath(discoveredPath).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      const path = canonicalPath ?? join(store, relative(resolve(locations.store), discoveredPath));
      const parts: string[] = relative(store, path).split(sep);
      if (parts.length !== 4 || parts[3] !== 'SKILL.md') continue;
      const id = `${parts[0]}/${parts[1]}`;
      if (!SCOPED_NAME.test(id) || !Object.hasOwn(entries, id) || entries[id]?.version !== parts[2]) continue;
      skill.uninstallId = id;
      skill.global = source === 'skillshare:user';
    }
  }
}

/** Запускает `omp skill` с машинным выводом для чтения и без подтверждения в TTY при установке. */
export async function runSkillCommand(opts: {
  action: SkillAction;
  args?: string[];
  global?: boolean;
  profile?: string;
  cwd: string;
}): Promise<SkillRunResult> {
  const { action, cwd, profile } = opts;
  const targets = opts.args ?? [];
  validateTargets(action, targets);
  const launch = resolveLaunch();
  const global = opts.global === true;
  if (GLOBAL_ACTIONS.includes(action)) {
    const locations = await skillLocations(launch, cwd, profile, global);
    const registry = global ? locations.global : locations.project;
    if (!registry) throw new Error('В этой папке нет реестра проекта. Для реестра профиля выберите «Глобально».');
    return serializePathMutation(registry.manifest, async () => {
      const args = action === 'uninstall' ? await uninstallIds(targets, registry.manifest) : targets;
      return runSkillCli(launch, cwd, profile, action, args, global);
    });
  }
  const result = await runSkillCli(launch, cwd, profile, action, targets, false);
  if (action === 'list' && result.code === 0) {
    const list = result.data as SkillListData | undefined;
    if (Array.isArray(list?.skills) && list.skills.some(skill => skill.source === 'skillshare:project' || skill.source === 'skillshare:user')) {
      await addUninstallTargets(list, await skillLocations(launch, resolve(cwd, targets[0] ?? '.'), profile));
    }
  }
  return result;
}

async function runSkillCli(launch: [string, string], cwd: string, profile: string | undefined,
  action: SkillAction, targets: string[], global: boolean): Promise<SkillRunResult> {
  const argv: string[] = [...launch];
  if (profile) argv.push('--profile', profile);
  argv.push('skill', action, ...targets);
  if (global) argv.push('-g');
  if (CONFIRM_ACTIONS.includes(action)) argv.push('-y');
  if (JSON_ACTIONS.includes(action)) argv.push('--json');
  const child = Bun.spawn(argv, { cwd, windowsHide: true, stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => child.kill(), 120_000);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const code = await child.exited;
    let data: unknown;
    if (JSON_ACTIONS.includes(action) && stdout.trim()) {
      try { data = JSON.parse(stdout); } catch { /* вывод не JSON — оставим текст как есть */ }
    }
    return { code, stdout, stderr, data };
  } finally {
    // Даже при ошибке чтения вывода держим очередь до завершения процесса.
    await child.exited;
    clearTimeout(timer);
  }
}

if (import.meta.main) {
  // OMP хранит профиль в переменных модуля; разрешаем пути вне процесса Relay.
  const [, , cli, profile, mode] = process.argv;
  try {
    const { internal, external } = ompFeature(cli, 'реестр навыков Skillshare');
    const { setProfile } = await external<{ setProfile(profile: string | undefined): void }>('@oh-my-pi/pi-utils/dirs', 'setProfile');
    setProfile(profile === 'default' ? undefined : profile);
    const manifest = await internal<{
      getGlobalSkillsInstallPaths(): SkillRegistry;
      getSkillshareStoreDir(): string;
    }>('src/skillshare/manifest.ts', 'getGlobalSkillsInstallPaths', 'getSkillshareStoreDir');
    const locations: SkillLocations = { global: manifest.getGlobalSkillsInstallPaths(), store: manifest.getSkillshareStoreDir() };
    if (mode !== 'global') {
      const { resolveOrDefaultProjectRegistryPath } = await internal<{
        resolveOrDefaultProjectRegistryPath(cwd: string): Promise<string | undefined>;
      }>('src/discovery/helpers.ts', 'resolveOrDefaultProjectRegistryPath');
      const plugins = await resolveOrDefaultProjectRegistryPath(process.cwd());
      if (plugins) {
        const dir = dirname(dirname(plugins));
        locations.project = { manifest: join(dir, 'skills.json'), lock: join(dir, 'skills.lock.json') };
      }
    }
    console.log(JSON.stringify(locations));
  } catch (error) {
    console.error(errorText(error));
    process.exitCode = 1;
  }
}