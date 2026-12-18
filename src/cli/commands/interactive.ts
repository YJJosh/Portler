import { createInterface } from 'node:readline';
import { VERSION } from '../../constants.ts';
import { addonVersions, installAddon, lookupAddon, readAddon, removeAddons, rootProblem, type AddonRelease } from '../../interactive/addon.ts';
import { installKind, selfUpdateRefusal, type InstallKind } from '../../update/index.ts';
import { NewerPolicyError, setNewerPolicyAside } from '../../net/settings.ts';
import { withInterruptCleanup } from '../../update/stage.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { canInstall, findInteractive } from '../interactive.ts';
import { printJson } from '../table.ts';

const USAGE = 'usage: portler interactive [--json] | portler interactive install | portler interactive remove';
const GUIDE = 'https://yjjosh.github.io/Portler/guide/interactive';

/** `0.5 MB`, as a browser shows a download. */
function megabytes(bytes: number): string {
  return `${Math.max(bytes / 1e6, 0.1).toFixed(1)} MB`;
}

/** The policy's refusal of downloads of Portler itself. A policy too new to read refuses in any case: with its message
 * when it turns updates off, else by its error. */
function policyRefusal(): string | undefined {
  try {
    return selfUpdateRefusal();
  } catch (error) {
    if (!(error instanceof NewerPolicyError)) throw error;
    setNewerPolicyAside();
    const refusal = selfUpdateRefusal();
    if (refusal === undefined) throw error;
    return refusal;
  }
}

/** Why the app must not be downloaded on this machine, or undefined when it may. */
async function installProblem(): Promise<string | undefined> {
  const refusal = policyRefusal();
  return refusal === undefined ? rootProblem() : `this machine's admin policy does not allow it. ${refusal}`;
}

async function lookup(): Promise<AddonRelease> {
  try {
    return await lookupAddon(VERSION);
  } catch (error) {
    throw new Error(`the interactive app cannot be installed: ${(error as Error).message}`);
  }
}

/** lookup(), with a line that shows while the release answers. */
async function lookupWithNotice(): Promise<AddonRelease> {
  process.stdout.write('Looking up the interactive app...');
  try {
    return await lookup();
  } finally {
    process.stdout.write('\r\x1b[K');
  }
}

async function download(release: AddonRelease): Promise<void> {
  process.stdout.write(`Downloading the interactive app for portler ${release.version}\n`);
  const file = await installAddon(release);
  process.stdout.write(`Verified sha256 ${release.sha256}\nInstalled ${file}\n`);
}

/** Drops what was typed before the question showed, so an early Enter never says yes. False when Ctrl-C was in it. */
async function dropTypedAhead(): Promise<boolean> {
  const { stdin } = process;
  let interrupted = false;
  const drop = (data: Buffer | string): void => void (interrupted ||= data.toString().includes('\x03'));
  const lineMode = (): void => void stdin.setRawMode(false);
  return withInterruptCleanup(lineMode, async () => {
    stdin.setRawMode(true);
    stdin.on('data', drop);
    await new Promise((resolve) => setTimeout(resolve, 100));
    stdin.off('data', drop);
    stdin.pause();
    lineMode();
    return !interrupted;
  });
}

/** The line typed for `question`, "n" when the input ended, or undefined on Ctrl-C. */
async function askLine(question: string): Promise<string | undefined> {
  if (!(await dropTypedAhead())) return undefined;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  // Closing it gives the terminal its line mode back.
  return withInterruptCleanup(() => prompt.close(), () => new Promise((resolve) => {
    let answer: string | undefined;
    let ended = true;
    prompt.once('close', () => {
      // Without Enter, the cursor is still behind the question.
      if (answer === undefined) process.stdout.write('\n');
      resolve(answer ?? (ended ? 'n' : undefined));
    });
    prompt.once('SIGINT', () => {
      ended = false;
      prompt.close();
    });
    prompt.question(question, (line) => {
      answer = line;
      prompt.close();
    });
  }));
}

/**
 * Offers to install the missing app, at a terminal. Undefined once it is installed, else the exit code. Throws when
 * this machine or the release does not allow it, before it asks.
 */
export async function offerInstall(ask: (question: string) => Promise<string | undefined> = askLine): Promise<number | undefined> {
  const problem = await installProblem();
  if (problem) throw new Error(`the interactive app is not installed, and cannot be: ${problem}`);
  const release = await lookupWithNotice();
  const size = release.bytes === undefined ? '' : ` (${megabytes(release.bytes)})`;
  const answer = await ask(`The interactive app is not installed${size}. Install it now? [Y/n] `);
  if (answer === undefined) return 130;
  if (!['', 'y', 'yes'].includes(answer.trim().toLowerCase())) {
    process.stdout.write('Not installed. "portler interactive install" installs it later.\n');
    return 1;
  }
  await download(release);
  return undefined;
}

async function install(kind: InstallKind): Promise<number> {
  if (kind !== 'binary') {
    const how = kind === 'source' ? 'build it in interactive/ (see its README.md)' : 'build it from a Portler checkout and put portler-interactive on your PATH';
    process.stderr.write(`[portler] only the standalone binary installs the interactive app this way; with this copy of Portler, ${how}: ${GUIDE}\n`);
    return 1;
  }
  const problem = await installProblem();
  if (problem) throw new Error(`the interactive app cannot be installed: ${problem}`);
  await download(await lookup());
  process.stdout.write('Open it with: portler -i\n');
  return 0;
}

async function remove(): Promise<number> {
  const versions = await removeAddons();
  process.stdout.write(versions.length > 0 ? `Removed the interactive app (for portler ${versions.join(', ')})\n` : 'The interactive app is not installed here; nothing to remove\n');
  return 0;
}

function status(kind: InstallKind, json: boolean): number {
  const addon = kind === 'binary' ? readAddon() : undefined;
  const onPath = addon ? undefined : findInteractive();
  const others = addonVersions().filter((version) => version !== VERSION || kind !== 'binary');
  if (json) {
    printJson({ portler: VERSION, app: addon ? 'addon' : onPath ? 'path' : null, file: addon?.file ?? onPath ?? null, addonVersions: addonVersions() });
    return 0;
  }
  const lines = addon
    ? [`The interactive app for portler ${VERSION} is installed (${megabytes(addon.bytes)}): ${addon.file}`, 'Open it with: portler -i']
    : onPath
      ? [`"portler -i" opens the portler-interactive command from PATH: ${onPath}`]
      : [`The interactive app is not installed. ${kind !== 'binary' ? `How to install it: ${GUIDE}` : canInstall(kind) ? 'Install it with: portler interactive install' : "This machine's admin policy does not allow the install"}`];
  if (others.length > 0) lines.push(`App files for other Portler versions: ${others.join(', ')} ("portler interactive remove" deletes them all)`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

/** `portler interactive [install | remove]`. */
export async function commandInteractive(args: ParsedArgs, kind = installKind()): Promise<number> {
  const [action, ...rest] = args.positionals;
  if (rest.length > 0 || (action !== undefined && (args.json || !['install', 'remove'].includes(action)))) throw new UsageError(USAGE);
  if (action === 'install') return install(kind);
  if (action === 'remove') return remove();
  return status(kind, args.json);
}
