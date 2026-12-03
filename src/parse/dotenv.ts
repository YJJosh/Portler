import { stripComment, unquoteDoubleQuoted } from './scan.ts';
import type { EnvMap } from '../types/index.ts';

function parseEnvValue(raw: string): string {
  const value = stripComment(raw.trim());

  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return unquoteDoubleQuoted(value);
  }

  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }

  return value;
}

export function parseDotEnv(text: string, sourceName = '.env'): EnvMap {
  const env: EnvMap = {};
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);

  for (let lineNumber = 0; lineNumber < lines.length; lineNumber += 1) {
    const rawLine = lines[lineNumber] ?? '';
    const trimmed = rawLine.trim();

    if (!trimmed || trimmed.startsWith('#')) continue;

    const line = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trimStart() : trimmed;
    const equalsIndex = line.indexOf('=');

    if (equalsIndex === -1) {
      throw new Error(`${sourceName}:${lineNumber + 1}: expected KEY=value`);
    }

    const key = line.slice(0, equalsIndex).trim();
    const rawValue = line.slice(equalsIndex + 1);

    // `__proto__` would replace the map's prototype instead of adding a key.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key === '__proto__') {
      // A line like `TOKEN: sk-live-...=x` holds a secret before its first `=`: only a short single word is shown.
      const shown = /^[^\s:]{1,64}$/.test(key) ? ` "${key}"` : '';
      throw new Error(`${sourceName}:${lineNumber + 1}: invalid env key${shown} (expected KEY=value, KEY made of letters, digits and _)`);
    }

    env[key] = parseEnvValue(rawValue);
  }

  return env;
}

export function formatDotEnv(env: EnvMap): string {
  const lines = Object.keys(env)
    .sort()
    .map((key) => `${key}=${formatDotEnvValue(env[key] ?? '')}`);

  return `${lines.join('\n')}\n`;
}

// Double-quoted with `$` and backticks escaped as well, so a POSIX shell that sources the output reads the value
// as written instead of expanding `$VAR` or running `$(...)`.
function formatDotEnvValue(value: string): string {
  if (/^[A-Za-z0-9_./:@-]*$/.test(value)) return value;
  return JSON.stringify(value).replaceAll(/[$`]/g, '\\$&');
}
