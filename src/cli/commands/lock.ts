import path from 'node:path';
import { loadConfig } from '../../config/index.ts';
import { lockCommand, lockEntry, lockMismatch, lockPath, readLock, writeLock, type LockedRuntime } from '../../runtime/lock.ts';
import type { ParsedArgs } from '../args.ts';
import { printable } from '../../util/terminal.ts';

function machines(locked: LockedRuntime): string {
  return locked.downloads ? Object.keys(locked.downloads).join(', ') : 'version only';
}

/**
 * Writes `portler.lock`: each `runtime:` entry's version and its downloads for every machine. Entries already in it
 * stay unless `--upgrade`. `--check` writes nothing and returns 1 when the lock does not cover portler.yml.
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
        return mismatch ? [`${entry}: ${name} does not fit it, as ${mismatch}`] : [];
      }),
      ...[...lock.runtimes.keys()].filter((entry) => !entries.includes(entry)).map((entry) => `${entry}: in ${name}, not in ${configName}`),
    ];
    if (problems.length > 0) {
      process.stderr.write(printable(`${problems.map((problem) => `[portler] ${problem}`).join('\n')}\n[portler] run "${lockCommand(config.filePath)}" to update ${name}\n`));
      return 1;
    }
    process.stdout.write(`${name} covers every runtime entry of ${configName} (${entries.length})\n`);
    return 0;
  }

  // A file that is not a lock Portler can read is never overwritten.
  const old = await readLock(file, config.filePath);
  const runtimes = new Map<string, LockedRuntime>();
  for (const entry of entries) {
    const kept = old?.runtimes.get(entry);
    if (kept && !args.upgrade && !lockMismatch(entry, kept)) {
      runtimes.set(entry, kept);
      process.stdout.write(printable(`  ${entry}  ${kept.version}  kept\n`));
      continue;
    }
    const leftOut: string[] = [];
    const locked = await lockEntry(entry, undefined, (machine, reason) => leftOut.push(`    left out ${machine}: ${reason}\n`));
    runtimes.set(entry, locked);
    const was = kept && kept.version !== locked.version ? ` (was ${kept.version})` : '';
    process.stdout.write(printable(`  ${entry}  ${locked.version}${was}  ${machines(locked)}\n${leftOut.join('')}`));
  }
  await writeLock(file, runtimes);
  process.stdout.write(`wrote ${name} (${entries.length} ${entries.length === 1 ? 'entry' : 'entries'})\n`);
  return 0;
}
