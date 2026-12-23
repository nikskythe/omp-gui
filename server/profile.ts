import { mkdir, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { profileOf } from './launch-options';
import { isCodexProfile } from './types';

function profileRoot() {
  return join(homedir(), process.env.PI_CONFIG_DIR || '.omp');
}

export async function reserveCodexProfile() {
  if (process.env.OMP_AUTH_BROKER_URL) {
    throw new Error('Включён общий брокер OMP. Изолированный вход Codex недоступен.');
  }
  const profiles = join(profileRoot(), 'profiles');
  await mkdir(profiles, { recursive: true });
  const name = 'relay-codex-' + crypto.randomUUID().slice(-12);
  // No reuse, including on collisions with an existing directory or junction.
  await mkdir(join(profiles, name));
  return name;
}

export async function codexProfiles(): Promise<string[]> {
  try {
    const entries = await readdir(join(profileRoot(), 'profiles'), { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() && isCodexProfile(entry.name) &&
        await Bun.file(join(profileRoot(), 'profiles', entry.name, '.relay-codex')).exists()) names.push(entry.name);
    }
    return names.sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function effectiveProfile(requested?: string) {
  const name = profileOf(requested || (process.env.OMP_PROFILE ?? process.env.PI_PROFILE)?.trim());
  return name === 'default' ? undefined : name;
}

export function agentDirectory(requested?: string) {
  const name = effectiveProfile(requested);
  const root = profileRoot();
  const named = (profile: string) => join(root, 'profiles', profile, 'agent');
  if (name) return named(name);
  const override = process.env.PI_CODING_AGENT_DIR;
  if (override) {
    const inherited = [process.env.OMP_PROFILE, process.env.PI_PROFILE].some(value => {
      const profile = value?.trim();
      return profile && profile !== 'default' && resolve(override) === named(profile);
    });
    if (!inherited) return resolve(override);
  }
  return join(root, 'agent');
}
