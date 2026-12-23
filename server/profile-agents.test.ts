import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { profileAgents } from './profile-agents';
import { agentDirectory } from './profile';

const stateFile = (root: string, directory: string) => join(root, Bun.hash(directory).toString() + '.json');

async function withProfileFixture(run: (cwd: string) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), 'relay-agent-profiles-'));
  const env = {
    OMP_CLI: join(cwd, 'dist', 'cli.js'), OMP_BUN: process.execPath, OMP_PROFILE: 'parent',
    HOME: cwd, USERPROFILE: cwd, PI_CONFIG_DIR: '.omp',
    PI_CODING_AGENT_DIR: join(cwd, 'agent'), RELAY_AGENT_FIXTURE: cwd,
  };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, env);
    await Bun.write(env.OMP_CLI, '');
    await Bun.write(join(cwd, 'node_modules/@oh-my-pi/pi-utils/dirs.js'), `
      export const setProfile = profile => { globalThis.selectedProfile = profile ?? 'default' };
    `);
    await Bun.write(join(cwd, 'src/config/settings.ts'), `
      import { join } from 'node:path';
      function fileFor(agentDir) {
        return Bun.file(join(process.env.RELAY_AGENT_FIXTURE, Bun.hash(agentDir).toString() + '.json'));
      }
      async function read(file) {
        return await file.exists() ? await file.json() : { task: {} };
      }
      export const Settings = {
        async loadIsolated({ agentDir }) {
          const file = fileFor(agentDir);
          const data = await read(file);
          return {
            data,
            async flush() {
              if (data.task.agentModelOverrides?.conflict === 'discard') {
                const external = await read(file);
                external.task.agentModelOverrides ??= {};
                external.task.agentModelOverrides.conflict = 'other/model';
                await Bun.write(file, JSON.stringify(external));
              } else {
                data.writer = { profile: globalThis.selectedProfile ?? 'default', directory: agentDir };
                await Bun.write(file, JSON.stringify(data));
              }
            }
          };
        },
        async loadReadOnly({ agentDir }) {
          const disk = await read(fileFor(agentDir));
          return { getPersistedGlobalSettings: () => disk };
        },
      };
    `);
    await Bun.write(join(cwd, 'src/task/settings.ts'), `
      function record(id) {
        return {
          segments: ['task', id],
          setEntry(settings, key, value) {
            const values = settings.data.task[id] ??= {};
            if (value === undefined) delete values[key]; else values[key] = value;
          },
        };
      }
      export const cfgTaskAgentModelOverrides = record('agentModelOverrides');
      export const cfgTaskAgentPrewalk = record('agentPrewalk');
      export const cfgTaskAgentAdvisor = record('agentAdvisor');
      export const cfgTaskDisabledAgents = {
        segments: ['task', 'disabledAgents'],
        setMember(settings, key, { member }) {
          const items = new Set(settings.data.task.disabledAgents ?? []);
          if (member) items.add(key); else items.delete(key);
          settings.data.task.disabledAgents = [...items];
        },
      };
    `);
    await run(cwd);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(cwd, { force: true, recursive: true, maxRetries: 3 });
  }
}

test('параллельные изменения разных профилей не переключают профиль процесса Relay', () =>
  withProfileFixture(async cwd => {
    await Promise.all(['default', 'review'].map(async name => {
      const directory = agentDirectory(name);
      await profileAgents(cwd, name, { name, changes: { model: 'local/' + name } });
      expect(await Bun.file(stateFile(cwd, directory)).json()).toEqual({
        task: { agentModelOverrides: { [name]: 'local/' + name } },
        writer: { profile: name, directory },
      });
    }));
    expect(process.env.OMP_PROFILE).toBe('parent');
    expect(process.env.PI_CODING_AGENT_DIR).toBe(join(cwd, 'agent'));
  }));

test('параллельные правки одного профиля и одного агента сохраняют только переданные поля', () =>
  withProfileFixture(async cwd => {
    process.env.OMP_PROFILE = 'default';
    const directory = agentDirectory();
    const otherWorkspace = join(cwd, 'other');
    await mkdir(otherWorkspace);
    const file = stateFile(cwd, directory);
    await Bun.write(file, JSON.stringify({
      task: { disabledAgents: ['old'], agentAdvisor: { same: 'old/model', untouched: 'keep/model' } },
    }));
    await Promise.all([
      profileAgents(cwd, undefined, { name: 'same', changes: { model: 'local/new', disabled: true } }),
      profileAgents(otherWorkspace, undefined, { name: 'same', changes: { advisor: null } }),
      profileAgents(otherWorkspace, 'default', { name: 'another', changes: { prewalk: 'on', disabled: true } }),
    ]);
    await profileAgents(cwd, undefined, { name: 'old', changes: { disabled: false } });
    const data = await Bun.file(file).json();
    expect(data.task.disabledAgents.sort()).toEqual(['another', 'same']);
    expect(data.task.agentAdvisor).toEqual({ untouched: 'keep/model' });
    expect(data.task.agentModelOverrides).toEqual({ same: 'local/new' });
    expect(data.task.agentPrewalk).toEqual({ another: 'on' });
  }));

test('внешний конфликт после успешного flush возвращает ошибку, а не подтверждение сохранения', () =>
  withProfileFixture(async cwd => {
    const directory = agentDirectory('default');
    await expect(profileAgents(cwd, 'default', { name: 'conflict', changes: { model: 'discard' } }))
      .rejects.toThrow('Не удалось сохранить настройку «task.agentModelOverrides»');
    await profileAgents(cwd, 'default', { name: 'other', changes: { advisor: 'on' } });
    const data = await Bun.file(stateFile(cwd, directory)).json();
    expect(data.task).toEqual({ agentModelOverrides: { conflict: 'other/model' }, agentAdvisor: { other: 'on' } });
  }));
