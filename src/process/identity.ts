/**
 * The OS can hand a recorded pid to a stranger, and `kill(-pid)` would kill their group, so
 * a start token (the kernel's start time) is recorded at spawn and re-read before every signal.
 * Fail-closed: only a matching token permits a signal; no token or a failed capture never does.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { runCommand } from '../util/exec.ts';
import type { CommandRunner } from '../util/exec.ts';

export type IdentityVerdict =
  /** The process Portler started: safe to signal. */
  | 'match'
  /** A different process holds the pid: never signal it. */
  | 'reused'
  /** Nothing holds the pid. */
  | 'gone'
  /** Live, but no recorded token, a failed capture, or a platform without tokens. Never signal it. */
  | 'unverifiable';

export function identityVerdict(
  recordedToken: string | undefined,
  currentToken: string | null,
  pidExists: boolean,
): IdentityVerdict {
  if (!pidExists) return 'gone';
  if (recordedToken === undefined) return 'unverifiable';
  if (currentToken === null) return 'unverifiable';

  return recordedToken === currentToken ? 'match' : 'reused';
}

/** Only a proven match permits a signal; "cannot tell" does not. */
export function maySignal(verdict: IdentityVerdict): boolean {
  return verdict === 'match';
}

// Linux: /proc/<pid>/stat field 22 is the start time in clock ticks since boot. comm
// (field 2) may contain spaces and parens, so count from the last ')'.
async function readLinuxStartToken(pid: number): Promise<string | null> {
  let stat: string;
  try {
    stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }

  const commEnd = stat.lastIndexOf(')');
  if (commEnd === -1) return null;

  // Fields after comm start at field 3 (state), so field 22 is index 19 here.
  const fields = stat.slice(commEnd + 1).trim().split(/\s+/);
  const startTime = fields[19];

  return startTime && /^\d+$/.test(startTime) ? startTime : null;
}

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

async function readDarwinStartToken(pid: number, run: CommandRunner): Promise<string | null> {
  const result = await run('ps', darwinPsArgs(pid));
  return parseDarwinStartToken(result.code, result.stdout);
}

/** Null when the pid does not exist or the platform is not Linux or macOS (never signalled there). On macOS the result
 * depends on the reader's TZ and locale: only for entries recorded that way, see readProcessStartTime. */
export async function readProcessStartToken(pid: number, run: CommandRunner = runCommand): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;

  if (process.platform === 'linux') return readLinuxStartToken(pid);
  if (process.platform === 'darwin') return readDarwinStartToken(pid, run);

  return null;
}

/** macOS only, else null: the start token as `ps` prints it in C and UTC, the same for every reader. By absolute
 * paths, so any PATH finds them. */
export async function readProcessStartTime(pid: number, run: CommandRunner = runCommand): Promise<string | null> {
  if (process.platform !== 'darwin' || !Number.isInteger(pid) || pid <= 0) return null;
  const result = await run('/usr/bin/env', ['LC_ALL=C', 'TZ=UTC', '/bin/ps', ...darwinPsArgs(pid)]);
  return parseDarwinStartToken(result.code, result.stdout);
}

/** What to record for a just-started `pid`: `startTime` on macOS, `startToken` elsewhere. */
export async function startIdentity(pid: number): Promise<{ startToken?: string; startTime?: string }> {
  if (process.platform === 'darwin') {
    const startTime = await readProcessStartTime(pid);
    return startTime === null ? {} : { startTime };
  }
  const startToken = await readProcessStartToken(pid);
  return startToken === null ? {} : { startToken };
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
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const startTime = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
    return startTime && /^\d+$/.test(startTime) ? startTime : null;
  } catch {
    return null;
  }
}

/** An entry's recorded token, and the reader that gives the current one in the same form. */
export function recordedIdentity(info: { startToken?: string; startTime?: string }): {
  token: string | undefined;
  read: (pid: number, run?: CommandRunner) => Promise<string | null>;
} {
  // A macOS start time read on another OS (the same folder from a Linux VM) never matches: "reused", never signalled.
  return info.startTime !== undefined
    ? { token: info.startTime, read: process.platform === 'darwin' ? readProcessStartTime : readProcessStartToken }
    : { token: info.startToken, read: readProcessStartToken };
}
