// `clean --global`: the services of a project whose folder is gone (deleted or moved), found by the copy of its
// pids.json in the global folder. Only on that explicit command, never by itself.
import fs from 'node:fs/promises';
import path from 'node:path';
import { releasePorts } from '../ports/index.ts';
import { globalStatePath } from '../ports/locations.ts';
import { serviceLiveness, stopServices } from '../process/index.ts';
import { isPidsFile, pidsPath, runCopyKind, runCopyStore } from '../process/pids.ts';
import { portlerDir } from '../state/index.ts';
import { withProjectLock } from '../state/lock.ts';
import type { PidsFile } from '../types/index.ts';
import { CorruptStateFileError } from '../util/json-file.ts';
import { printable } from '../util/terminal.ts';

/** 'missing': removed since the folder was listed, by its project's own `down` or `clean`. */
async function readCopy(file: string): Promise<{ pids: PidsFile; text: string } | 'missing' | null> {
  try {
    if (!(await fs.lstat(file)).isFile()) return null;
    const text = await fs.readFile(file, 'utf8');
    const value = JSON.parse(text) as unknown;
    return isPidsFile(value) ? { pids: value, text } : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : null;
  }
}

/** Only a folder proven missing is gone: one that cannot be read (no permission, an I/O error) is not. */
async function folderState(dir: string): Promise<'present' | 'gone' | Error> {
  try {
    await fs.stat(dir);
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : (error as Error);
  }
}

/** Drops the copy only while it is still the one checked: its project's commands write it under the project lock, and
 * one may have recorded a new service meanwhile. Without `.portler` there is no lock to take, and none is made; a link
 * or a file in its place is nothing Portler made, so it is never followed, and the copy stays. */
async function dropCopyIfUnchanged(file: string, project: string, checked: string): Promise<void> {
  const drop = async (): Promise<void> => {
    if ((await fs.readFile(file, 'utf8').catch(() => null)) === checked) await fs.rm(file, { force: true });
  };
  const dir = await fs.lstat(portlerDir(project)).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (!dir) return drop();
  if (!dir.isDirectory()) return;
  await withProjectLock(project, drop, { existing: true }).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? drop() : Promise.reject(error)));
}

async function allEnded(pids: PidsFile): Promise<boolean> {
  for (const [serviceName, info] of Object.entries(pids.services)) {
    if ((await serviceLiveness(pids.project, serviceName, info)).status !== 'dead') return false;
  }
  return true;
}

/** One copy; returns 1 when something could not be stopped or told apart. */
async function handleCopy(file: string, force: boolean): Promise<number> {
  let code = 0;
  const copy = await readCopy(file);
  if (copy === 'missing') return 0;
  const pids = copy?.pids;
  const kind = pids ? runCopyKind(file, pids.project) : null;
  // A copy that does not belong where its name says is nobody's record: never acted on.
  if (!copy || !pids || !kind) {
    process.stderr.write(`${printable(`[portler] warning: ${file} is not a readable copy of a project's pids.json; nothing was stopped by it. Remove it yourself.`)}\n`);
    return 1;
  }
  const folder = await folderState(pids.project);
  if (folder instanceof Error) {
    process.stderr.write(`${printable(`[portler] warning: cannot tell whether ${pids.project} still exists (${folder.message}); nothing of it was stopped.`)}\n`);
    return 1;
  }
  if (folder === 'present') {
    // The current copy mirrors the folder's own pids.json, which may still list what is left of a service (a network):
    // kept with it. What an earlier run left goes once none of it runs.
    const mirrored = kind === 'current' && (await fs.lstat(pidsPath(pids.project)).catch(() => null)) !== null;
    if (!mirrored && (await allEnded(pids))) {
      await dropCopyIfUnchanged(file, pids.project, copy.text);
    }
    return code;
  }
  if (Object.keys(pids.services).length === 0) {
    await dropCopyIfUnchanged(file, pids.project, copy.text);
    return code;
  }
  const result = await stopServices(pids.project, undefined, {}, { store: runCopyStore(file, copy), rerun: 'portler clean --global' });
  const gone = `${pids.project} is gone`;
  if (result.stopped.length > 0) process.stdout.write(`${printable(`[portler] ${gone}: stopped ${result.stopped.join(', ')}`)}\n`);
  if (result.unverified.length > 0) {
    const one = result.unverified.length === 1;
    process.stderr.write(
      printable(
        `[portler] warning: ${gone}, but ${result.unverified.join(', ')} could not be proven to be its own, so ${one ? 'it was' : 'they were'} ` +
          `left running. Check ${one ? 'it' : 'them'} with "ps" and stop ${one ? 'it' : 'them'} yourself.`,
      ) + '\n',
    );
    code = 1;
  }
  for (const failure of result.failures) {
    process.stderr.write(`${printable(`[portler] ${gone}: ${failure}`)}\n`);
    code = 1;
  }
  // Nothing of it runs any more: its reservations are nobody's, unless the folder came back meanwhile (a new run's), or
  // another copy of it (an earlier run's, or one not stopped yet) still records something.
  if (result.remaining.length === 0 && (await folderState(pids.project)) === 'gone' && !(await otherCopies(pids.project, file))) {
    // An unreadable registry is the prune's to report, and with --force the prune that follows resets it.
    await releasePorts(pids.project).catch((error: Error) => {
      if (force && error instanceof CorruptStateFileError) return;
      process.stderr.write(`${printable(`[portler] warning: could not release the ports of ${pids.project}: ${error.message}`)}\n`);
      code = 1;
    });
  }
  return code;
}

async function otherCopies(project: string, file: string): Promise<boolean> {
  const names = await fs.readdir(path.dirname(file)).catch(() => []);
  return names.some((name) => {
    const other = path.join(path.dirname(file), name);
    return other !== file && runCopyKind(other, project) !== null;
  });
}

/**
 * Stops what each gone project's copy records, with stopServices and its identity checks; a service it cannot prove is
 * that project's is reported and left running. A copy whose folder exists is that folder's own business: it is dropped
 * only once nothing it records runs. Returns 1 when something could not be stopped.
 */
export async function stopGoneProjects(force = false): Promise<number> {
  const dir = globalStatePath('runs');
  // Portler writes a real folder of plain files there; a link is nothing it made, and never read.
  if ((await fs.lstat(dir).catch(() => null))?.isSymbolicLink()) {
    process.stderr.write(`${printable(`[portler] warning: ${dir} is a symbolic link, not Portler's; nothing was stopped by it. Remove the link.`)}\n`);
    return 1;
  }
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    // The prune and its --force reset still run.
    process.stderr.write(`${printable(`[portler] warning: cannot read ${dir} (${(error as Error).message}); nothing was stopped by it.`)}\n`);
    return 1;
  }
  let code = 0;
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    // One copy that fails (a copy that cannot be rewritten, Docker down) never keeps the others, or the prune, from running.
    code = Math.max(
      code,
      await handleCopy(file, force).catch((error: Error) => {
        process.stderr.write(`${printable(`[portler] warning: ${file}: ${error.message}`)}\n`);
        return 1;
      }),
    );
  }
  return code;
}
