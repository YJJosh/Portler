import os from 'node:os';
import path from 'node:path';

/** `~/.portler`, or PORTLER_GLOBAL_DIR (tests set it to isolate the registry). */
export function globalPortlerDir(): string {
  const override = process.env.PORTLER_GLOBAL_DIR;
  if (override && override.trim() !== '') {
    // Relative, it would name another folder in every project: each would get its own registry.
    if (!path.isAbsolute(override)) throw new Error(`PORTLER_GLOBAL_DIR must be an absolute path, not "${override}" (here that is ${path.resolve(override)})`);
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.portler');
}

/** Every entry Portler writes in the global folder; a project's `.portler` holding one of them is a global folder. */
export const GLOBAL_ENTRIES = [
  'ports.json', 'ports.lock', 'secrets', 'runtimes', 'config.yml', 'copies', 'paused', 'volume-locks', 'update-check.json', 'runs', 'projects', 'interactive',
] as const;

/** The one way to name a path in the global folder: a new entry has to be added to GLOBAL_ENTRIES first. */
export function globalStatePath(entry: (typeof GLOBAL_ENTRIES)[number], ...rest: string[]): string {
  return path.join(globalPortlerDir(), entry, ...rest);
}

export function registryPath(): string {
  return globalStatePath('ports.json');
}

export function registryLockDir(): string {
  return globalStatePath('ports.lock');
}
