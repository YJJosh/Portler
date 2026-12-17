/** Where Portler looks for portler.yml: the working folder, and for `exec` the folders above it up to the git
 * checkout root (docs/reference/cli/exec.md, "From a subfolder"). */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isWithin, pathExists } from '../util/fs.ts';

export const CONFIG_FILE_NAMES = ['portler.yml', 'portler.yaml'] as const;

export async function configIn(dir: string): Promise<string | undefined> {
  for (const name of CONFIG_FILE_NAMES) {
    if (await pathExists(path.join(dir, name))) return path.join(dir, name);
  }
  return undefined;
}

// The home folder and those above it hold no project, but may hold a dotfiles repository's `.git`. The working
// folder is a real path, so the home folder is compared as one too.
async function homeBoundary(): Promise<(dir: string) => boolean> {
  const home = await fs.realpath(os.homedir()).catch(() => path.resolve(os.homedir()));
  return (dir) => isWithin(home, dir);
}

/** The portler.yml of `start` (unless it is the home folder or above), else of the nearest folder above it up to the
 * git checkout root; `checkoutRoot` is that root, undefined outside git. */
export async function findConfigUpward(startDir: string): Promise<{ file?: string; checkoutRoot?: string }> {
  const start = path.resolve(startDir);
  const atOrAboveHome = await homeBoundary();
  const own = atOrAboveHome(start) ? undefined : await configIn(start);
  if (own) return { file: own };
  let checkoutRoot: string | undefined;
  for (let dir = start; dir !== path.dirname(dir) && !atOrAboveHome(dir); dir = path.dirname(dir)) {
    if (await pathExists(path.join(dir, '.git'))) {
      checkoutRoot = dir;
      break;
    }
  }
  for (let dir = path.dirname(start); checkoutRoot !== undefined && dir.length >= checkoutRoot.length; dir = path.dirname(dir)) {
    const found = await configIn(dir);
    if (found) return { file: found, checkoutRoot };
    if (dir === checkoutRoot) break;
  }
  return { checkoutRoot };
}
