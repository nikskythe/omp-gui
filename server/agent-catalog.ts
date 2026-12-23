import { ompFeature } from './omp-feature';
import { resolveLaunch } from './omp-process';
import type { AgentDefinition, Model } from './types';

interface NativeSettings {
  getModelRole(role: string): string | undefined;
  extensionsSourceLevel(): 'user' | 'project';
}

interface Setting<T> {
  get(settings: NativeSettings): T;
  pinDefault(settings: NativeSettings): void;
}

type Patterns = string | string[];
type OmpDefinition = Pick<AgentDefinition, 'name' | 'description' | 'source' | 'tools'> & {
  model?: Patterns;
  thinkingLevel?: string;
  prewalk?: boolean | string;
  advisor?: boolean | string;
};

export async function loadAgentCatalog(cwd: string, agentDir: string, models: Model[] = [], activeModel?: Model): Promise<AgentDefinition[]> {
  const [, cli] = resolveLaunch();
  const { internal: load, requireMethods } = ompFeature(cli, 'каталог агентов');
  const [
    { Settings }, { discoverAgents },
    { cfgTaskAgentModelOverrides, cfgTaskAgentPrewalk, cfgTaskAgentAdvisor, cfgTaskDisabledAgents, cfgTaskPrewalk },
    { cfgExtensions }, resolver, prewalks,
  ] = await Promise.all([
    load<{ Settings: { loadReadOnly(input: { cwd: string; agentDir: string }): Promise<NativeSettings> } }>('src/config/settings.ts', 'Settings.loadReadOnly'),
    load<{ discoverAgents(cwd: string, home: undefined, roots: Record<string, unknown>): Promise<{ agents: OmpDefinition[] }> }>(
      'src/task/discovery.ts', 'discoverAgents',
    ),
    load<{
      cfgTaskAgentModelOverrides: Setting<Record<string, Patterns>>;
      cfgTaskAgentPrewalk: Setting<Record<string, string>>;
      cfgTaskAgentAdvisor: Setting<Record<string, string>>;
      cfgTaskDisabledAgents: Setting<string[]>;
      cfgTaskPrewalk: Setting<boolean>;
    }>('src/task/settings.ts',
      'cfgTaskAgentModelOverrides.get', 'cfgTaskAgentModelOverrides.pinDefault', 'cfgTaskAgentPrewalk.get', 'cfgTaskAgentPrewalk.pinDefault',
      'cfgTaskAgentAdvisor.get', 'cfgTaskAgentAdvisor.pinDefault', 'cfgTaskDisabledAgents.get', 'cfgTaskDisabledAgents.pinDefault', 'cfgTaskPrewalk.get',
    ),
    load<{ cfgExtensions: Setting<string[]> }>('src/extensibility/settings.ts', 'cfgExtensions.get'),
    load<{
      resolveAgentModelPatterns(input: {
        settingsOverride?: Patterns;
        agentModel?: Patterns;
        settings: NativeSettings;
        activeModelPattern?: string;
        fallbackModelPattern?: string;
      }): string[];
      resolveModelOverride(patterns: string[], registry: { getAvailable(): Model[] }, settings: NativeSettings): {
        model?: Model; thinkingLevel?: string; explicitThinkingLevel?: boolean;
      };
      resolveAgentPrewalkPattern(input: { settingsOverride?: string; agentPrewalk?: boolean | string }): string | undefined;
      resolveAgentAdvisorSelection(input: {
        settingsOverride?: string;
        agentAdvisor?: boolean | string;
      }): { model?: string } | undefined;
    }>('src/config/model-resolver.ts', 'resolveAgentModelPatterns', 'resolveModelOverride', 'resolveAgentPrewalkPattern', 'resolveAgentAdvisorSelection'),
    load<{ resolveAgentPrewalkDefault(agent: OmpDefinition, taskPrewalk: boolean): boolean | string | undefined }>(
      'src/task/prewalk.ts', 'resolveAgentPrewalkDefault',
    ),
  ]);
  const settings = await Settings.loadReadOnly({ cwd, agentDir });
  requireMethods(settings, 'getModelRole', 'extensionsSourceLevel');
  // Match the defaults OMP's RPC host applies when the operator did not configure a setting.
  cfgTaskAgentModelOverrides.pinDefault(settings);
  cfgTaskDisabledAgents.pinDefault(settings);
  cfgTaskAgentPrewalk.pinDefault(settings);
  cfgTaskAgentAdvisor.pinDefault(settings);
  const { agents } = await discoverAgents(cwd, undefined, {
    explicit: [], mode: 'merge', configured: cfgExtensions.get(settings), configuredLevel: settings.extensionsSourceLevel(),
  });
  const overrides = cfgTaskAgentModelOverrides.get(settings);
  const prewalkOverrides = cfgTaskAgentPrewalk.get(settings);
  const advisorOverrides = cfgTaskAgentAdvisor.get(settings);
  const taskPrewalk = cfgTaskPrewalk.get(settings);
  const disabled = new Set(cfgTaskDisabledAgents.get(settings));
  const activeModelPattern = activeModel && activeModel.provider + '/' + activeModel.id;
  const fallbackModelPattern = settings.getModelRole('default');
  const registry = { getAvailable: () => models };
  return agents.map(agent => {
    const { name, description, source, model, thinkingLevel, tools } = agent;
    const configured = Object.hasOwn(overrides, name) ? overrides[name] : undefined;
    const patterns = resolver.resolveAgentModelPatterns({
      settingsOverride: configured,
      agentModel: model, settings, activeModelPattern, fallbackModelPattern,
    });
    const resolved = models.length ? resolver.resolveModelOverride(patterns, registry, settings) : undefined;
    const overrideModel = (Array.isArray(configured) ? configured.join(',') : configured ?? '').trim() || undefined;
    const overridePrewalk = prewalkOverrides[name]?.trim() || undefined;
    const overrideAdvisor = advisorOverrides[name]?.trim() || undefined;
    const advisor = resolver.resolveAgentAdvisorSelection({ settingsOverride: overrideAdvisor, agentAdvisor: agent.advisor });
    return {
      name, description, source, tools, patterns, disabled: disabled.has(name),
      model: resolved?.model && resolved.model.provider + '/' + resolved.model.id,
      thinkingLevel: resolved?.explicitThinkingLevel ? resolved.thinkingLevel : thinkingLevel,
      overrideModel,
      overridePrewalk,
      overrideAdvisor,
      prewalk: resolver.resolveAgentPrewalkPattern({
        settingsOverride: overridePrewalk,
        agentPrewalk: prewalks.resolveAgentPrewalkDefault(agent, taskPrewalk),
      }),
      advisor: advisor ? advisor.model ?? '@advisor' : undefined,
    };
  });
}
