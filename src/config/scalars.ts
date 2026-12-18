import { isObject as isObjectGuard } from '../util/guards.ts';
import type { UnknownMap } from '../types/index.ts';

export { isObject } from '../util/guards.ts';

export function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  return value;
}

export function optionalBoolean(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${name} must be true or false`);
  return value;
}

/** How an error names a YAML value: `the text "5080"` for a quoted number, so the quotes show as the problem. */
function describeValue(value: unknown): string {
  if (typeof value === 'string') {
    const hint = /^\s*-?\d+\s*$/.test(value) ? ' (write it without quotes)' : '';
    return `the text ${JSON.stringify(value)}${hint}`;
  }
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'object' && value !== null) return 'a mapping';
  return String(value);
}

export function optionalNumber(value: unknown, name: string, example = 2): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be between ${Number.MIN_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}, got ${value}`);
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a whole number such as ${example}, got ${describeValue(value)}`);
  }
  return value;
}

/** Throws outside 1-65535. Port 0 means "any port" to the OS, which would defeat allocation. */
export function optionalPort(value: unknown, name: string): number | undefined {
  // Before optionalNumber, so 1e20 gets the port range, not JavaScript's integer limit.
  if (typeof value === 'number' && Number.isInteger(value) && (value < 1 || value > 65_535)) {
    throw new Error(`${name} must be a port between 1 and 65535, got ${value}`);
  }
  return optionalNumber(value, name, 5080);
}

/** Milliseconds, greater than 0. */
export function optionalPositiveDuration(value: unknown, name: string): number | undefined {
  const duration = optionalNumber(value, name, 1000);
  if (duration === undefined) return undefined;
  if (duration <= 0) throw new Error(`${name} must be greater than 0, got ${duration}`);
  // Node turns a larger setTimeout delay into 1ms, so a slow poll would become a busy loop.
  if (duration > 2_147_483_647) throw new Error(`${name} must not exceed 2147483647ms, got ${duration}`);
  return duration;
}

export function normalizeStringArray(value: unknown, name: string): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value;
  throw new Error(`${name} must be a string or an inline/block array of strings`);
}

/** A `KEY: value` mapping, or the Docker Compose list form (`- KEY=value`). */
export function normalizeEnvObject(value: unknown, name: string): UnknownMap {
  if (value === undefined || value === null) return {};
  if (isObjectGuard(value)) return value;

  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    const output: UnknownMap = {};

    for (const item of value) {
      const equals = item.indexOf('=');
      if (equals <= 0) {
        throw new Error(`${name} list entries must look like "KEY=value", got "${item}"`);
      }
      // Assigned, it would replace the map's prototype instead of adding a key.
      if (item.slice(0, equals) === '__proto__') throw new Error(`${name}: "__proto__" cannot be an env key`);
      output[item.slice(0, equals)] = item.slice(equals + 1);
    }

    return output;
  }

  throw new Error(`${name} must be a mapping of "KEY: value" pairs or a list of "KEY=value" strings`);
}

export function normalizeEnvFiles(value: unknown): string[] {
  return normalizeStringArray(value, 'use_env');
}

export function normalizePortEnv(value: unknown): string[] {
  const names = normalizeStringArray(value, 'port_env');
  // `portler env` prints `NAME=port`: anything but an env name would be shell text, not an assignment.
  for (const name of names) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name === '__proto__') {
      throw new Error(`port_env "${name}" is not an env variable name (letters, digits and _, not starting with a digit)`);
    }
  }
  return names;
}
