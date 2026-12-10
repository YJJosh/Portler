// Volumes of the linked checkouts (git worktrees, Workler clones) of a repository: `portler volumes` lists them with
// their checkout, and `portler volumes prune` deletes those whose checkout is gone. Development only.
import fs from 'node:fs/promises';
import path from 'node:path';
import { projectVolumePrefix, VOLUME_SET_SEPARATOR, volumeScope } from '../config/index.ts';
import { gitRepository, isBareRepository, SOURCE_LABEL } from '../config/volumes.ts';
import { shellQuote } from '../process/docker.ts';
import { engineCommandHint } from '../process/engine.ts';
import { parseInspectLabels, PROJECT_LABEL } from '../process/ownership.ts';
import { dockerOrThrow, ensureDockerRunning, runDocker } from './docker.ts';
import type { PortlerConfig } from '../types/index.ts';

/** `here`: this checkout. `missing`: the folder is gone, but git still lists the worktree, or it may be on a disk that
 * is not mounted (onUnmountedDisk). `gone`: neither. */
export type CheckoutStatus = 'here' | 'exists' | 'missing' | 'gone';

export interface CheckoutVolume {
  fullName: string;
  name: string;
  volumeSet?: string;
  checkout: string;
  status: CheckoutStatus;
  usedBy: Array<{ container: string; checkout: string }>;
}

/** The checkout whose linked checkouts' volumes this one sees: the one it was made from, else itself. */
export function repositoryRoot(config: PortlerConfig): string {
  return config.checkoutSource ?? volumeScope(config).owner;
}

// git: `<common dir>/worktrees/<id>/gitdir` holds the path of each linked worktree's `.git` file (relative to that
// directory with `--relative-paths`) until `git worktree remove` or `git worktree prune` deletes the entry.
// Undefined when the repository or git's files cannot be read (a source that is offline too): then no worktree
// counts as gone.
async function registeredWorktrees(repoRoot: string): Promise<string[] | undefined> {
  const state = await pathState(repoRoot);
  if (state === 'unknown') return undefined;
  const repository = await gitRepository(repoRoot).catch(() => undefined);
  if (repository === undefined) return undefined;
  // git's own folder must be there: one on a disk that is offline would read as "no worktrees".
  if ((await pathState(path.join(repository.commonDir, 'HEAD'))) !== 'present') return undefined;
  // A missing source is only fine inside a bare repository (also one named `.git`), which has no `apps/web` of its own.
  const bare = repository.commonDir === repository.top || (await isBareRepository(repository.commonDir).catch(() => false));
  if (state === 'absent' && !(bare && repoRoot.startsWith(`${repository.top}${path.sep}`))) return undefined;
  const worktrees = path.join(repository.commonDir, 'worktrees');
  const entries = await fs.readdir(worktrees).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? [] : undefined));
  if (entries === undefined) return undefined;
  const roots = await Promise.all(
    entries.map((entry) =>
      fs.readFile(path.join(worktrees, entry, 'gitdir'), 'utf8').then((text) => path.dirname(path.resolve(worktrees, entry, text.trim())), () => undefined),
    ),
  );
  return roots.every((root) => root !== undefined) ? roots : undefined;
}

/** `unknown` when the path cannot be checked (no permission): not proof that it is gone. */
async function pathState(target: string): Promise<'present' | 'absent' | 'unknown'> {
  try {
    await fs.stat(target);
    return 'present';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
  }
}

/** Where `repoRoot` sits in its repository ('' at the top, `apps/web` for a portler.yml there): a linked checkout's
 * portler.yml sits at the same place in it. */
async function subfolderInRepository(repoRoot: string): Promise<string> {
  const repository = await gitRepository(repoRoot).catch(() => undefined);
  if (repository === undefined) return '';
  const relative = path.relative(repository.top, repoRoot);
  return relative.startsWith('..') || path.isAbsolute(relative) ? '' : relative;
}

// Where systems mount removable and extra disks, with the folders between root and disk: macOS removes
// `/Volumes/<disk>` on unmount, udisks `/media/<user>/<disk>` and `/run/media/<user>/<disk>`.
const MOUNT_ROOTS: ReadonlyArray<[root: string, depth: number]> = [['/Volumes', 0], ['/mnt', 0], ['/media', 1], ['/run/media', 1]];

/** A missing folder may be on a disk that is not mounted: its nearest existing folder is empty (a Linux mount point),
 * cannot be read, or is where a disk would be mounted (MOUNT_ROOTS) or above it. */
async function onUnmountedDisk(missing: string): Promise<boolean> {
  let ancestor = path.dirname(missing);
  while ((await pathState(ancestor)) === 'absent' && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
  const entries = await fs.readdir(ancestor).catch(() => undefined);
  if (entries === undefined || entries.length === 0) return true;
  // The disk's own folder is gone when the nearest existing one is at or above where it would be; the root may be gone too.
  return MOUNT_ROOTS.some(([root, depth]) => {
    if (!missing.startsWith(`${root}${path.sep}`)) return false;
    const below = path.relative(root, ancestor);
    return below === '' || below.startsWith('..') || below.split(path.sep).length <= depth;
  });
}

async function checkoutStatus(
  config: PortlerConfig,
  checkout: string,
  subfolder: string,
  registered: () => Promise<string[] | undefined>,
): Promise<CheckoutStatus> {
  if (checkout === config.projectDir) return 'here';
  const state = await pathState(checkout);
  if (state === 'present') return 'exists';
  const top = subfolder !== '' && checkout.endsWith(`${path.sep}${subfolder}`) ? checkout.slice(0, -subfolder.length - 1) : checkout;
  if (state === 'unknown' || (top !== checkout && (await pathState(top)) !== 'absent')) return 'missing';
  if (await onUnmountedDisk(top)) return 'missing';
  const roots = await registered();
  const known = roots === undefined || roots.some((root) => checkout === root || checkout.startsWith(`${root}${path.sep}`));
  return known ? 'missing' : 'gone';
}

async function usersOf(fullName: string): Promise<Array<{ container: string; checkout: string }>> {
  const output = await dockerOrThrow(['ps', '--filter', `volume=${fullName}`, '--format', `{{.Names}}\t{{.Label "${PROJECT_LABEL}"}}`]);
  return output
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [container = '', checkout = ''] = line.split('\t');
      return { container: container.trim(), checkout };
    });
}

async function volumeLabels(fullName: string): Promise<Record<string, string> | null> {
  const result = await runDocker(['volume', 'inspect', '--format', '{{json .Labels}}', fullName]);
  if (result.code !== 0) return null;
  return parseInspectLabels(result.stdout);
}

/** Volumes Portler made for other checkouts of this repository (labelled SOURCE_LABEL with repositoryRoot). */
/** `users: false` skips the containers that use each volume (usedBy stays empty), for a count. */
export async function linkedCheckoutVolumes(config: PortlerConfig, options: { users?: boolean } = {}): Promise<CheckoutVolume[]> {
  if (config.production) return [];
  const root = repositoryRoot(config);
  const names = (await dockerOrThrow(['volume', 'ls', '--filter', `label=${SOURCE_LABEL}=${root}`, '--format', '{{.Name}}']))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  let registered: Promise<string[] | undefined> | undefined;
  const subfolder = names.length === 0 ? '' : await subfolderInRepository(root);
  const volumes: CheckoutVolume[] = [];
  for (const fullName of names) {
    const labels = await volumeLabels(fullName);
    const checkout = labels?.[PROJECT_LABEL];
    if (!checkout || labels[SOURCE_LABEL] !== root) continue;
    // Only what Portler named for that checkout: a label alone is no proof.
    const prefix = projectVolumePrefix(checkout);
    if (!fullName.startsWith(prefix)) continue;
    const rest = fullName.slice(prefix.length);
    const separator = rest.indexOf(VOLUME_SET_SEPARATOR);
    volumes.push({
      fullName,
      name: separator === -1 ? rest : rest.slice(0, separator),
      ...(separator === -1 ? {} : { volumeSet: rest.slice(separator + VOLUME_SET_SEPARATOR.length) }),
      checkout,
      status: await checkoutStatus(config, checkout, subfolder, () => (registered ??= registeredWorktrees(root))),
      usedBy: options.users === false ? [] : await usersOf(fullName),
    });
  }
  return volumes.sort((left, right) => left.checkout.localeCompare(right.checkout) || left.fullName.localeCompare(right.fullName));
}

/**
 * Lists the volumes of linked checkouts that are gone, and deletes them with `yes`. Skips one a container still
 * uses (printing the command that stops it), and re-checks its labels right before deleting it. Returns the exit code.
 */
export async function pruneCheckoutVolumes(config: PortlerConfig, yes: boolean): Promise<number> {
  if (config.production) throw new Error('"portler volumes prune" works on development volumes only; it does not take --prod');
  await ensureDockerRunning();
  const root = repositoryRoot(config);
  const gone = (await linkedCheckoutVolumes(config)).filter((volume) => volume.status === 'gone');
  if (gone.length === 0) {
    process.stdout.write(`[portler] no volumes of removed checkouts of ${root}\n`);
    return 0;
  }

  const removable: CheckoutVolume[] = [];
  for (const volume of gone) {
    process.stdout.write(`[portler] ${volume.fullName} of ${volume.checkout}, which no longer exists\n`);
    if (volume.usedBy.length > 0) {
      const containers = volume.usedBy.map((user) => user.container);
      process.stdout.write(`[portler]     still used by ${containers.join(', ')}; stop it with: ${engineCommandHint()} stop ${containers.map(shellQuote).join(' ')}\n`);
    } else {
      removable.push(volume);
    }
  }
  if (!yes) {
    if (removable.length > 0) process.stdout.write(`[portler] run "portler volumes prune --yes" to delete ${removable.length === 1 ? 'it' : `these ${removable.length}`}\n`);
    return 0;
  }

  let failed = false;
  for (const volume of removable) {
    // The name can be reused between the listing and now.
    const labels = await volumeLabels(volume.fullName);
    if (labels?.[PROJECT_LABEL] !== volume.checkout || labels[SOURCE_LABEL] !== root || (await pathState(volume.checkout)) !== 'absent') {
      process.stderr.write(`[portler] ${volume.fullName} changed since it was listed; left alone\n`);
      failed = true;
      continue;
    }
    if ((await usersOf(volume.fullName)).length > 0) {
      process.stderr.write(`[portler] ${volume.fullName} is in use now; left alone\n`);
      failed = true;
      continue;
    }
    const result = await runDocker(['volume', 'rm', volume.fullName]);
    if (result.code === 0) {
      process.stdout.write(`[portler] removed ${volume.fullName}\n`);
    } else {
      process.stderr.write(`[portler] could not remove ${volume.fullName}: ${result.stderr.trim() || `exit code ${result.code}`}\n`);
      failed = true;
    }
  }
  return failed ? 1 : 0;
}
