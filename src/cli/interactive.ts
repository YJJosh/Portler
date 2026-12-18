// `portler -i` and `portler up -i` hand the terminal to the interactive app, a separate install, so Portler itself
// keeps no runtime dependencies: an add-on file the standalone binary runs (src/interactive/addon.ts), or the
// portler-interactive npm package. The app runs plain `portler` commands; see docs/guide/interactive.md.
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { constants } from 'node:os';
import path from 'node:path';
import { UsageError } from './args.ts';
import { readAddon } from '../interactive/addon.ts';
import { selfCommand, selfInvocation } from '../process/self.ts';
import { enabled, installKind, selfUpdateRefusal, type InstallKind } from '../update/index.ts';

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
  if ((rawArgs[0] !== 'up' && !FLAGS.has(rawArgs[0] ?? '')) || !words.some((word) => word === '-h' || word === '--help')) return [...rawArgs];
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

/** How to start the app, or undefined when it is not installed. The standalone binary prefers its add-on, which always
 * matches its version; every other install only knows the command on PATH. */
function findApp(kind: InstallKind): { file: string; args: string[] } | undefined {
  if (kind === 'binary' && readAddon()) return selfCommand('__interactive', []);
  const command = findInteractive();
  return command === undefined ? undefined : { file: command, args: [] };
}

/** Whether `portler interactive install` would help: the app is missing, and the admin policy allows the install. */
export function canInstall(kind: InstallKind): boolean {
  try {
    return kind === 'binary' && findApp(kind) === undefined && selfUpdateRefusal() === undefined;
  } catch {
    return false;
  }
}

export interface InteractiveOptions {
  kind?: InstallKind;
  /** Offers to install the add-on: undefined once it is there, else the exit code. */
  offer?: () => Promise<number | undefined>;
}

async function offerAddon(): Promise<number | undefined> {
  return (await import('./commands/interactive.ts')).offerInstall();
}

/** Runs the app in this terminal and returns its exit code. Refuses without a terminal, so a script or agent never waits for input. */
export async function runInteractive(appArgs: readonly string[], { kind = installKind(), offer = offerAddon }: InteractiveOptions = {}): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new UsageError(
      '-i needs a terminal (stdin and stdout); scripts and agents use the plain commands, e.g. "portler ps --all --json"' +
        (canInstall(kind) ? '. The interactive app is not installed either: run "portler interactive install"' : ''),
    );
  }
  let app = findApp(kind);
  if (!app && kind === 'binary') {
    // A CI job can have a terminal, but nobody at it.
    if (enabled(process.env.CI)) throw new Error('the interactive app is not installed: run "portler interactive install"');
    const code = await offer();
    if (code !== undefined) return code;
    app = findApp(kind);
  }
  if (!app) {
    throw new Error(`-i needs the ${INTERACTIVE_COMMAND} command, which is not on PATH; how to install it: https://yjjosh.github.io/Portler/guide/interactive`);
  }
  const self = selfInvocation();
  const portler = [self.file, ...self.args];
  const env = { ...process.env, [INTERACTIVE_PORTLER_ENV]: JSON.stringify(portler) };

  // Ctrl-C and Ctrl-\ reach the app from the terminal too; it decides what they do.
  const ignore = (): void => {};
  process.on('SIGINT', ignore);
  process.on('SIGQUIT', ignore);
  try {
    const child = spawn(app.file, [...app.args, ...appArgs], { stdio: 'inherit', env });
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
