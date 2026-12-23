import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { updateAgentSettings, type AgentChanges } from './agent-settings';
import { loadAgentCatalog } from './agent-catalog';
import type { AgentDefinition, Model } from './types';
import { agentDirectory, effectiveProfile } from './profile';
import { collectCommand } from './workspace-tools';
import { errorText, resolveLaunch } from './omp-process';
import { ompFeature } from './omp-feature';
import { serializePathMutation } from './path-mutations';

type AgentRequest = { name: string; changes: AgentChanges } | { models?: Model[]; activeModel?: Model };

async function execute(cwd: string, agentDir: string, request: AgentRequest) {
  if ('changes' in request) {
    await updateAgentSettings(cwd, agentDir, request.name, request.changes);
    return [];
  }
  return loadAgentCatalog(cwd, agentDir, request.models, request.activeModel);
}

async function settingsPath(agentDir: string) {
  const preferred = join(agentDir, 'config.yml');
  for (const file of [preferred, join(agentDir, 'config.yaml')]) {
    try {
      await stat(file);
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return preferred;
}

/** OMP caches its profile in module globals. Never switch that singleton under another chat. */
export async function profileAgents(cwd: string, profile: string | undefined, request: AgentRequest): Promise<AgentDefinition[]> {
  const name = effectiveProfile(profile);
  const directory = agentDirectory(profile);
  const run = async (): Promise<AgentDefinition[]> => {
    if (!profile && !name) return execute(cwd, directory, request);
    const [bun, cli] = resolveLaunch();
    const result = await collectCommand([bun, import.meta.path, name ?? 'default', directory, cli], cwd, JSON.stringify(request));
    return JSON.parse(result);
  };
  // Очередь в Relay охватывает также чтение и запись в дочерних процессах профилей.
  if ('changes' in request) return serializePathMutation(await settingsPath(directory), run);
  return run();
}

if (import.meta.main) {
  const [, , profile, directory, cli] = process.argv;
  Object.assign(process.env, { OMP_PROFILE: profile, PI_PROFILE: profile, PI_CODING_AGENT_DIR: directory, OMP_CLI: cli });
  try {
    const { setProfile } = await ompFeature(cli, 'выбор профиля агентов')
      .external<{ setProfile(profile?: string): void }>('@oh-my-pi/pi-utils/dirs', 'setProfile');
    setProfile(profile === 'default' ? undefined : profile);
    const request = await Bun.stdin.json() as AgentRequest;
    console.log(JSON.stringify(await execute(process.cwd(), directory, request)));
  } catch (error) {
    console.error(errorText(error));
    process.exitCode = 1;
  }
}
