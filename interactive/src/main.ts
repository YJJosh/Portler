import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { runnerFromEnv } from './portler.ts';
import { ProjectListScreen, ProjectScreen } from './ui/screens.ts';
import { makeTheme } from './ui/theme.ts';

const USAGE = `portler-interactive: a terminal app for Portler

Usage:
  portler-interactive        Your projects: open one, pick its volume set and share, up, down, restart, logs
  portler-interactive up     Pick services, volume set and share for the project in this folder, then up
  (also: portler -i, portler up -i)

It reads "portler ps --all --json" and "portler volumes --all --json" and runs plain portler commands,
which it shows before they run. It needs a terminal; scripts and agents use portler itself.
Docs: https://yjjosh.github.io/Portler/guide/interactive
`;

// scripts/build-interactive.ts sets it to the Portler version the one-file app belongs to; the npm package has none.
declare const PORTLER_ADDON_VERSION: string | undefined;

function version(): string {
  if (typeof PORTLER_ADDON_VERSION !== 'undefined') return PORTLER_ADDON_VERSION;
  const read = (relative: string) => (JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8')) as { version: string }).version;
  try {
    return read('../package.json');
  } catch {
    return read('../../package.json');
  }
}

/** Returns the exit code. */
export async function main(args: string[] = process.argv.slice(2)): Promise<number> {
  if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.includes('-v') || args.includes('--version')) {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== 'up')) {
    process.stderr.write(`[portler-interactive] error: unknown arguments "${args.join(' ')}"\n\n${USAGE}`);
    return 2;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write('[portler-interactive] error: needs a terminal (stdin and stdout); scripts and agents use portler itself, e.g. "portler ps --all --json"\n');
    return 2;
  }
  if (process.env.TERM === 'dumb') {
    process.stderr.write('[portler-interactive] error: TERM=dumb cannot draw the app; use portler itself\n');
    return 2;
  }
  const cwd = process.cwd();
  const up = args[0] === 'up';
  if (up && !existsSync(path.join(cwd, 'portler.yml')) && !existsSync(path.join(cwd, 'portler.yaml'))) {
    process.stderr.write('[portler-interactive] error: no portler.yml in this folder ("portler init" writes one)\n');
    return 1;
  }
  const { startApp } = await import('./ui/terminal.ts');
  return startApp({
    runner: runnerFromEnv(),
    theme: makeTheme(),
    home: homedir(),
    cwd,
    first: up ? new ProjectScreen(realpathSync(cwd), { upOnly: true }) : new ProjectListScreen(),
    quitAfterUp: up,
  });
}
