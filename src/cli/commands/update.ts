import fs from 'node:fs/promises';
import { VERSION } from '../../constants.ts';
import { available, installKind, isNewer, latestVersion, replaceBinary, replaceProblem, saveCheck, selfUpdateRefusal, sourceOf, sourceUrl, updateCommandFor } from '../../update/index.ts';
import type { InstallKind } from '../../update/index.ts';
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
  await replaceBinary(target, latest, (line) => process.stdout.write(`${line}\n`));
  const done = newer ? `Updated portler ${VERSION} to ${latest}` : `Reinstalled portler ${latest}`;
  process.stdout.write(`${done} at ${target}\nServices started before the update keep running the old version until they restart.\n`);
  return 0;
}
