// Whether a missing folder is gone, or may only be on a disk that is not mounted.
import fs from 'node:fs/promises';
import path from 'node:path';

/** `unknown` when the path cannot be checked (no permission): not proof that it is gone. */
export async function pathState(target: string): Promise<'present' | 'absent' | 'unknown'> {
  try {
    await fs.stat(target);
    return 'present';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unknown';
  }
}

// Where systems mount removable and extra disks, with the folders between root and disk: macOS removes
// `/Volumes/<disk>` on unmount, udisks `/media/<user>/<disk>` and `/run/media/<user>/<disk>`.
const MOUNT_ROOTS: ReadonlyArray<[root: string, depth: number]> = [['/Volumes', 0], ['/mnt', 0], ['/media', 1], ['/run/media', 1]];

/** A missing folder may be on a disk that is not mounted: its nearest existing folder cannot be read, is where a disk
 * would be mounted (MOUNT_ROOTS) or above it, or, with `emptyFolder` (the default), is empty (a Linux mount point). */
export async function onUnmountedDisk(missing: string, { emptyFolder = true } = {}): Promise<boolean> {
  let ancestor = path.dirname(missing);
  while ((await pathState(ancestor)) === 'absent' && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
  const entries = await fs.readdir(ancestor).catch(() => undefined);
  if (entries === undefined || (emptyFolder && entries.length === 0)) return true;
  // The disk's own folder is gone when the nearest existing one is at or above where it would be; the root may be gone too.
  return MOUNT_ROOTS.some(([root, depth]) => {
    if (!missing.startsWith(`${root}${path.sep}`)) return false;
    const below = path.relative(root, ancestor);
    return below === '' || below.startsWith('..') || below.split(path.sep).length <= depth;
  });
}
