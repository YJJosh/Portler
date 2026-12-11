// `clean --global`: the services of a project whose folder is gone (deleted or moved), found by the copy of its
// pids.json in the global folder. Only on that explicit command, never by itself.
import fs from 'node:fs/promises';
import path from 'node:path';
import { releasePorts } from '../ports/index.ts';
import { globalStatePath } from '../ports/locations.ts';
import { serviceLiveness, stopServices } from '../process/index.ts';
import { isPidsFile, runCopyPath, runCopyStore } from '../process/pids.ts';
import { pathExists } from '../util/fs.ts';
import type { PidsFile } from '../types/index.ts';

async function readCopy(file: string): Promise<PidsFile | null> {
  try {
    const value = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    return isPidsFile(value) ? value : null;
  } catch {
    return null;
  }
}

async function allEnded(pids: PidsFile): Promise<boolean> {
  for (const [serviceName, info] of Object.entries(pids.services)) {
    if ((await serviceLiveness(pids.project, serviceName, info)).status !== 'dead') return false;
  }
  return true;
}

/**
 * Stops what each gone project's copy records, with stopServices and its identity checks; a service it cannot prove is
 * that project's is reported and left running. A copy whose folder exists is that folder's own business: it is dropped
 * only once nothing it records runs. Returns 1 when something could not be stopped.
 */
export async function stopGoneProjects(): Promise<number> {
  const dir = globalStatePath('runs');
  const names = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? [] : Promise.reject(error)));
  let code = 0;
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    const pids = await readCopy(file);
    // A copy that does not belong where its name says is nobody's record: never acted on.
    if (!pids || runCopyPath(pids.project) !== file) {
      process.stderr.write(`[portler] warning: ${file} is not a readable copy of a project's pids.json; nothing was stopped by it. Remove it yourself.\n`);
      code = 1;
      continue;
    }
    if (await pathExists(pids.project)) {
      if (await allEnded(pids)) await fs.rm(file, { force: true });
      continue;
    }
    const result = await stopServices(pids.project, undefined, {}, { store: runCopyStore(file, pids.project) });
    const gone = `${pids.project} is gone`;
    if (result.stopped.length > 0) process.stdout.write(`[portler] ${gone}: stopped ${result.stopped.join(', ')}\n`);
    if (result.unverified.length > 0) {
      process.stderr.write(
        `[portler] ${gone}, but ${result.unverified.join(', ')} could not be proven to be its own, so ${result.unverified.length === 1 ? 'it was' : 'they were'} ` +
          'left running. Check them with "ps" and stop them yourself.\n',
      );
      code = 1;
    }
    for (const failure of result.failures) {
      process.stderr.write(`[portler] ${gone}: ${failure}\n`);
      code = 1;
    }
    // Nothing of it runs any more: its reservations are nobody's.
    if (result.remaining.length === 0) await releasePorts(pids.project);
  }
  return code;
}
