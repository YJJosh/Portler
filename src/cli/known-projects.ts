// The projects Portler knows on this machine, for `ps --all`: a record per project that `up` or `restart` ran in
// (`~/.portler/projects/`), which `down` keeps, plus what still runs (the `runs/` copies of pids.json, the port registry).
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isCheckoutLink, readCheckoutLink, type CheckoutLink } from '../config/checkouts.ts';
import { readProjectName } from '../config/loader.ts';
import { isBareRepository } from '../config/volumes.ts';
import { portlerDir } from '../state/index.ts';
import { isWithin } from '../util/fs.ts';
import { globalStatePath } from '../ports/locations.ts';
import { readRegistry } from '../ports/registry.ts';
import { isPidsFile, runCopyKind } from '../process/pids.ts';
import type { PidsFile } from '../types/index.ts';
import { isObject, isString } from '../util/guards.ts';
import { writeFileAtomic } from '../util/json-file.ts';

interface ProjectRecord {
  version: 1;
  project: string;
  /** The portler.yml that `up` or `restart` last read, which `--file` may have named. */
  file: string;
  /** When `up` or `restart` last ran there. */
  lastUpAt: string;
  /** Its project, for when the folder is gone and its links cannot be read any more. Older records have none. */
  checkout?: CheckoutLink;
}

function isProjectRecord(value: unknown): value is ProjectRecord {
  return isObject(value) && value.version === 1 && isString(value.project) && isString(value.file) && isString(value.lastUpAt);
}

function recordPath(projectDir: string): string {
  return globalStatePath('projects', `${createHash('sha256').update(projectDir).digest('hex').slice(0, 32)}.json`);
}

/** Notes that `up` or `restart` ran in `projectDir`. Never fails the command: the record only feeds `ps --all`. */
export async function recordKnownProject(projectDir: string, configFile: string): Promise<void> {
  const checkout = await readCheckoutLink(projectDir).catch(() => undefined);
  const record: ProjectRecord = { version: 1, project: projectDir, file: configFile, lastUpAt: new Date().toISOString(), ...(checkout ? { checkout } : {}) };
  await writeFileAtomic(recordPath(projectDir), `${JSON.stringify(record, null, 2)}\n`, 0o600).catch(() => {});
}

/** The record of `up` or `restart` in `projectDir`, if any. */
async function readProjectRecord(projectDir: string): Promise<ProjectRecord | undefined> {
  const value = await readJsonFile(recordPath(projectDir));
  return isProjectRecord(value) && value.project === projectDir ? value : undefined;
}

/** A bare repository's project name: `shop` for `shop.git`, and for `shop/.bare` with its worktrees beside it. */
function bareLabel(dir: string): string {
  const label = projectLabel(dir);
  return label.startsWith('.') ? projectLabel(path.dirname(dir)) : label.replace(/(.)\.git$/, '$1');
}

/** A checkout's place in its project, with the project's name, as `ps --all` and `volumes --all` print it. */
export interface Checkout extends CheckoutLink {
  /** The project's name: `name:` from the main checkout's portler.yml, else that folder's name. */
  project: string;
}

/**
 * Finds checkouts for one list, reading each folder once. A folder that is gone is placed by what `up` recorded, else
 * by `source` (a volume's SOURCE_LABEL); `null` when neither says.
 */
export function checkoutReader(): (dir: string, folder: FolderState, source?: string | null) => Promise<Checkout | null> {
  const links = new Map<string, Promise<CheckoutLink>>();
  const names = new Map<string, Promise<string>>();
  const once = <T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> => {
    let found = cache.get(key);
    if (!found) cache.set(key, (found = read()));
    return found;
  };
  const linkOf = async (dir: string, folder: FolderState, source?: string | null): Promise<CheckoutLink | null> => {
    if (folder === 'present') return once(links, dir, () => readCheckoutLink(dir));
    const recorded = (await readProjectRecord(dir))?.checkout;
    if (isCheckoutLink(recorded)) return recorded;
    if (!source || !path.isAbsolute(source) || source === dir) return null;
    const from = await linkOf(source, await folderState(source));
    return { kind: null, dir, name: projectLabel(dir), main: from?.main ?? source, source: from?.dir ?? source, sourceName: from?.name ?? null, target: false };
  };
  return async (dir, folder, source) => {
    const link = await linkOf(dir, folder, source);
    if (!link) return null;
    const project = await once(names, link.main, async () => {
      const file = (await readProjectRecord(link.main))?.file;
      // Never read through a symbolic link to another project: a subfolder, or a "--file" in `.portler/`.
      const own = [link.main, ...(file && isWithin(file, portlerDir(link.main)) ? [file] : [])];
      const real = await Promise.all(own.map((target) => fs.realpath(target).catch(() => undefined)));
      const name = own.every((target, index) => real[index] === target) ? await readProjectName(link.main, file) : undefined;
      return name ?? (await isBareRepository(link.main).catch(() => false) ? bareLabel(link.main) : projectLabel(link.main));
    });
    return { ...link, project };
  };
}

export type FolderState = 'present' | 'gone' | 'unknown';

/** As `clean --global` judges it: only a folder proven missing is gone. */
export async function folderState(dir: string): Promise<FolderState> {
  try {
    await fs.stat(dir);
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unknown';
  }
}

/**
 * What lists of every project (`ps --all`, `down --all`, `volumes --all`) call a project: its folder's name. Two
 * checkouts of one app share their `name:`, but not their folder, and each runs on its own.
 */
export function projectLabel(dir: string): string {
  return path.basename(dir) || dir;
}

/** `dir` with the home folder as `~`, for tables. */
export function home(dir: string): string {
  const homeDir = os.homedir();
  return dir === homeDir || dir.startsWith(`${homeDir}${path.sep}`) ? `~${dir.slice(homeDir.length)}` : dir;
}

export interface RunCopy {
  file: string;
  pids: PidsFile;
  /** 'earlier': what an earlier run left running when the folder's pids.json was made again. */
  kind: 'current' | 'earlier';
}

export interface KnownProject {
  dir: string;
  record?: ProjectRecord;
  copies: RunCopy[];
  /** Holds ports in the global registry. */
  reserved: boolean;
}

/** Plain files in a real folder of the global folder: a link there is nothing Portler made, and never read. */
async function globalJsonFiles(dir: string, problems: string[]): Promise<string[]> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat) return [];
  if (!stat.isDirectory()) {
    problems.push(`${dir} is not a folder; it was not read`);
    return [];
  }
  const names = await fs.readdir(dir).catch((error: Error) => {
    problems.push(`cannot read ${dir}: ${error.message}`);
    return [] as string[];
  });
  return names.filter((name) => name.endsWith('.json')).sort().map((name) => path.join(dir, name));
}

/** undefined when it is no plain file, cannot be read or holds no JSON. */
async function readJsonFile(file: string): Promise<unknown> {
  if (!(await fs.lstat(file).catch(() => null))?.isFile()) return undefined;
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** Every project of the three sources, with what each says. A file that cannot be read becomes a problem, never an error. */
export async function knownProjects(problems: string[]): Promise<KnownProject[]> {
  const projects = new Map<string, KnownProject>();
  const entry = (dir: string): KnownProject => {
    let known = projects.get(dir);
    if (!known) projects.set(dir, (known = { dir, copies: [], reserved: false }));
    return known;
  };

  for (const file of await globalJsonFiles(globalStatePath('projects'), problems)) {
    const value = await readJsonFile(file);
    // Only a record filed under its own project's name counts: anything else is nobody's.
    if (isProjectRecord(value) && path.isAbsolute(value.project) && recordPath(value.project) === file) entry(value.project).record = value;
    // A record removed since the folder was listed is no problem.
    else if (value !== undefined || (await fs.lstat(file).catch(() => null)) !== null) problems.push(`${file} is not a readable project record; it was skipped`);
  }

  for (const file of await globalJsonFiles(globalStatePath('runs'), problems)) {
    const value = await readJsonFile(file);
    const kind = isPidsFile(value) ? runCopyKind(file, value.project) : null;
    if (isPidsFile(value) && kind) entry(value.project).copies.push({ file, pids: value, kind });
    else if (value !== undefined || (await fs.lstat(file).catch(() => null)) !== null) problems.push(`${file} is not a readable copy of a project's pids.json; it was skipped`);
  }

  try {
    const registry = await readRegistry();
    for (const reservation of Object.values(registry.ports)) {
      if (path.isAbsolute(reservation.project)) entry(reservation.project).reserved = true;
    }
  } catch (error) {
    problems.push(`cannot read the port registry: ${(error as Error).message}`);
  }

  return [...projects.values()];
}

/**
 * `clean --global`: forgets the record of a project whose folder is gone and that has no copy of a pids.json left (so
 * nothing of it is known to run). A folder that cannot be checked is kept.
 */
export async function forgetGoneProjectRecords(): Promise<void> {
  const problems: string[] = [];
  const projects = await knownProjects(problems);
  for (const project of projects) {
    if (!project.record || project.copies.length > 0) continue;
    if ((await folderState(project.dir)) === 'gone') await fs.rm(recordPath(project.dir), { force: true }).catch(() => {});
  }
}
