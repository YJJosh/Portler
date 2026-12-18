// Runs `portler`: the one that started the app (`portler -i` sets PORTLER_INTERACTIVE_PORTLER), else `portler` on PATH.
import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:os';
import { parsePsAll, parseVolumesAll, printable, type PsAll, type VolumesAll } from './data.ts';
import type { Step } from './commands.ts';

export const PORTLER_ENV = 'PORTLER_INTERACTIVE_PORTLER';

export interface Runner {
  file: string;
  args: string[];
}

/**
 * The variable holds a JSON array (`["/usr/bin/node", "/path/to/portler.js"]`, as `portler -i` sets it) or one command
 * (`devportler`). Unset or empty: `portler` on PATH.
 */
export function runnerFromEnv(env: NodeJS.ProcessEnv = process.env): Runner {
  const raw = env[PORTLER_ENV]?.trim() ?? '';
  if (raw.startsWith('[')) {
    try {
      const value: unknown = JSON.parse(raw);
      if (Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === 'string' && part !== '')) {
        const [file, ...args] = value as string[];
        return { file: file!, args };
      }
    } catch {
      // Not JSON: taken as a command below.
    }
  }
  if (raw && !raw.startsWith('[')) return { file: raw, args: [] };
  return { file: 'portler', args: [] };
}

export interface JsonResult {
  value: unknown;
  /** Exit code 3: Portler printed the list, but could not check everything. */
  partial: boolean;
}

// `ps --all` bounds each project's lookups (Docker 10 s, a cluster 15 s); this only stops a Portler that hangs.
const JSON_TIMEOUT_MS = 120_000;

/** Runs a `--json` command and parses its stdout. Rejects with Portler's own error line when it prints no JSON. */
export function readJson(runner: Runner, args: readonly string[], cwd: string): Promise<JsonResult> {
  return new Promise((resolve, reject) => {
    execFile(
      runner.file,
      [...runner.args, ...args],
      { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: JSON_TIMEOUT_MS, env: { ...process.env, NO_COLOR: '1' } },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === 'number' ? error.code : error ? null : 0;
        if (code === 0 || code === 3) {
          try {
            resolve({ value: JSON.parse(stdout), partial: code === 3 });
            return;
          } catch {
            // Falls through to the error below.
          }
        }
        // Portler indents the advice under an error, so the last line is not always what failed.
        const lines = stderr.split('\n').filter((text) => text.trim() !== '');
        const failure = lines.findLast((text) => text.startsWith('[portler] error: ')) ?? lines.findLast((text) => !/^\s/.test(text));
        const line = (failure ?? (error ? error.message : 'no output')).trim().replace(/^\[portler\] (error: )?/, '');
        const old = /--all|unknown flag/.test(line) && /does not apply|unknown flag/.test(line);
        reject(new Error(printable(old ? `this Portler has no "${args.slice(0, 2).join(' ')}"; the app needs a newer Portler (${line})` : `portler ${args.join(' ')}: ${line}`)));
      },
    );
  });
}

export interface Snapshot {
  ps: PsAll;
  volumes: VolumesAll | undefined;
  /** Why the volumes could not be listed, or what Portler could not check. */
  warnings: string[];
  /** The project list is read, the volume list not yet. */
  volumesLoading?: boolean;
}

/**
 * Reads both lists at once. The project list is needed; without the volume list the app still works. `onProjects`
 * gets the project list as soon as it is read, since the volume list can take seconds with many volumes.
 */
export async function readSnapshot(runner: Runner, cwd: string, onProjects?: (snapshot: Snapshot) => void): Promise<Snapshot> {
  const volumesRead = readJson(runner, ['volumes', '--all', '--json'], cwd);
  volumesRead.catch(() => {});
  const [ps] = await Promise.allSettled([readJson(runner, ['ps', '--all', '--json'], cwd)]);
  if (ps.status === 'rejected') throw ps.reason;
  const warnings: string[] = [];
  const parsedPs = parsePsAll(ps.value.value);
  warnings.push(...parsedPs.problems);
  onProjects?.({ ps: parsedPs, volumes: undefined, warnings: [...warnings], volumesLoading: true });
  const [volumes] = await Promise.allSettled([volumesRead]);
  let parsedVolumes: VolumesAll | undefined;
  if (volumes.status === 'fulfilled') {
    parsedVolumes = parseVolumesAll(volumes.value.value);
    if (!parsedVolumes.engine.reachable) warnings.push(`${parsedVolumes.engine.name}: ${parsedVolumes.engine.error ?? 'not reachable'}`);
    warnings.push(...parsedVolumes.problems);
  } else {
    warnings.push((volumes.reason as Error).message);
  }
  return { ps: parsedPs, volumes: parsedVolumes, warnings: [...new Set(warnings)] };
}

/** The child a step runs, while it runs: SIGTERM and SIGHUP go to it before the app exits. */
export let runningChild: ReturnType<typeof spawn> | undefined;

/** Runs a step with this terminal, as if typed, and returns its exit code. Ctrl-C goes to it, not to the app. */
export async function runInTerminal(runner: Runner, step: Step): Promise<number> {
  const ignore = (): void => {};
  process.on('SIGINT', ignore);
  process.on('SIGQUIT', ignore);
  try {
    const child = spawn(runner.file, [...runner.args, ...step.args], { cwd: step.cwd, stdio: 'inherit', env: { ...process.env, ...step.env } });
    runningChild = child;
    return await new Promise<number>((resolve) => {
      child.once('error', (error) => {
        process.stderr.write(`[portler-interactive] could not run portler: ${error.message}\n`);
        resolve(127);
      });
      child.once('exit', (code, signal) => resolve(code ?? 128 + (signal ? constants.signals[signal] : 1)));
    });
  } finally {
    runningChild = undefined;
    process.off('SIGINT', ignore);
    process.off('SIGQUIT', ignore);
  }
}
