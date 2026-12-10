/** Reading a process's start time with only `node:` modules, so `util/lock.ts` can use it without an import cycle. */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * macOS `ps`: `lstart` is only to the second, so `pgid` is added (`sess` can read as zero). Reuse
 * within that second by another group leader still matches: a residual risk, see docs/reference.
 */
export function darwinPsArgs(pid: number): string[] {
  return ['-o', 'lstart=,pgid=', '-p', String(pid)];
}

export function parseDarwinStartToken(code: number, stdout: string): string | null {
  if (code !== 0) return null;

  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

  // Not exactly one process: refuse rather than pick one.
  if (lines.length !== 1) return null;

  // Collapse ps's column padding so the token is stable across `ps` versions.
  const token = lines[0]!.replace(/\s+/g, ' ');

  return token === '' ? null : token;
}

// Linux: /proc/<pid>/stat field 22 is the start time in clock ticks since boot. comm
// (field 2) may contain spaces and parens, so count from the last ')'.
export function parseLinuxStartToken(stat: string): string | null {
  const commEnd = stat.lastIndexOf(')');
  if (commEnd === -1) return null;

  // Fields after comm start at field 3 (state), so field 22 is index 19 here.
  const startTime = stat.slice(commEnd + 1).trim().split(/\s+/)[19];
  return startTime && /^\d+$/.test(startTime) ? startTime : null;
}

/** startIdentity's value, read at once (for a lock's owner, where the reader cannot wait): null when it cannot tell. */
export function startIdentitySync(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/bin/env', ['LC_ALL=C', 'TZ=UTC', '/bin/ps', ...darwinPsArgs(pid)], { encoding: 'utf8' });
    return parseDarwinStartToken(result.status ?? 1, result.stdout ?? '');
  }
  if (process.platform !== 'linux') return null;
  try {
    return parseLinuxStartToken(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}
