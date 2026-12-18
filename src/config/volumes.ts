import fs from 'node:fs/promises';
import path from 'node:path';
import { fullSlug, slug, SLUG_MAX_LENGTH, VOLUME_SET_SEPARATOR } from './naming.ts';
import { onUnmountedDisk } from '../util/mounts.ts';
import type { DeclaredVolume, DockerConfig, PortlerConfig, ServiceConfig, UnlinkedWorktree } from '../types/index.ts';

/** `name` of an `@name:/path` entry; undefined for bind mounts and plain Docker volumes. */
export function managedVolumeName(volumeEntry: string): string | undefined {
  if (!volumeEntry.startsWith('@')) return undefined;
  const parts = volumeEntry.split(':');
  if (parts.length < 2) return undefined;
  return parts[0]!.slice(1);
}

/** An `@name:/path` entry as Docker sees it: name normalized as at creation (`@Data Store` is `data-store`), path cleaned as Docker does. */
export function managedVolumeMount(volumeEntry: string): { name: string; destination: string } | undefined {
  const rawName = managedVolumeName(volumeEntry);
  if (rawName === undefined) return undefined;
  const name = normalizeVolumeToken(rawName, `volume name in "${volumeEntry}"`);
  const destination = path.posix.normalize(volumeEntry.split(':')[1]!).replace(/(.)\/+$/, '$1');
  return { name, destination };
}

/** A volume or volume set name, slugged for a Docker volume name. Throws on "--" or no ASCII alphanumeric. */
export function normalizeVolumeToken(raw: string, what: string): string {
  const trimmed = raw.trim();
  const value = slug(trimmed);
  if (!trimmed) throw new Error(`${what} must not be empty`);
  // Otherwise slug() would fall back to "project" and map unrelated names to one volume.
  if (!/[A-Za-z0-9]/.test(trimmed)) {
    throw new Error(`${what} "${raw}" must contain at least one ASCII letter or digit`);
  }
  if (value.includes(VOLUME_SET_SEPARATOR)) {
    throw new Error(`${what} "${raw}" must not contain "${VOLUME_SET_SEPARATOR}" (reserved for volume set variants)`);
  }
  return value;
}

/** Normalize the --volume-set flag / PORTLER_VOLUME_SET value (undefined when unset). Throws on more than 40 characters. */
export function normalizeVolumeSet(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = normalizeVolumeToken(raw, 'volume set');
  // slug() cuts it, so two sets differing only after the cut would share data. Declared volume names that
  // collide this way are refused by collectDeclaredVolumes.
  if (fullSlug(raw.trim()).length > SLUG_MAX_LENGTH) {
    throw new Error(
      `volume set "${raw}" is longer than ${SLUG_MAX_LENGTH} characters; use a shorter name ` +
        `(Portler used to cut it, so data of earlier runs with it is in the set "${value}")`,
    );
  }
  return value;
}

/** Normalize a `--pvc-size` volume key (`@name`, `name`, or `name--set`) to match Portler's normalized managed volume keys. */
export function normalizePvcSizeKey(raw: string): string {
  const stripped = raw.startsWith('@') ? raw.slice(1) : raw;
  const separatorIndex = stripped.indexOf(VOLUME_SET_SEPARATOR);
  if (separatorIndex === -1) {
    return normalizeVolumeToken(stripped, '--pvc-size volume name');
  }
  const volumePart = stripped.slice(0, separatorIndex);
  const setPart = stripped.slice(separatorIndex + VOLUME_SET_SEPARATOR.length);
  return `${normalizeVolumeToken(volumePart, '--pvc-size volume name')}${VOLUME_SET_SEPARATOR}${normalizeVolumeToken(setPart, '--pvc-size volume set')}`;
}

/** Every `@name` volume of all services, `docker:` overrides included. Throws on names that collide. */
export function collectDeclaredVolumes(services: Record<string, ServiceConfig>): DeclaredVolume[] {
  const servicesByVolume = new Map<string, Set<string>>();
  const rawNameByVolume = new Map<string, string>();

  const collect = (serviceName: string, docker: DockerConfig | undefined): void => {
    for (const volumeEntry of docker?.volumes ?? []) {
      const rawName = managedVolumeName(volumeEntry);
      if (rawName === undefined) continue;
      const name = normalizeVolumeToken(rawName, `services.${serviceName} volume name`);
      const priorRawName = rawNameByVolume.get(name);
      if (priorRawName !== undefined && priorRawName.trim() !== rawName.trim()) {
        throw new Error(
          `managed volume names "${priorRawName}" and "${rawName}" both normalize to "${name}"; rename one to avoid sharing data unintentionally`,
        );
      }
      rawNameByVolume.set(name, rawName);
      const users = servicesByVolume.get(name) ?? new Set<string>();
      users.add(serviceName);
      servicesByVolume.set(name, users);
    }
  };

  for (const [serviceName, service] of Object.entries(services)) {
    collect(serviceName, service.docker);
    collect(serviceName, service.dockerModeOverride);
  }

  return [...servicesByVolume.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, users]) => ({ name, services: [...users].sort() }));
}

/** A checkout made from another one: a linked git worktree, or a Workler clone (`workler.root` in `.git/config`). */
export interface LinkedCheckout {
  kind: 'worktree' | 'clone';
  /** The same project directory in the checkout it was made from (a bare repository's directory for its worktrees). */
  source: string;
  /** The root of that checkout. */
  root: string;
  /** The Workler workspace's name, or the folder name of a git worktree. */
  name: string;
  /** A git worktree's private git dir, which holds its HEAD. */
  gitDir?: string;
  /** A Workler workspace made with `--target`: its folder can be anywhere, not only in the source's `.workspaces/`. */
  target?: true;
}

/** Reads git's files, never runs git. Undefined for a main checkout, outside git, and when the files cannot be read.
 * `onUntrusted` gets one line when a link names another checkout that does not confirm it, and for a git worktree whose
 * link git cannot follow (moved before `git worktree repair`) why Portler makes no volumes for it. */
export async function resolveLinkedCheckout(
  projectDir: string,
  onUntrusted?: (message: string, unlinked?: UnlinkedWorktree) => void,
): Promise<LinkedCheckout | undefined> {
  try {
    let checkoutRoot = projectDir;
    for (;;) {
      const stat = await fs.stat(path.join(checkoutRoot, '.git')).catch(() => undefined);
      if (stat?.isDirectory()) return await worklerClone(checkoutRoot, projectDir, onUntrusted);
      if (stat?.isFile()) break;
      const parent = path.dirname(checkoutRoot);
      if (parent === checkoutRoot) return undefined;
      checkoutRoot = parent;
    }

    // git: a linked worktree's `.git` file names its private git dir, whose `commondir` file names the shared
    // one. A submodule's git dir has no `commondir`.
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(path.join(checkoutRoot, '.git'), 'utf8'));
    if (!match) return undefined;
    const gitDir = path.resolve(checkoutRoot, match[1]!);
    if (path.basename(path.dirname(gitDir)) === 'worktrees' && (await missing(gitDir))) {
      // A worktree made with `--relative-paths` and moved to another depth, one whose main checkout moved, or a copy
      // on a machine without the main checkout, which stays a project of its own: only a warning.
      onUntrusted?.(
        `${checkoutRoot}/.git names git's worktree entry ${gitDir}, which does not exist. On a copy without its main checkout that is ` +
          `expected; if the worktree or its main checkout was moved, run "git worktree repair ${shellWord(checkoutRoot)}" in the main checkout before "portler up".`,
      );
      return undefined;
    }
    const commonDir = path.resolve(gitDir, (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim());
    // The back-pointer counts only inside the common dir's own `worktrees/`: a folder could ship its own git dir.
    const inWorktrees = await samePath(path.dirname(gitDir), path.join(commonDir, 'worktrees'));
    if (!inWorktrees || !(await gitDirPointsBack(gitDir, checkoutRoot))) {
      // Only where a repair would link it: a `--separate-git-dir` main checkout is never a source.
      const oldRoot = inWorktrees && (await mainCheckout(commonDir)) !== undefined ? await movedFrom(gitDir) : undefined;
      if (oldRoot !== undefined) {
        const repair = `git -C ${shellWord(checkoutRoot)} worktree repair`;
        onUntrusted?.(`${checkoutRoot} looks like a git worktree moved from ${oldRoot} (git's entry still names that folder). If it is, run: ${repair}`, {
          reason:
            `${checkoutRoot} looks like a git worktree moved from ${oldRoot}: git's entry still names that folder. If it is, run "${repair}" ` +
            `first, so the main checkout can track its volumes. If ${oldRoot} still exists on a disk that is not connected, connect it instead. ` +
            'If this folder is no worktree, remove its .git file.',
          from: path.join(oldRoot, path.relative(checkoutRoot, projectDir)),
        });
        return undefined;
      }
      onUntrusted?.(
        `${checkoutRoot} is not confirmed as a git worktree of ${commonDir} (git's entry there does not point back to it), so it ` +
          `gets its own volumes and secrets. If it is a worktree that was moved, run: git -C ${checkoutRoot} worktree repair`,
      );
      return undefined;
    }
    const mainRoot = await mainCheckout(commonDir);
    if (mainRoot === undefined) return undefined;
    return { kind: 'worktree', root: mainRoot, source: path.join(mainRoot, path.relative(checkoutRoot, projectDir)), name: path.basename(checkoutRoot), gitDir };
  } catch {
    return undefined;
  }
}

// A `.git` file or config anyone can write (a downloaded folder) must not link it to another project, whose data it
// would copy and whose secrets it would read. Like git, trust the link only when the other side names this checkout.

/** git: `<gitDir>/gitdir` holds the path of the worktree's `.git` file (relative to gitDir with `--relative-paths`). */
async function gitDirPointsBack(gitDir: string, checkoutRoot: string): Promise<boolean> {
  const text = await fs.readFile(path.join(gitDir, 'gitdir'), 'utf8').catch(() => undefined);
  if (text === undefined) return false;
  // The folders, not the `.git` entries: a `.git` symlink to a real worktree's `.git` would resolve to that one.
  const named = path.resolve(gitDir, text.trim());
  return path.basename(named) === '.git' && (await samePath(path.dirname(named), checkoutRoot));
}

/** The main checkout of a repository's common dir: the folder holding `.git`, or a bare repository itself. Undefined
 * for a main checkout made with `git init --separate-git-dir`, which git's files do not name. */
async function mainCheckout(commonDir: string): Promise<string | undefined> {
  if (path.basename(commonDir) === '.git') return path.dirname(commonDir);
  const gitConfig = await fs.readFile(path.join(commonDir, 'config'), 'utf8').catch(() => '');
  return /^\s*bare\s*=\s*true\s*$/im.test(gitConfig) ? commonDir : undefined;
}

async function missing(file: string): Promise<boolean> {
  return fs.stat(file).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
}

/** The worktree folder git's entry names, when it no longer exists; undefined while it exists or cannot be checked. */
async function movedFrom(gitDir: string): Promise<string | undefined> {
  const text = await fs.readFile(path.join(gitDir, 'gitdir'), 'utf8').catch(() => undefined);
  if (text === undefined) return undefined;
  const named = path.resolve(gitDir, text.trim());
  if (path.basename(named) !== '.git') return undefined;
  const folder = path.dirname(named);
  // On a disk that is not mounted, this folder may be a copy of it: a repair would take git's entry from it. An empty
  // folder above it is more likely the one the worktree was moved out of.
  return (await missing(folder)) && !(await onUnmountedDisk(folder, { emptyFolder: false })) ? folder : undefined;
}

/** A path as one shell word, for a command in a message. */
function shellWord(value: string): string {
  return /^[\w./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

async function samePath(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([left, right].map((file) => fs.realpath(file).catch(() => path.resolve(file))));
  return a === b;
}

function configSection(gitConfig: string, header: RegExp): string[] {
  const sections: string[] = [];
  let current: string[] | undefined;
  for (const line of gitConfig.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      current = header.test(line) ? [] : undefined;
      if (current) sections.push('');
      continue;
    }
    if (current) sections[sections.length - 1] += `${line}\n`;
  }
  return sections;
}

function configValue(section: string, key: string): string | undefined {
  const raw = new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*(.*?)[ \\t]*$`, 'im').exec(section)?.[1];
  return raw === undefined ? undefined : raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
}

// Workler writes `[workler] root = <source checkout>` into a clone's `.git/config`. The source confirms it the way
// Workler does: a clone sits in its `.workspaces/<name>` (`.worktrees/` up to Workler 0.4), a `--target` clone is
// listed as `[workler-workspace "<name>"] path` in its config (Workler 0.5+), and a project group's member sits at
// `<group>/.workspaces/<workspace>/<project>` with `<group>/<project>` as its source.
async function worklerClone(checkoutRoot: string, projectDir: string, onUntrusted?: (message: string) => void): Promise<LinkedCheckout | undefined> {
  const gitConfig = await fs.readFile(path.join(checkoutRoot, '.git', 'config'), 'utf8').catch(() => '');
  const workler = configSection(gitConfig, /^\s*\[workler\]\s*$/i).join('');
  const root = configValue(workler, 'root');
  if (root === undefined || !path.isAbsolute(root) || path.resolve(root) === checkoutRoot) return undefined;
  const name = configValue(workler, 'name') || path.basename(checkoutRoot);
  const listed = await sourceListsClone(path.resolve(root), checkoutRoot, workler);
  if (!listed) {
    onUntrusted?.(
      `${checkoutRoot} names ${root} as its Workler source (workler.root), but ${root} does not list it as a workspace, so it gets ` +
        `its own volumes and secrets. If it is a Workler workspace made with --target, run: ` +
        `git -C ${root} config workler-workspace.${name}.path ${checkoutRoot}`,
    );
    return undefined;
  }
  return { kind: 'clone', root: path.resolve(root), source: path.join(path.resolve(root), path.relative(checkoutRoot, projectDir)), name, ...(listed === 'target' ? { target: true as const } : {}) };
}

/** A group's project path as Workler keeps it: normalized, with no trailing slash. */
function projectPath(project: string): string {
  return path.normalize(project).replace(/[\\/]+$/, '');
}

/** Whether a Workler project group's .workler has a `project <path>` line for `project`. */
async function groupListsProject(group: string, project: string): Promise<boolean> {
  const text = await fs.readFile(path.join(group, '.workler'), 'utf8').catch(() => '');
  return text.split(/\r?\n/).some((line) => {
    const match = /^\s*project\s+(?:"([^"]+)"|'([^']+)'|([^\s#]+))\s*(?:#.*)?$/.exec(line);
    const listed = match?.[1] ?? match?.[2] ?? match?.[3];
    return listed !== undefined && projectPath(listed) === projectPath(project);
  });
}

/** How the source lists the clone: in a `.workspaces/` folder, or by path (`--target`). */
async function sourceListsClone(root: string, checkoutRoot: string, workler: string): Promise<'workspaces' | 'target' | undefined> {
  const parent = path.dirname(checkoutRoot);
  if ((await samePath(parent, path.join(root, '.workspaces'))) || (await samePath(parent, path.join(root, '.worktrees')))) return 'workspaces';

  // The group and project come from the clone's own config, so only real folders count: the source must really sit at
  // `<group>/<project>` and the clone at `<group>/.workspaces/<workspace>/<project>`, with no symlink standing in, and
  // the group's own .workler must list the project.
  const group = configValue(workler, 'group');
  const project = configValue(workler, 'groupProject');
  if (group !== undefined && project !== undefined && path.isAbsolute(group) && !path.isAbsolute(project) && !project.split(/[\\/]/).includes('..') && (await groupListsProject(group, project))) {
    const [realGroup, realRoot, realCheckout] = await Promise.all([group, root, checkoutRoot].map((dir) => fs.realpath(dir).catch(() => undefined)));
    if (realGroup !== undefined && realRoot !== undefined && realCheckout !== undefined && path.relative(realGroup, realRoot) === projectPath(project)) {
      const inWorkspace = path.relative(realGroup, realCheckout).split(path.sep);
      if (['.workspaces', '.worktrees'].includes(inWorkspace[0]!) && inWorkspace.slice(2).join(path.sep) === projectPath(project)) return 'workspaces';
    }
  }

  const repository = await gitRepository(root).catch(() => undefined);
  const sourceConfig = repository ? await fs.readFile(path.join(repository.commonDir, 'config'), 'utf8').catch(() => '') : '';
  const clones = configSection(sourceConfig, /^\s*\[workler-workspace\s+"[^"]*"\]\s*$/i).map((section) => configValue(section, 'path'));
  return (await Promise.all(clones.map((clone) => clone !== undefined && path.isAbsolute(clone) && samePath(clone, checkoutRoot)))).includes(true) ? 'target' : undefined;
}

/** The git repository holding `dir`: its common dir (`.git`, a linked worktree's shared one, or a bare repository)
 * and its top (the folder holding `.git`, or the bare repository). Undefined outside a repository; throws when git's
 * files cannot be read. */
export async function gitRepository(dir: string): Promise<{ commonDir: string; top: string } | undefined> {
  for (let current = dir; ; current = path.dirname(current)) {
    const dotGit = path.join(current, '.git');
    const stat = await fs.stat(dotGit).catch(absentOnly);
    if (stat?.isDirectory()) return { commonDir: dotGit, top: current };
    if (stat?.isFile()) {
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(dotGit, 'utf8'));
      if (!match) throw new Error(`${dotGit} names no gitdir`);
      const gitDir = path.resolve(current, match[1]!);
      const common = await fs.readFile(path.join(gitDir, 'commondir'), 'utf8').catch(absentOnly);
      return { commonDir: common === undefined ? gitDir : path.resolve(gitDir, common.trim()), top: current };
    }
    if (await isBareRepository(current)) return { commonDir: current, top: current };
    if (path.dirname(current) === current) return undefined;
  }
}

// Only a missing file (or a folder of that name, like a project's `config/`) means "not here": a file that cannot be
// read stops the walk, so it never finds an outer repository.
function absentOnly(error: NodeJS.ErrnoException): undefined {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR') return undefined;
  throw error;
}

// git takes a folder as a repository when it has HEAD, objects/ and refs/; `bare = true` makes it a bare one.
export async function isBareRepository(dir: string): Promise<boolean> {
  // A FIFO of that name would block the read.
  if (!(await fs.stat(path.join(dir, 'config')).catch(absentOnly))?.isFile()) return false;
  const gitConfig = (await fs.readFile(path.join(dir, 'config'), 'utf8').catch(absentOnly)) ?? '';
  if (!/^\s*bare\s*=\s*true\s*$/im.test(gitConfig)) return false;
  const [head, objects, refs] = await Promise.all(['HEAD', 'objects', 'refs'].map((name) => fs.stat(path.join(dir, name)).catch(() => undefined)));
  return head?.isFile() === true && objects?.isDirectory() === true && refs?.isDirectory() === true;
}

/** Where a linked git worktree shares `@` volumes when `worktrees.volumes` is `share`: resolveLinkedCheckout's source. */
export async function resolveVolumeRoot(projectDir: string): Promise<string> {
  const linked = await resolveLinkedCheckout(projectDir);
  return linked?.kind === 'worktree' ? linked.source : projectDir;
}

/** The volume root of releases (--prod, renders): only a worktree whose `.git` file sits in projectDir and points into
 * `<main>/.git/worktrees/` shares the main checkout's. Kept so a deployment's volume names stay the same: where
 * anything is at that main path, its entry must point back (a folder cannot claim a project there); a copy on a
 * machine where that path is missing or empty (a server) keeps the name. */
export async function releaseVolumeRoot(projectDir: string): Promise<string> {
  try {
    const gitPath = path.join(projectDir, '.git');
    if (!(await fs.stat(gitPath)).isFile()) return projectDir;

    const match = /^gitdir:\s*(.+)\s*$/m.exec(await fs.readFile(gitPath, 'utf8'));
    if (!match) return projectDir;

    const gitDir = path.resolve(projectDir, match[1]!);
    const worktreeMatch = /^(.*)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/.exec(gitDir);
    if (!worktreeMatch) return projectDir;
    // A folder with anything in it may be a project (also one with no `.git` of its own, in a subfolder or outside git).
    const entries = await fs.readdir(worktreeMatch[1]!).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' || error.code === 'ENOTDIR' ? [] : undefined));
    return entries?.length === 0 || (await gitDirPointsBack(gitDir, projectDir)) ? worktreeMatch[1]! : projectDir;
  } catch {
    return projectDir;
  }
}

/** The config for --prod and renders: the release volume root, and no copying from a linked checkout's source. */
export function withReleaseVolumeRoot<T extends Pick<PortlerConfig, 'volumeRoot' | 'releaseVolumeRoot' | 'checkoutSource'>>(config: T): T {
  if (config.releaseVolumeRoot === undefined && config.checkoutSource === undefined) return config;
  const { releaseVolumeRoot: root, checkoutSource: _source, ...rest } = config;
  return { ...rest, volumeRoot: root ?? config.volumeRoot } as T;
}

/** `docker volume create` label arguments that let Portler find its volumes later. */
export function volumeLabelArgs(volumeRoot: string, volumeName: string, volumeSet?: string, source?: string): string[] {
  const args = ['--label', `portler.project=${volumeRoot}`, '--label', `portler.volume=${volumeName}`];
  if (volumeSet) args.push('--label', `portler.volume-set=${volumeSet}`);
  if (source) args.push('--label', `${SOURCE_LABEL}=${source}`);
  return args;
}

/** On a linked checkout's volumes: the checkout it was made from, so `portler volumes` there lists them. */
export const SOURCE_LABEL = 'portler.source';
