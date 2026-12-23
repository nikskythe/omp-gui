import { resolve } from 'node:path';
import { ompFeature } from './omp-feature';
import { resolveLaunch } from './omp-process';

interface WritableSettings {
  flush(): Promise<void>;
}

interface NativeSetting {
  readonly segments: readonly string[];
}

interface RecordSetting extends NativeSetting {
  setEntry(scope: WritableSettings, key: string, value: string | undefined): void;
}

interface ListSetting extends NativeSetting {
  setMember(scope: WritableSettings, item: string, options: { member: boolean }): void;
}

interface ReadOnlySettings {
  getPersistedGlobalSettings(): Record<string, unknown> | undefined;
}

interface SettingsInput {
  cwd: string;
  agentDir: string;
}

function persistedValue(root: unknown, segments: readonly string[], entry?: string): unknown {
  let value = root;
  for (const segment of segments) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  if (entry === undefined) return value;
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, entry)) return undefined;
  return (value as Record<string, unknown>)[entry];
}

/** `null` удаляет значение; отсутствующее поле оставляет его без изменений. */
export interface AgentChanges {
  model?: string | null;
  prewalk?: string | null;
  advisor?: string | null;
  disabled?: boolean;
}

/** Записывает только переданные параметры и проверяет сохранённый слой профиля. */
export async function updateAgentSettings(cwd: string, agentDir: string, name: string, changes: AgentChanges): Promise<void> {
  if (changes.model === undefined && changes.prewalk === undefined && changes.advisor === undefined && changes.disabled === undefined) return;
  const [, cli] = resolveLaunch();
  const { internal: load, requireMethods } = ompFeature(cli, 'настройки агентов');
  const [{ Settings }, { cfgTaskAgentModelOverrides, cfgTaskAgentPrewalk, cfgTaskAgentAdvisor, cfgTaskDisabledAgents }] =
    await Promise.all([
      load<{ Settings: {
        loadIsolated(input: SettingsInput): Promise<WritableSettings>;
        loadReadOnly(input: SettingsInput): Promise<ReadOnlySettings>;
      } }>('src/config/settings.ts', 'Settings.loadIsolated', 'Settings.loadReadOnly'),
      load<{
        cfgTaskAgentModelOverrides: RecordSetting;
        cfgTaskAgentPrewalk: RecordSetting;
        cfgTaskAgentAdvisor: RecordSetting;
        cfgTaskDisabledAgents: ListSetting;
      }>('src/task/settings.ts', 'cfgTaskAgentModelOverrides.setEntry', 'cfgTaskAgentPrewalk.setEntry', 'cfgTaskAgentAdvisor.setEntry', 'cfgTaskDisabledAgents.setMember'),
    ]);
  const input = { cwd: resolve(cwd), agentDir };
  const settings = await Settings.loadIsolated(input);
  requireMethods(settings, 'flush');
  const records = [
    [cfgTaskAgentModelOverrides, changes.model],
    [cfgTaskAgentPrewalk, changes.prewalk],
    [cfgTaskAgentAdvisor, changes.advisor],
  ] as const;
  for (const [setting, value] of records) {
    if (value !== undefined) setting.setEntry(settings, name, value ?? undefined);
  }
  if (changes.disabled !== undefined) cfgTaskDisabledAgents.setMember(settings, name, { member: changes.disabled });
  await settings.flush();

  // OMP может пропустить конфликтующую правку и успешно завершить flush().
  // Проектные настройки не должны ни скрывать ошибку, ни давать ложную ошибку.
  const reread = await Settings.loadReadOnly(input);
  requireMethods(reread, 'getPersistedGlobalSettings');
  const persisted = reread.getPersistedGlobalSettings();
  const unsaved = records.find(([setting, value]) => value !== undefined &&
    persistedValue(persisted, setting.segments, name) !== (value ?? undefined))?.[0];
  const disabled = changes.disabled === undefined ? undefined : persistedValue(persisted, cfgTaskDisabledAgents.segments);
  const mismatch = unsaved ?? (changes.disabled !== undefined &&
    (Array.isArray(disabled) && disabled.includes(name)) !== changes.disabled ? cfgTaskDisabledAgents : undefined);
  if (mismatch) {
    throw new Error(`Не удалось сохранить настройку «${mismatch.segments.join('.')}» для агента «${name}». Обновите каталог и повторите изменение.`);
  }
}