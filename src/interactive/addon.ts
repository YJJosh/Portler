/**
 * The interactive app as an add-on of the standalone binary: one JavaScript file per Portler version in the global
 * folder, `interactive/<version>/app.js`, that the binary runs with the Node.js it has inside (`portler __interactive`).
 * See docs/reference/generated-files.md. scripts/build-interactive.ts builds the file.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { compileFunction } from 'node:vm';
import { VERSION } from '../constants.ts';
import { globalPortlerDir, globalStatePath } from '../ports/locations.ts';
import { contentLength, downloadVerified, fetchText, RequestTimeoutError } from '../runtime/http.ts';
import { checksumFor, isVersion, releaseFiles } from '../update/index.ts';
import { removeStaleStages, withStage } from '../update/stage.ts';

/** The app's name among the files of a release. */
export const ADDON_FILE = 'portler-interactive.js';
const APP = 'app.js';
const STAGE_PREFIX = '.install-';
/** Far larger than the app (under 1 MB). */
const MAX_ADDON_BYTES = 32 * 1024 ** 2;
const LOOKUP_TIMEOUT_MS = 15_000;

/** The first line of the app file: which Portler it belongs to. */
export function addonHeader(version: string): string {
  return `// portler-interactive for portler ${version}`;
}

export function addonPath(version: string): string {
  return globalStatePath('interactive', version, APP);
}

/** The folders the app file of `version` lies in, the outer one first. */
function addonFolders(version: string): string[] {
  return [globalStatePath('interactive'), path.dirname(addonPath(version))];
}

/** Why `stat` must not be trusted with code Portler runs, or undefined when it may. */
function distrust(stat: Stats): string | undefined {
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid && stat.uid !== 0) return `belongs to another user (uid ${stat.uid})`;
  return (stat.mode & 0o022) !== 0 ? 'can be changed by other users' : undefined;
}

/** What to do about a file or folder readAddon refuses. Root cannot install into another user's folder. */
function remedy(stat: Stats): string {
  return process.getuid?.() === 0 && stat.uid !== 0 ? 'run portler as that user, not as root' : 'delete it, then run "portler interactive install"';
}

/** The app file of `version`, or undefined when there is none. Throws on one Portler must not run. */
export function readAddon(version = VERSION): { file: string; code: string; bytes: number } | undefined {
  const file = addonPath(version);
  for (const folder of addonFolders(version)) {
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    const problem = stat.isDirectory() ? distrust(stat) : 'is not a folder';
    if (problem) throw new Error(`cannot use the interactive app: ${folder} ${problem}; ${remedy(stat)}`);
  }
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`cannot read the interactive app ${file}: ${(error as Error).message}; "portler interactive install" installs it again`);
  }
  try {
    const stat = fstatSync(fd);
    const problem = !stat.isFile() || stat.size > MAX_ADDON_BYTES ? 'is not the file Portler installed' : distrust(stat);
    if (problem) throw new Error(`the interactive app ${file} ${problem}; ${remedy(stat)}`);
    const code = readFileSync(fd, 'utf8');
    const wrong = headerProblem(code, version);
    if (wrong) throw new Error(`${file} ${wrong}; "portler interactive install" installs the matching one`);
    return { file, code, bytes: stat.size };
  } finally {
    closeSync(fd);
  }
}

/** What is wrong with the first line of an app file for `version`, or undefined when it is right. */
function headerProblem(code: string, version: string): string | undefined {
  if (code.startsWith(`${addonHeader(version)}\n`)) return undefined;
  const other = /^\/\/ portler-interactive for portler (\S{1,40})\n/.exec(code)?.[1];
  return other === undefined ? 'is not the interactive app' : `is the interactive app of portler ${JSON.stringify(other)}, not of ${version}`;
}

/** The Portler versions whose app file lies in the global folder. */
export function addonVersions(): string[] {
  const root = globalStatePath('interactive');
  try {
    if (!lstatSync(root).isDirectory()) return [];
    return readdirSync(root)
      .filter((name) => isVersion(name) && lstatSync(path.join(root, name)).isDirectory() && lstatSync(path.join(root, name, APP), { throwIfNoEntry: false })?.isDirectory() === false)
      .sort();
  } catch {
    return [];
  }
}

/** What a release offers: the app's checksum, and its size when the server says it. */
export interface AddonRelease {
  version: string;
  sha256: string;
  bytes: number | undefined;
}

/** Asks the release `version` for its app. Throws when it has none. */
export async function lookupAddon(version: string): Promise<AddonRelease> {
  const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const inTime = async <T>(answer: Promise<T>): Promise<T> => {
    try {
      return await answer;
    } catch (error) {
      throw error instanceof RequestTimeoutError ? new Error(`${error.message} did not answer within ${LOOKUP_TIMEOUT_MS / 1000} s`) : error;
    }
  };
  const sums = await inTime(fetchText(`${releaseFiles(version)}/SHA256SUMS`, signal));
  if (!sums.split('\n').some((line) => line.trim().endsWith(ADDON_FILE))) {
    throw new Error(`the release ${version} of portler has no interactive app (no ${ADDON_FILE} in its SHA256SUMS)`);
  }
  const sha256 = checksumFor(sums, ADDON_FILE);
  return { version, sha256, bytes: await inTime(contentLength(`${releaseFiles(version)}/${ADDON_FILE}`, signal)) };
}

/** Why root must not write the app into the global folder, or undefined when Portler may. Root would leave files there
 * that their user cannot replace. */
export async function rootProblem(): Promise<string | undefined> {
  if (process.getuid?.() !== 0) return undefined;
  let dir = globalPortlerDir();
  for (;;) {
    const stat = statSync(dir, { throwIfNoEntry: false });
    if (stat) return stat.uid === 0 ? undefined : `${dir} belongs to another user (uid ${stat.uid}); run "portler interactive install" as that user, not as root`;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

async function ownFolder(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  const problem = stat.isDirectory() ? distrust(stat) : 'is not a folder';
  if (problem) throw new Error(`${dir} ${problem}; delete it and try again`);
}

/**
 * Downloads the app of `release` and puts it in place once it matches its checksum and names that version. Renamed into
 * place, so a failure, an interrupt or a second install at the same time never leaves half a file.
 */
export async function installAddon(release: AddonRelease): Promise<string> {
  const root = globalStatePath('interactive');
  await ownFolder(root);
  return withStage(root, STAGE_PREFIX, async (stage) => {
    const staged = path.join(stage, APP);
    await downloadVerified(`${releaseFiles(release.version)}/${ADDON_FILE}`, staged, { algorithm: 'sha256', hex: release.sha256 });
    if ((await fs.stat(staged)).size > MAX_ADDON_BYTES) throw new Error(`${ADDON_FILE} is larger than ${MAX_ADDON_BYTES / 1024 ** 2} MiB; nothing was installed`);
    const wrong = headerProblem(await fs.readFile(staged, 'utf8'), release.version);
    if (wrong) throw new Error(`the downloaded ${ADDON_FILE} ${wrong}; nothing was installed`);
    // The umask may let a group write.
    await fs.chmod(staged, 0o600);
    const file = addonPath(release.version);
    await ownFolder(path.dirname(file));
    await fs.rename(staged, file);
    return file;
  });
}

/** Deletes the app file of `version` and its folders once empty; false when there was none. Never follows a link. */
export function removeAddon(version: string): boolean {
  const folders = addonFolders(version);
  if (folders.some((folder) => !lstatSync(folder, { throwIfNoEntry: false })?.isDirectory())) return false;
  rmSync(addonPath(version), { force: true });
  for (const folder of folders.reverse()) {
    try {
      rmdirSync(folder);
    } catch {
      break;
    }
  }
  return true;
}

/** Deletes every app file, and what a killed install left. Returns the Portler versions they were for. */
export async function removeAddons(): Promise<string[]> {
  const root = globalStatePath('interactive');
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  await removeStaleStages(root, STAGE_PREFIX);
  const versions = addonVersions();
  for (const version of versions) removeAddon(version);
  return versions;
}

/** The hidden `__interactive` command: runs the app file of this Portler in this process, with only Node's own modules. */
export function runAddon(args: readonly string[]): void {
  const addon = readAddon();
  if (!addon) throw new Error('the interactive app is not installed; run "portler interactive install"');
  process.argv = [process.execPath, addon.file, ...args];
  const builtin = (id: string): unknown => {
    if (!isBuiltin(id)) throw new Error(`the interactive app asked for ${JSON.stringify(id)}, which is not part of Node.js`);
    return process.getBuiltinModule(id);
  };
  const module = { exports: {} };
  // The bytes that were just checked, not the file a second time.
  compileFunction(addon.code, ['require', 'module', 'exports', '__filename', '__dirname'], { filename: addon.file })(builtin, module, module.exports, addon.file, path.dirname(addon.file));
}
