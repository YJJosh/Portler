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
      // Not echoed: a line like `TOKEN: sk-live-...=x`, or a pasted base64 value, holds a secret before its first `=`.
      throw new Error(`${sourceName}:${lineNumber + 1}: invalid env key (expected KEY=value, KEY made of letters, digits and _)`);
    }

    env[key] = parseEnvValue(rawValue);
  }

  return env;
}

/** `shell`: for a POSIX shell to source, so a line break stays one instead of becoming `\n`, which only .env readers turn back. */
export function formatDotEnv(env: EnvMap, options: { shell?: boolean } = {}): string {
  const lines = Object.keys(env)
    .sort()
    .map((key) => `${key}=${formatDotEnvValue(env[key] ?? '', options.shell === true)}`);

  return `${lines.join('\n')}\n`;
}

// Double-quoted with `$` and backticks escaped as well, so a POSIX shell that sources the output reads the value
// as written instead of expanding `$VAR` or running `$(...)`.
function formatDotEnvValue(value: string, shell: boolean): string {
  if (/^[A-Za-z0-9_./:@-]*$/.test(value)) return value;
  // Inside double quotes a shell only treats these four specially.
  if (shell) return `"${value.replaceAll(/[\\"$`]/g, '\\$&')}"`;
  return JSON.stringify(value).replaceAll(/[$`]/g, '\\$&');
}
