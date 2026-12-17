// `portler -i` and `portler up -i` hand the terminal to the portler-interactive package, a separate install, so
// Portler itself keeps no runtime dependencies. The app runs plain `portler` commands; see docs/guide/interactive.md.
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { constants } from 'node:os';
import path from 'node:path';
import { UsageError } from './args.ts';
import { selfInvocation } from '../process/self.ts';

export const INTERACTIVE_COMMAND = 'portler-interactive';
/** The env variable that tells the app how to run this Portler: a JSON array of the file and its first arguments. */
export const INTERACTIVE_PORTLER_ENV = 'PORTLER_INTERACTIVE_PORTLER';

const FLAGS = new Set(['-i', '--interactive']);

/**
 * The app's arguments when the command line asks for it: `[]` for `portler -i`, `['up']` for `portler up -i`.
 * Undefined when it does not, so every other command line goes on unchanged. Throws a UsageError for `-i` next
 * to anything else.
 */
export function interactiveArgs(rawArgs: readonly string[]): string[] | undefined {
  const end = rawArgs.indexOf('--');
  const words = end === -1 ? rawArgs : rawArgs.slice(0, end);
  if (words.some((word) => word === '-h' || word === '--help')) return undefined;
  if (FLAGS.has(rawArgs[0] ?? '')) {
    if (rawArgs.length > 1) throw new UsageError(`-i takes no other arguments: "portler -i" opens the project list, "portler up -i" picks what to start here`);
    return [];
  }
  if (rawArgs[0] !== 'up' || !words.some((word) => FLAGS.has(word))) return undefined;
  if (rawArgs.length > 2) throw new UsageError('"portler up -i" takes no other arguments: pick services, volume set and share in the app');
  return ['up'];
}

/** With --help, `-i` only asks for help: `portler up -i --help` prints the help of `up`, as `portler -i --help` the main one. */
export function withoutInteractiveForHelp(rawArgs: readonly string[]): string[] {
  const end = rawArgs.indexOf('--');
  const words = end === -1 ? rawArgs : rawArgs.slice(0, end);
  if (rawArgs[0] !== 'up' || !words.some((word) => word === '-h' || word === '--help')) return [...rawArgs];
  return rawArgs.filter((word, index) => !(FLAGS.has(word) && (end === -1 || index < end)));
}

/** The first executable `portler-interactive` on PATH. Relative PATH entries are skipped, so the working folder cannot provide it. */
export function findInteractive(searchPath = process.env.PATH ?? ''): string | undefined {
  for (const dir of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, INTERACTIVE_COMMAND);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Runs the app in this terminal and returns its exit code. Refuses without a terminal, so a script or agent never waits for input. */
export async function runInteractive(appArgs: readonly string[]): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new UsageError('-i needs a terminal (stdin and stdout); scripts and agents use the plain commands, e.g. "portler ps --all --json"');
  }
  const app = findInteractive();
  if (!app) {
    throw new Error(`-i needs the ${INTERACTIVE_COMMAND} package, which is not on PATH. Install it with "npm install -g ${INTERACTIVE_COMMAND}" (https://yjjosh.github.io/Portler/guide/interactive)`);
  }
  const self = selfInvocation();
  const portler = [self.file, ...self.args];
  const env = { ...process.env, [INTERACTIVE_PORTLER_ENV]: JSON.stringify(portler) };

  // Ctrl-C and Ctrl-\ reach the app from the terminal too; it decides what they do.
  const ignore = (): void => {};
  process.on('SIGINT', ignore);
  process.on('SIGQUIT', ignore);
  try {
    const child = spawn(app, [...appArgs], { stdio: 'inherit', env });
    const forward = (signal: NodeJS.Signals) => (): void => {
      child.kill(signal);
    };
    const onTerm = forward('SIGTERM');
    const onHup = forward('SIGHUP');
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);
    try {
      return await new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve(code ?? 128 + (signal ? constants.signals[signal] : 1)));
      });
    } finally {
      process.off('SIGTERM', onTerm);
      process.off('SIGHUP', onHup);
    }
  } finally {
    process.off('SIGINT', ignore);
    process.off('SIGQUIT', ignore);
  }
}
