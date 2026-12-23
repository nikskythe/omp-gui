import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSkillCommand, skillArgsOf } from './skills';
import type { SkillAction } from './types';

async function withSkillFixture(run: (cwd: string) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), 'relay-skills-'));
  const env = {
    OMP_CLI: join(cwd, 'dist', 'cli.js'), OMP_BUN: process.execPath, OMP_PROFILE: 'default',
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, env);
    await Bun.write(join(cwd, 'node_modules/@oh-my-pi/pi-utils/dirs.js'), `
      export const setProfile = profile => { globalThis.testProfile = profile ?? 'default'; };
    `);
    await Bun.write(join(cwd, 'src/skillshare/manifest.ts'), `
      import { join } from 'node:path';
      export function getGlobalSkillsInstallPaths() {
        const dir = join(import.meta.dir, '../..', globalThis.testProfile);
        return { manifest: join(dir, 'skills.json'), lock: join(dir, 'skills.lock.json') };
      }
      export const getSkillshareStoreDir = () => join(import.meta.dir, '../../store');
    `);
    await Bun.write(join(cwd, 'src/discovery/helpers.ts'), `
      import { existsSync } from 'node:fs';
      import { dirname, join } from 'node:path';
      export async function resolveOrDefaultProjectRegistryPath(cwd) {
        let root = cwd;
        while (root !== dirname(root) && !existsSync(join(root, '.omp'))) root = dirname(root);
        if (!existsSync(join(root, '.omp'))) root = cwd;
        return join(root, '.omp', 'plugins', 'installed_plugins.json');
      }
    `);
    await Bun.write(env.OMP_CLI, `
      import { dirname, join } from 'node:path';
      import { getGlobalSkillsInstallPaths } from '../src/skillshare/manifest.ts';
      import { resolveOrDefaultProjectRegistryPath } from '../src/discovery/helpers.ts';
      const argv = process.argv.slice(2);
      const args = argv[0] === '--profile' ? argv.slice(2) : argv;
      globalThis.testProfile = argv[0] === '--profile' ? argv[1] : 'default';
      const [, action, ...targets] = args;
      const root = dirname(import.meta.dir);
      const result = Bun.file(join(root, 'discovered.json'));
      if (action === 'list' && await result.exists()) {
        console.log(await result.text());
      } else {
        const registry = targets.includes('-g')
          ? getGlobalSkillsInstallPaths().manifest
          : join(dirname(dirname(await resolveOrDefaultProjectRegistryPath(process.cwd()))), 'skills.json');
        const file = Bun.file(registry);
        if (['install', 'update', 'uninstall'].includes(action) && await file.exists()) {
          const snapshot = await file.json();
          for (const id of targets.filter(target => target.startsWith('@'))) {
            if (action === 'uninstall') delete snapshot.skills[id];
            if (action === 'install') snapshot.skills[id] = '^1.0.0';
            if (action === 'update') snapshot.skills[id] = '^2.0.0';
          }
          await Bun.write(registry, JSON.stringify(snapshot));
        }
        console.log(JSON.stringify(argv));
      }
    `);
    await run(cwd);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(cwd, { force: true, recursive: true, maxRetries: 3 });
  }
}

test('точный идентификатор навыка остаётся позиционным, флаги добавляет только Relay', () =>
  withSkillFixture(async cwd => {
    const name = '@example/pdf-tools';
    const install = await runSkillCommand({ action: 'install', args: skillArgsOf([` ${name}@^1.2 `]), global: true, cwd });
    expect(install.code).toBe(0);
    expect(JSON.parse(install.stdout)).toEqual(['skill', 'install', name + '@^1.2', '-g', '-y']);
    const uninstall = await runSkillCommand({ action: 'uninstall', args: skillArgsOf([name]), cwd });
    expect(uninstall.code).toBe(0);
    expect(JSON.parse(uninstall.stdout)).toEqual(['skill', 'uninstall', name]);
    const scoped = await runSkillCommand({ action: 'list', profile: 'review', cwd });
    expect(JSON.parse(scoped.stdout)).toEqual(['--profile', 'review', 'skill', 'list', '--json']);

    for (const [action, args] of [
      ['install', [name, '-g']], ['update', ['--help']], ['uninstall', [' -- ']],
      ['info', ['--json']], ['search', ['some term', '--help']], ['list', ['--json']],
    ] as [SkillAction, string[]][]) {
      await expect(runSkillCommand({ action, args: skillArgsOf(args), cwd })).rejects.toThrow('не должны начинаться с «-»');
    }
  }));

test('короткое имя разрешается только однозначно и только в активном реестре', () =>
  withSkillFixture(async cwd => {
    const parent = join(cwd, '.omp', 'skills.json');
    const nested = join(cwd, 'nested');
    const selected = join(nested, '.omp', 'skills.json');
    const alice = '@alice/pdf-tools';
    const bobby = '@bobby/pdf-tools';
    await Bun.write(parent, JSON.stringify({ skills: { '@alice/parent-only': '*' } }));
    await Bun.write(selected, JSON.stringify({ skills: { [alice]: '*', [bobby]: '*' } }));
    const uninstall = (name: string) => runSkillCommand({ action: 'uninstall', args: [name], cwd: nested });
    await expect(uninstall('pdf-tools')).rejects.toThrow('неоднозначно');
    await expect(uninstall('parent-only')).rejects.toThrow('не найден в выбранном реестре');
    expect((await uninstall(bobby)).code).toBe(0);
    expect(await Bun.file(selected).json()).toEqual({ skills: { [alice]: '*' } });
    expect((await uninstall('pdf-tools')).code).toBe(0);
    expect(await Bun.file(selected).json()).toEqual({ skills: {} });
    expect(await Bun.file(parent).json()).toEqual({ skills: { '@alice/parent-only': '*' } });
  }));

test('строка навыка получает идентификатор пакета и область его установки, а не имя из SKILL.md', () =>
  withSkillFixture(async cwd => {
    const project = '@alice/pdf-tools';
    const global = '@bobby/pdf-tools';
    const ancestor = '@carol/parent-only';
    const version = '1.0.0';
    const child = join(cwd, 'project');
    await Bun.write(join(child, '.omp', 'skills.lock.json'), JSON.stringify({ skills: { [project]: { version } } }));
    await Bun.write(join(cwd, 'review', 'skills.lock.json'), JSON.stringify({ skills: { [global]: { version } } }));
    await Bun.write(join(cwd, '.omp', 'skills.lock.json'), JSON.stringify({ skills: { [ancestor]: { version } } }));
    await mkdir(join(cwd, 'store'));
    const row = (id: string, source: string) => ({
      name: 'pdf-tools', description: '', hide: false, source,
      filePath: join(cwd, 'store', id, version, 'SKILL.md'),
      baseDir: join(cwd, 'store', id, version),
    });
    await Bun.write(join(cwd, 'discovered.json'), JSON.stringify({
      skills: [row(project, 'skillshare:project'), row(global, 'skillshare:user'),
        row(ancestor, 'skillshare:project'), row(project, 'native:project')],
      warnings: [],
    }));

    const result = await runSkillCommand({ action: 'list', args: [child], profile: 'review', cwd });
    expect(result.data).toEqual({ skills: [
      { ...row(project, 'skillshare:project'), uninstallId: project, global: false },
      { ...row(global, 'skillshare:user'), uninstallId: global, global: true },
      row(ancestor, 'skillshare:project'),
      row(project, 'native:project'),
    ], warnings: [] });
  }));

test('установка, обновление и удаление из разных папок сохраняют все изменения общего реестра', () =>
  withSkillFixture(async cwd => {
    const left = join(cwd, 'left');
    const right = join(cwd, 'right');
    const file = join(cwd, '.omp', 'skills.json');
    const removed = '@alice/pdf-tools';
    const updated = '@bobby/other';
    const installed = '@carol/new-skill';
    await Promise.all([
      mkdir(left), mkdir(right),
      Bun.write(file, JSON.stringify({ skills: { [removed]: '*', [updated]: '*' } })),
    ]);
    const results = await Promise.all([
      runSkillCommand({ action: 'uninstall', args: ['pdf-tools'], cwd: left }),
      runSkillCommand({ action: 'update', args: [updated], profile: 'review', cwd: right }),
      runSkillCommand({ action: 'install', args: [installed], cwd }),
    ]);
    expect(results.map(result => result.code)).toEqual([0, 0, 0]);
    expect(await Bun.file(file).json()).toEqual({ skills: { [updated]: '^2.0.0', [installed]: '^1.0.0' } });
  }));
