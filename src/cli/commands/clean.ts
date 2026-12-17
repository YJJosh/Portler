import fs from 'node:fs/promises';
import path from 'node:path';
import { readLaunchContext } from '../../k8s/index.ts';
import { pruneGlobalRegistry, releasePorts } from '../../ports/index.ts';
import { readPids, liveServiceNames, stopServices } from '../../process/index.ts';
import { describeRecorded, forgetRunCopy, recordedPidsFile } from '../../process/pids.ts';
import { stopGoneProjects } from '../gone-projects.ts';
import { removeEmptyPortlerDir, removeProjectState } from '../../state/index.ts';
import { withLifecycleLock } from '../../state/lock.ts';
import { CorruptStateFileError } from '../../util/json-file.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { forgetGoneProjectRecords } from '../known-projects.ts';
import { loadConfigOrRecord } from '../recorded-project.ts';
import type { PidsFile } from '../../types/index.ts';

// With --force a corrupt pids.json counts as empty, since `clean --force` must recover a
// broken `.portler/`; without it, CorruptStateFileError says what to do (usually `clean --force`).
async function readPidsForClean(projectDir: string, force: boolean): Promise<PidsFile | null> {
  if (!force) return readPids(projectDir);

  try {
    // A copy's pids.json reads as none: readPids notes that its services belong to the folder it came from.
    return await readPids(projectDir);
  } catch (error) {
    if (!(error instanceof CorruptStateFileError)) throw error;
  }
  const moved = await recordedPidsFile(projectDir);
  process.stderr.write(
    moved
      ? `[portler] warning: pids.json was written for ${moved.project} (this folder was moved); cleaning up ` +
          `state anyway. It listed ${describeRecorded(moved)}: if they still run, stop them yourself, or move this ` +
          `folder back to ${moved.project} first and run "portler down" there.\n`
      : '[portler] warning: pids.json is unreadable, so the recorded pids are unknown; cleaning up state anyway. ' +
          'Any services it tracked are still running — check with "ps" and stop them yourself.\n',
  );
  return null;
}

/** Removes `.portler/` and releases the project's ports (--ports: only releases; --global: prunes
 * stale registry entries). Refuses while services run unless --force, which stops them first. */
export async function commandClean(args: ParsedArgs): Promise<number> {
  if (args.positionals.length > 0) throw new UsageError('clean does not accept service names');
  if (args.global && !args.ports && args.file !== undefined) {
    throw new UsageError('--file does not apply to "portler clean --global" unless --ports also cleans the named project');
  }

  let globalCode = 0;
  if (args.global) {
    // First, so the prune finds their ports free.
    globalCode = await stopGoneProjects(args.force);
    await forgetGoneProjectRecords();
    const removed = await pruneGlobalRegistry(args.force);
    process.stdout.write(`[portler] pruned ${removed} stale ${removed === 1 ? 'entry' : 'entries'} from the global registry\n`);
    if (!args.ports) return globalCode;
  }

  const { projectDir } = await loadConfigOrRecord(args.file, 'clean');

  // `clean` reads the running set, then deletes that state: an `up` must not
  // record a pid in between.
  const code = await withLifecycleLock(projectDir, () => cleanProject(projectDir, args));
  if (!args.ports) await removeEmptyPortlerDir(projectDir);
  return code || globalCode;
}

async function cleanProject(projectDir: string, args: ParsedArgs): Promise<number> {
  const pids = await readPidsForClean(projectDir, args.force);
  const running = await liveServiceNames(projectDir, pids);

  if (running.length > 0 && !args.force) {
    throw new Error(`services are still running: ${running.join(', ')}. Run "portler down" first or pass --force to stop them.`);
  }

  // A dead supervisor does not prove its Docker container died with it. Stop every
  // entry, running or not, before deleting the only file that names those resources.
  if (pids && Object.keys(pids.services).length > 0) {
    const result = await stopServices(projectDir, undefined, { force: args.force });
    if (result.stopped.length > 0) process.stdout.write(`[portler] stopped: ${result.stopped.join(', ')}\n`);

    const incomplete = result.unverified.length > 0 || result.failures.length > 0;
    if (incomplete && !args.force) {
      throw new Error(
        `clean could not finish stopping: ${[...result.unverified, ...result.failures].join('; ')}. ` +
          'Runtime state was kept; fix the cause and run "portler down" first, or use "portler clean --force" to discard it.',
      );
    }
    if (incomplete) {
      process.stderr.write(
        `[portler] warning: ${result.failures.length + result.unverified.length} resource(s) could not be cleaned up; ` +
          'the local state is still being removed because --force was specified. Check processes, "docker ps -a", and "docker network ls".\n',
      );
    }
  }

  await releasePorts(projectDir);
  process.stdout.write("[portler] released this project's ports from the global registry\n");

  if (!args.ports) {
    // The record is the only way `down k8s` finds the cluster; forgetting it is how a cluster gone for good is dropped.
    const k8sContext = await readLaunchContext(projectDir).catch(() => null);
    const kept = await removeProjectState(projectDir);
    await forgetRunCopy(projectDir);
    if (k8sContext !== null) {
      process.stderr.write(
        `[portler] warning: forgot kubectl context "${k8sContext}", where "portler up k8s" started this project; what it deployed ` +
          'stays in that cluster. Delete it there yourself, or next time run "portler down k8s" before "portler clean".\n',
      );
    }
    process.stdout.write('[portler] removed .portler/ runtime files\n');
    if (kept.length > 0) process.stdout.write(`[portler] kept .portler/ for what Portler did not write there: ${kept.join(', ')}\n`);
  }

  return 0;
}
