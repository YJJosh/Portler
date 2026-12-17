import path from 'node:path';
import { loadConfig } from '../../config/index.ts';
import { installDisagrees, lockCommand, lockEntry, lockMismatch, lockPath, missingMachine, readLock, writeLock, type LockedRuntime } from '../../runtime/lock.ts';
import { hostTarget, targetName } from '../../runtime/platform.ts';
import type { ParsedArgs } from '../args.ts';
import { printable } from '../../util/terminal.ts';

function warnMissingHere(entry: string, locked: LockedRuntime): void {
  const missing = missingMachine(entry, locked, hostTarget());
  if (missing) process.stderr.write(printable(`[portler] warning: ${entry}: ${missing}, so it cannot run here with this lock\n`));
}

/** Entries whose download for this machine is not the one installed here (a lock edited by hand or in a merge). */
async function disagreements(entries: readonly string[], runtimes: ReadonlyMap<string, LockedRuntime>): Promise<Array<{ entry: string; dir: string }>> {
  const found: Array<{ entry: string; dir: string }> = [];
  for (const entry of entries) {
    const locked = runtimes.get(entry);
    const dir = locked && !lockMismatch(entry, locked) ? await installDisagrees(entry, locked, hostTarget()) : undefined;
    if (dir !== undefined) found.push({ entry, dir });
  }
  return found;
}

function machines(locked: LockedRuntime): string {
  return locked.downloads ? Object.keys(locked.downloads).join(', ') : 'version only';
}

/**
 * Writes `portler.lock`: each `runtime:` entry's version and its downloads for every machine. Entries already in it
 * stay unless `--upgrade`, except one whose download for this machine is not the one installed here: the release
 * lists decide which side is wrong. `--check` writes nothing and returns 1 when the lock does not cover portler.yml,
 * has no download of an entry for this machine, or names another one than the one installed here.
 */
export async function commandLock(args: ParsedArgs): Promise<number> {
  const config = await loadConfig(process.cwd(), args.file, { allowNoServices: true });
  const entries = [...new Set([...(config.runtime ?? []), ...Object.values(config.services).flatMap((service) => service.runtime ?? [])])].sort();
  const file = lockPath(config.filePath);
  const name = path.basename(file);
  const configName = path.basename(config.filePath);

  if (args.check) {
    const lock = await readLock(file, config.filePath);
    if (!lock) {
      process.stderr.write(`[portler] ${name} does not exist; run "${lockCommand(config.filePath)}" to write it\n`);
      return 1;
    }
    const problems = [
      ...entries.filter((entry) => !lock.runtimes.has(entry)).map((entry) => `${entry}: in ${configName}, not in ${name}`),
      ...entries.flatMap((entry) => {
        const mismatch = lock.runtimes.has(entry) ? lockMismatch(entry, lock.runtimes.get(entry)!) : undefined;
        if (mismatch) return [`${entry}: ${name} does not fit it, as ${mismatch}`];
        return [];
      }),
      ...[...lock.runtimes.keys()].filter((entry) => !entries.includes(entry)).map((entry) => `${entry}: in ${name}, not in ${configName}`),
      ...(await disagreements(entries, lock.runtimes)).map(({ entry, dir }) => `${entry}: ${name} names another download for ${targetName(hostTarget())} than the one installed in ${dir}`),
    ];
    // Writing the lock again does not give a release a build it lacks: those need another version.
    const missing = entries.flatMap((entry) => {
      const locked = lock.runtimes.get(entry);
      const why = locked && !lockMismatch(entry, locked) ? missingMachine(entry, locked, hostTarget()) : undefined;
      return why ? [`${entry}: ${why} in ${name}; pick a version that has one`] : [];
    });
    if (problems.length > 0 || missing.length > 0) {
      const lines = [...problems, ...missing].map((problem) => `[portler] ${problem}`);
      if (problems.length > 0) lines.push(`[portler] run "${lockCommand(config.filePath)}" to update ${name}`);
      process.stderr.write(printable(`${lines.join('\n')}\n`));
      return 1;
    }
    process.stdout.write(`${name} covers every runtime entry of ${configName} (${entries.length})\n`);
    return 0;
  }

  // A file that is not a lock Portler can read is never overwritten.
  const old = await readLock(file, config.filePath);
  const wrong = new Map(args.upgrade ? [] : (await disagreements(entries, old?.runtimes ?? new Map())).map(({ entry, dir }) => [entry, dir]));
  const runtimes = new Map<string, LockedRuntime>();
  for (const entry of entries) {
    const kept = old?.runtimes.get(entry);
    const installDir = wrong.get(entry);
    if (kept && installDir !== undefined) {
      // The lock and this machine's install disagree: the release lists decide, for the same version.
      const leftOut: string[] = [];
      const fresh = await lockEntry(entry, undefined, (machine, reason) => leftOut.push(`    left out ${machine}: ${reason}\n`), kept.version);
      const here = targetName(hostTarget());
      if (JSON.stringify(fresh.downloads?.[here]) === JSON.stringify(kept.downloads?.[here])) {
        runtimes.set(entry, kept);
        process.stdout.write(
          printable(`  ${entry}  ${kept.version}  kept\n    the release has the download ${name} names; the copy installed in ${installDir} is another one. Remove that folder to install the locked one (other projects may use it)\n`),
        );
      } else {
        runtimes.set(entry, fresh);
        process.stdout.write(printable(`  ${entry}  ${fresh.version}  ${machines(fresh)}\n    written again: ${name} named another download than the release has\n${leftOut.join('')}`));
        warnMissingHere(entry, fresh);
      }
      continue;
    }
    if (kept && !args.upgrade && !lockMismatch(entry, kept)) {
      runtimes.set(entry, kept);
      process.stdout.write(printable(`  ${entry}  ${kept.version}  kept\n`));
      warnMissingHere(entry, kept);
      continue;
    }
    const leftOut: string[] = [];
    const locked = await lockEntry(entry, undefined, (machine, reason) => leftOut.push(`    left out ${machine}: ${reason}\n`));
    runtimes.set(entry, locked);
    const was = kept && kept.version !== locked.version ? ` (was ${kept.version})` : '';
    process.stdout.write(printable(`  ${entry}  ${locked.version}${was}  ${machines(locked)}\n${leftOut.join('')}`));
    warnMissingHere(entry, locked);
  }
  await writeLock(file, runtimes);
  process.stdout.write(`wrote ${name} (${entries.length} ${entries.length === 1 ? 'entry' : 'entries'})\n`);
  return 0;
}
