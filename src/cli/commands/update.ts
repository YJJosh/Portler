import fs from 'node:fs/promises';
import { VERSION } from '../../constants.ts';
import { available, installKind, isNewer, latestVersion, replaceBinary, replaceProblem, saveCheck, selfUpdateRefusal, sourceOf, sourceUrl, updateCommandFor } from '../../update/index.ts';
import type { InstallKind } from '../../update/index.ts';
import { beforeAdvice } from '../../update/hint.ts';
import { addonVersions, installAddon, lookupAddon, readAddon, removeAddon, rootProblem, type AddonRelease } from '../../interactive/addon.ts';
import { withInterruptCleanup } from '../../update/stage.ts';
import { RequestTimeoutError } from '../../runtime/http.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { printJson } from '../table.ts';

const LOOKUP_TIMEOUT_MS = 15_000;

const HOW: Record<Exclude<InstallKind, 'binary'>, string> = {
  npm: 'was installed with npm',
  project: 'lies in a project\'s node_modules (or a pnpm, Yarn or Bun global)',
  npx: 'runs through npx',
  source: 'runs from a source checkout',
};

/** Whether the interactive app is installed for this version. A file Portler refuses to run counts too: the update replaces it. */
function hasApp(): boolean {
  try {
    return readAddon() !== undefined;
  } catch {
    return true;
  }
}

async function lookupApp(version: string): Promise<AddonRelease | undefined> {
  if (!hasApp()) return undefined;
  if (await rootProblem()) {
    process.stderr.write('[portler] the interactive app is not updated, as it belongs to another user than root; "portler -i" offers the matching one afterwards\n');
    return undefined;
  }
  try {
    return await lookupAddon(version);
  } catch (error) {
    throw new Error(beforeAdvice((error as Error).message, (problem) => `${problem}; nothing was changed. To update portler without the interactive app, run "portler interactive remove" first`));
  }
}

/** Replaces the binary and, when it is installed, the interactive app with it: both, or on any failure neither. */
export async function updateBinary(target: string, version: string, say: (line: string) => void): Promise<void> {
  const app = await lookupApp(version);
  if (!app) return replaceBinary(target, version, say);
  // The app file of this version stays until the new binary is in place; the new one lies in a folder of its own.
  let placed = false;
  const undo = (): void => void (placed && removeAddon(version));
  await withInterruptCleanup(undo, async () => {
    try {
      await replaceBinary(target, version, say, {
        before: async () => {
          say(`Downloading the interactive app for portler ${version}`);
          const isNew = !addonVersions().includes(version);
          await installAddon(app);
          placed = isNew;
          say(`Verified sha256 ${app.sha256}`);
        },
        after: () => (placed = false),
      });
    } catch (error) {
      undo();
      throw error;
    }
  });
  if (version === VERSION) return;
  try {
    removeAddon(VERSION);
  } catch {
    // Only a leftover: the new binary never opens it.
  }
}

/** `portler update [--check | --force]`. */
export async function commandUpdate(args: ParsedArgs): Promise<number> {
  if (args.check && args.force) throw new UsageError('usage: portler update [--check | --force]');
  const refusal = args.check ? undefined : selfUpdateRefusal();
  if (refusal) {
    process.stderr.write(`[portler] ${refusal}\n`);
    return 1;
  }
  const kind = installKind();
  const source = sourceOf(kind);
  let latest: string;
  try {
    latest = await latestVersion(source, AbortSignal.timeout(LOOKUP_TIMEOUT_MS));
  } catch (error) {
    const subject = error instanceof RequestTimeoutError ? error.message : sourceUrl(source);
    const reason = (error as Error).name === 'TimeoutError' ? `${subject} did not answer within ${LOOKUP_TIMEOUT_MS / 1000} s` : (error as Error).message;
    throw new Error(`could not look up the latest version: ${reason}`);
  }
  await saveCheck(source, { checkedAt: Date.now(), latest });
  const newer = isNewer(latest, VERSION);
  if (args.json) {
    printJson({ current: VERSION, latest, updateAvailable: newer, install: kind });
    return 0;
  }
  // Never an older version: --force only reinstalls the one this is.
  if (args.check || !(newer || (args.force && latest === VERSION))) {
    process.stdout.write(`${newer ? available(latest, kind) : `portler ${VERSION} is up to date`}\n`);
    return 0;
  }
  if (kind !== 'binary') {
    // npm, the project or git owns these files; replacing them here could break that install.
    process.stderr.write(`[portler] ${newer ? `${latest} is available, but this copy` : 'this copy'} ${HOW[kind]}; update with: ${updateCommandFor(kind)}\n`);
    return 1;
  }
  const target = await fs.realpath(process.execPath);
  const problem = await replaceProblem(target);
  if (problem) throw new Error(`cannot replace ${target}: ${problem}`);
  process.stdout.write(`Downloading portler ${latest} for ${process.platform}-${process.arch}\n`);
  await updateBinary(target, latest, (line) => process.stdout.write(`${line}\n`));
  const done = newer ? `Updated portler ${VERSION} to ${latest}` : `Reinstalled portler ${latest}`;
  process.stdout.write(`${done} at ${target}\nServices started before the update keep running the old version until they restart.\n`);
  return 0;
}
