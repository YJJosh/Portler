// The services a restart stopped, as they ran before, until something starts them again. pids.json cannot keep them:
// an entry there lets a command stop the container of that name, which may be another one by then.
import fs from 'node:fs/promises';
import { PROXY_SERVICE_NAME } from '../constants.ts';
import { assertUsablePortlerDir, projectStatePath } from '../state/index.ts';
import { readValidatedJsonFileOrNull, writeJsonFile } from '../util/json-file.ts';
import { isPidsFile } from './pids.ts';
import type { PidsFile, PidServiceInfo, PortlerConfig } from '../types/index.ts';

export type StoppedServices = Readonly<Record<string, PidServiceInfo>>;

const stoppedPath = (projectDir: string): string => projectStatePath(projectDir, 'stopped.json');

/** Only for showing them and for planning the next restart. None of a copied or moved checkout, nor of a broken file. */
async function readStopped(projectDir: string): Promise<StoppedServices> {
  const file = await readValidatedJsonFileOrNull(stoppedPath(projectDir), 'Portler record of stopped services', isPidsFile).catch(() => null);
  return file?.project === projectDir ? file.services : {};
}

/** Those `pids` has no entry of and `config` still has (all without one). */
export async function stoppedServices(projectDir: string, pids: PidsFile | null, config: PortlerConfig | null): Promise<StoppedServices> {
  return Object.fromEntries(Object.entries(await readStopped(projectDir)).filter(([name]) =>
    !Object.hasOwn(pids?.services ?? {}, name) &&
    (config === null || Object.hasOwn(config.services, name) || (name === PROXY_SERVICE_NAME && config.proxy !== undefined))));
}

/** Before restart stops them, so a restart that is killed leaves the record too. `startingBy` says that this one still
 * runs. The caller holds the lifecycle lock. */
export async function rememberStopped(projectDir: string, stopping: StoppedServices): Promise<void> {
  if (Object.keys(stopping).length === 0) return;
  try {
    await assertUsablePortlerDir(projectDir);
    const now = Object.fromEntries(Object.entries(stopping).map(([name, info]) => [name, { ...info, startingBy: process.pid }]));
    const services = { ...(await readStopped(projectDir)), ...now };
    const file: PidsFile = { version: 1, project: projectDir, startedAt: new Date().toISOString(), services };
    await writeJsonFile(stoppedPath(projectDir), file, { existingDir: true });
  } catch (error) {
    process.stderr.write(`[portler] warning: could not record what restart stops: ${(error as Error).message}\n`);
  }
}

/** Once `names` (all without) run again, or were stopped on purpose. The caller holds the lifecycle lock. */
export async function forgetStopped(projectDir: string, names?: readonly string[]): Promise<void> {
  try {
    // As every command checks at its start: a link put there since is never followed.
    await assertUsablePortlerDir(projectDir, { stopOnly: true });
    const left = names === undefined ? [] : Object.entries(await readStopped(projectDir)).filter(([name]) => !names.includes(name));
    if (left.length === 0) return await fs.rm(stoppedPath(projectDir), { force: true });
    const file: PidsFile = { version: 1, project: projectDir, startedAt: new Date().toISOString(), services: Object.fromEntries(left) };
    await writeJsonFile(stoppedPath(projectDir), file, { existingDir: true });
  } catch (error) {
    // The start or stop itself worked; ps may list them as stopped by a restart until the next one.
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      process.stderr.write(`[portler] warning: could not update the record of stopped services: ${(error as Error).message}\n`);
    }
  }
}
