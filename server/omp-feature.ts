import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export class OmpFeatureUnavailableError extends Error {
  constructor(feature: string, cause?: unknown) {
    super(`Установленная версия OMP не поддерживает ${feature}. Обновите OMP.`, { cause });
  }
}

function incompatibleModule(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND' || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ||
    (error instanceof SyntaxError && /^Export named '.+' not found in module /.test(error.message));
}

/** Internal OMP source modules are optional, but executing a supported feature can fail for unrelated reasons. */
export function ompFeature(cli: string, feature: string) {
  const root = new URL('../', pathToFileURL(cli));

  function requireMethods(value: unknown, ...methods: string[]) {
    for (const method of methods) {
      let member = value;
      for (const key of method.split('.')) member = (member as Record<string, unknown> | undefined)?.[key];
      if (typeof member !== 'function') throw new OmpFeatureUnavailableError(feature);
    }
  }

  async function load<T>(url: URL, methods: string[]): Promise<T> {
    let module: T;
    try {
      // The selected OMP installation (and therefore the module URL) is resolved at runtime.
      module = await import(url.href) as T;
    } catch (error) {
      if (!incompatibleModule(error)) throw error;
      throw new OmpFeatureUnavailableError(feature, error);
    }
    requireMethods(module, ...methods);
    return module;
  }

  return {
    requireMethods,
    internal<T>(file: string, ...methods: string[]) {
      return load<T>(new URL(file, root), methods);
    },
    async external<T>(name: string, ...methods: string[]) {
      let entry: string;
      try {
        entry = Bun.resolveSync(name, dirname(cli));
      } catch (error) {
        if (!incompatibleModule(error)) throw error;
        throw new OmpFeatureUnavailableError(feature, error);
      }
      return load<T>(pathToFileURL(entry), methods);
    },
  };
}
