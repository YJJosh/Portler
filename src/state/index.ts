import fs from 'node:fs/promises';
import path from 'node:path';
import { formatDotEnv } from '../parse/dotenv.ts';
import { isObject, isOptionalPort, isOptionalString, isPort, isString } from '../util/guards.ts';
import { readValidatedJsonFile, writeFileAtomic, writeJsonFile } from '../util/json-file.ts';
import { globalPortlerDir } from '../ports/locations.ts';
import { isPortTransport } from '../ports/transport.ts';
import type { Assignments, EnvMap, ServiceAssignment, StateFile } from '../types/index.ts';

function isServiceAssignment(value: unknown): value is ServiceAssignment {
  return (
    isObject(value) &&
    isString(value.name) &&
    isPort(value.port) &&
    isOptionalPort(value.desiredPort) &&
    isString(value.host) &&
    isString(value.urlHost) &&
    isOptionalString(value.localUrlHost) &&
    isString(value.protocol) &&
    isString(value.url) &&
    (value.transport === undefined || isPortTransport(value.transport)) &&
    isOptionalString(value.containerName) &&
    isOptionalString(value.image)
  );
}

function isAssignments(value: unknown): value is Assignments {
  return isObject(value) && Object.values(value).every(isServiceAssignment);
}

function isStateFile(value: unknown): value is StateFile {
  return (
    isObject(value) &&
    value.version === 1 &&
    isString(value.project) &&
    isString(value.updatedAt) &&
    isAssignments(value.services)
  );
}

export function portlerDir(projectDir: string): string {
  return path.join(projectDir, '.portler');
}

export function statePath(projectDir: string): string {
  return path.join(portlerDir(projectDir), 'state.json');
}

export function runtimeEnvPath(projectDir: string): string {
  return path.join(portlerDir(projectDir), 'runtime.env');
}

export async function readState(projectDir: string): Promise<StateFile | null> {
  // A copied checkout can carry another project's `.portler/`: never reuse its assignments.
  return readValidatedJsonFile(
    statePath(projectDir),
    'Portler state file',
    (value): value is StateFile => isStateFile(value) && value.project === projectDir,
  );
}

export async function writeState(projectDir: string, assignments: Assignments): Promise<void> {
  const state: StateFile = {
    version: 1,
    project: projectDir,
    updatedAt: new Date().toISOString(),
    services: assignments,
  };

  await writeJsonFile(statePath(projectDir), state);
}

/** Owner-only: `.portler/` holds resolved env values, service logs and rendered manifests, which carry secrets. */
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/**
 * Creates `.portler/` owner-only with a `.gitignore` of `*`, so git never offers to commit the secrets it holds, also in
 * a project that does not list `.portler/` itself. Never fails: the files that need the directory report their own errors.
 */
export async function preparePortlerDir(projectDir: string): Promise<void> {
  try {
    await fs.mkdir(portlerDir(projectDir), { recursive: true, mode: PRIVATE_DIR_MODE });
    await fs.writeFile(path.join(portlerDir(projectDir), '.gitignore'), '*\n', { flag: 'wx', mode: PRIVATE_FILE_MODE });
  } catch {
    // EEXIST: written by an earlier run, or by the user.
  }
}

/**
 * Throws when this folder's `.portler` is Portler's global folder (a project in the home folder, or
 * PORTLER_GLOBAL_DIR pointing at it): project state would mix with every project's ports, secrets and runtimes, and
 * `clean` or `k8s render` would delete them. Also by another spelling or a link of the same folder.
 */
export async function assertNotGlobalFolder(projectDir: string): Promise<void> {
  const root = portlerDir(projectDir);
  const global = globalPortlerDir();
  if (path.resolve(root) !== path.resolve(global) && !(await sameFolder(root, global))) {
    // Either may not exist yet: compare where they would be.
    const [here, there] = await Promise.all([realLocation(root), realLocation(global)]);
    if (here === undefined || here !== there) return;
  }
  throw new Error(
    `${root} is Portler's global folder, which holds every project's ports, generated secrets and runtimes, so ` +
      `${projectDir} cannot be a Portler project: its state would mix with them, and "portler clean" would delete ` +
      'them. Put portler.yml in a folder of its own.',
  );
}

async function realLocation(target: string): Promise<string | undefined> {
  const parent = await fs.realpath(path.dirname(target)).catch(() => undefined);
  return parent === undefined ? undefined : path.join(parent, path.basename(target));
}

/**
 * Throws when `.portler` is the global folder (see assertNotGlobalFolder), when it or anything in it is a symbolic
 * link, or when it is not a directory. Portler never creates links there; a cloned repository can, and Portler would
 * then write, chmod or delete the link's target.
 */
export async function assertUsablePortlerDir(projectDir: string): Promise<void> {
  await assertNotGlobalFolder(projectDir);
  const root = portlerDir(projectDir);
  const stat = await fs.lstat(root).catch(ignoreGone);
  if (stat === undefined) return;
  if (stat.isSymbolicLink()) {
    throw linkError(root, ' To keep the state it points to, replace the link with that folder; otherwise remove the link.');
  }
  if (!stat.isDirectory()) throw new Error(`${root} is not a directory. Portler keeps its runtime state there; remove it and run the command again.`);

  const pending = [root];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    // A lock released or a folder replaced by another command meanwhile is gone, not a link. An unreadable folder
    // (left by `sudo portler`) is skipped: commands that only read state still work.
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code ?? '')) return [];
      throw error;
    });
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      // Some file systems (XFS without ftype, some NFS and FUSE mounts) report no type in the listing.
      const typed = entry.isFile() || entry.isDirectory() || entry.isSymbolicLink() ? entry : await fs.lstat(entryPath).catch(ignoreGone);
      if (typed?.isSymbolicLink()) throw linkError(entryPath);
      if (typed?.isDirectory()) pending.push(entryPath);
    }
  }
}

function ignoreGone(error: NodeJS.ErrnoException): undefined {
  if (error.code === 'ENOENT') return undefined;
  throw error;
}

async function sameFolder(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([fs.stat(a).catch(() => undefined), fs.stat(b).catch(() => undefined)]);
  return first !== undefined && second !== undefined && first.dev === second.dev && first.ino === second.ino;
}

// No shell command to copy: the name comes from the repository.
function linkError(linkPath: string, advice = ' Remove the link and run the command again.'): Error {
  return new Error(
    `${JSON.stringify(linkPath)} is a symbolic link. Portler does not follow links in .portler/, because one from a ` +
      `cloned repository could point at files outside the project.${advice}`,
  );
}

export async function writeRuntimeEnv(projectDir: string, env: EnvMap): Promise<void> {
  await fs.mkdir(portlerDir(projectDir), { recursive: true, mode: PRIVATE_DIR_MODE });
  // Also one an older Portler made: the directory's mode alone keeps other users out of all it holds.
  await fs.chmod(portlerDir(projectDir), PRIVATE_DIR_MODE);
  await writeFileAtomic(runtimeEnvPath(projectDir), formatDotEnv(env), PRIVATE_FILE_MODE);
}
