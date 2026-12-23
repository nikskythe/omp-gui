import type { ChatLaunchOptions } from './types';

export function profileOf(raw: unknown): string | undefined {
  if (raw === undefined || raw === '') return;
  if (typeof raw !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(raw) || raw.endsWith('.') ||
    /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(raw)) throw new Error('Недопустимое имя профиля OMP.');
  return raw;
}

export function launchOptionsOf(raw: unknown): ChatLaunchOptions {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object') throw new Error('Некорректные параметры запуска OMP.');
  const { profile, tools, config, appendSystemPrompt, noExtensions, maxCost } = raw as Record<string, unknown>;
  if (maxCost !== undefined && (typeof maxCost !== 'number' || !Number.isFinite(maxCost) || maxCost < 0.01 || maxCost > 100000)) {
    throw new Error('Лимит стоимости: от 0,01 до 100 000 USD.');
  }
  if ((tools !== undefined && tools !== 'none' && (!Array.isArray(tools) || !tools.length || tools.some(tool => typeof tool !== 'string' || !/^[\w.:-]+$/.test(tool)))) ||
    (config !== undefined && (!Array.isArray(config) || config.some(file => typeof file !== 'string' || !file.trim() || file.includes('\0') || file.startsWith('-')))) ||
    (appendSystemPrompt !== undefined && (typeof appendSystemPrompt !== 'string' || appendSystemPrompt.includes('\0'))) ||
    (noExtensions !== undefined && typeof noExtensions !== 'boolean')) throw new Error('Некорректные параметры запуска OMP.');
  return { profile: profileOf(profile), tools, config, appendSystemPrompt, noExtensions, maxCost } as ChatLaunchOptions;
}

export function launchArgs(options: ChatLaunchOptions): string[] {
  const args = options.profile ? ['--profile', options.profile] : [];
  appendLaunchArgs(args, options);
  return args;
}

function appendLaunchArgs(args: string[], options: ChatLaunchOptions) {
  if (options.maxCost !== undefined) args.push('--max-cost', String(options.maxCost));
  if (options.tools === 'none') args.push('--no-tools');
  else if (options.tools?.length) args.push('--tools', options.tools.join(','));
  for (const file of options.config ?? []) args.push('--config', file);
  if (options.appendSystemPrompt) args.push('--append-system-prompt', options.appendSystemPrompt);
  if (options.noExtensions) args.push('--no-extensions');
}

export function sameLaunch(a: ChatLaunchOptions, b: ChatLaunchOptions): boolean {
  const left: string[] = [];
  const right: string[] = [];
  appendLaunchArgs(left, a);
  appendLaunchArgs(right, b);
  return left.length === right.length && left.every((arg, index) => arg === right[index]);
}
