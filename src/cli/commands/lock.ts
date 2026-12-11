import path from 'node:path';
import { loadConfig } from '../../config/index.ts';
import { lockEntry, lockPath, readLock, writeLock, type LockedRuntime, type RuntimeLock } from '../../runtime/lock.ts';
import { runtimeTool, splitEntry } from '../../runtime/tools.ts';
import type { ParsedArgs } from '../args.ts';
import { printable } from '../../util/terminal.ts';

function usable(entry: string, locked: LockedRuntime): boolean {
  return Boolean(runtimeTool(splitEntry(entry)[0]).install || locked.downloads);
}

function machines(locked: LockedRuntime): string {
  return locked.downloads ? Object.keys(locked.downloads).join(', ') : 'version only (mise checks its downloads)';
}

/**
 * Writes `portler.lock`: each `runtime:` entry's version and its downloads for every machine. Entries already in it
 * stay unless `--upgrade`. `--check` writes nothing and returns 1 when the lock does not cover portler.yml.
 */
export async function commandLock(args: ParsedArgs): Promise<number> {
  const config = await loadConfig(process.cwd(), args.file);
  const entries = [...new Set([...(config.runtime ?? []), ...Object.values(config.services).flatMap((service) => service.runtime ?? [])])].sort();
  const file = lockPath(config.filePath);
  const name = path.basename(file);
  const configName = path.basename(config.filePath);

  if (args.check) {
    const lock = await readLock(file);
    if (!lock) {
      process.stderr.write(`[portler] ${name} does not exist; run "portler lock" to write it\n`);
      return 1;
    }
    const problems = [
      ...entries.filter((entry) => !lock.runtimes.has(entry)).map((entry) => `${entry}: in ${configName}, not in ${name}`),
      ...entries.filter((entry) => lock.runtimes.has(entry) && !usable(entry, lock.runtimes.get(entry)!)).map((entry) => `${entry}: ${name} has no downloads for it`),
      ...[...lock.runtimes.keys()].filter((entry) => !entries.includes(entry)).map((entry) => `${entry}: in ${name}, not in ${configName}`),
    ];
    if (problems.length > 0) {
      process.stderr.write(printable(`${problems.map((problem) => `[portler] ${problem}`).join('\n')}\n[portler] run "portler lock" to update ${name}\n`));
      return 1;
    }
    process.stdout.write(`${name} covers every runtime entry of ${configName} (${entries.length})\n`);
    return 0;
  }

  let old: RuntimeLock | undefined;
  try {
    old = await readLock(file);
  } catch (error) {
    // --upgrade replaces every entry, so a lock it cannot read is no reason to stop.
    if (!args.upgrade) throw new Error(`${(error as Error).message}; "portler lock --upgrade" writes a new one`);
  }
  const runtimes = new Map<string, LockedRuntime>();
  for (const entry of entries) {
    const kept = old?.runtimes.get(entry);
    if (kept && !args.upgrade && usable(entry, kept)) {
      runtimes.set(entry, kept);
      process.stdout.write(printable(`  ${entry}  ${kept.version}  kept\n`));
      continue;
    }
    const locked = await lockEntry(entry);
    runtimes.set(entry, locked);
    const was = kept && kept.version !== locked.version ? ` (was ${kept.version})` : '';
    process.stdout.write(printable(`  ${entry}  ${locked.version}${was}  ${machines(locked)}\n`));
  }
  await writeLock(file, runtimes);
  process.stdout.write(`wrote ${name} (${entries.length} ${entries.length === 1 ? 'entry' : 'entries'})\n`);
  return 0;
}
