import { rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const INTERRUPTS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
/** What an interrupt still has to undo before Portler exits, the latest first. */
const undo: Array<() => void> = [];

function interrupted(signal: NodeJS.Signals): void {
  for (const step of undo.splice(0).reverse()) {
    try {
      step();
    } catch {
      // The other steps still have to run.
    }
  }
  process.exit(128 + os.constants.signals[signal]);
}

/** Runs `work`; SIGINT, SIGTERM or SIGHUP during it calls `cleanup` and exits. Node exits on these without `finally`. */
export async function withInterruptCleanup<T>(cleanup: () => void, work: () => Promise<T>): Promise<T> {
  if (undo.length === 0) for (const signal of INTERRUPTS) process.on(signal, interrupted);
  undo.push(cleanup);
  try {
    return await work();
  } finally {
    undo.splice(undo.indexOf(cleanup), 1);
    if (undo.length === 0) for (const signal of INTERRUPTS) process.off(signal, interrupted);
  }
}

/**
 * A private folder `<prefix>XXXXXX` in `parent` while `work` runs, removed afterwards, also on an interrupt. Folders
 * of that name more than an hour old go first: a download killed outright leaves its own behind.
 */
export async function withStage<T>(parent: string, prefix: string, work: (stage: string) => Promise<T>): Promise<T> {
  await removeStaleStages(parent, prefix);
  const stage = await fs.mkdtemp(path.join(parent, prefix));
  const remove = (): void => rmSync(stage, { recursive: true, force: true });
  return withInterruptCleanup(remove, async () => {
    try {
      return await work(stage);
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  });
}

export async function removeStaleStages(parent: string, prefix: string): Promise<void> {
  const names = await fs.readdir(parent).catch(() => []);
  for (const name of names) {
    // What fs.mkdtemp makes of a prefix: six letters or digits after it.
    if (!name.startsWith(prefix) || !/^[A-Za-z0-9]{6}$/.test(name.slice(prefix.length))) continue;
    const stage = path.join(parent, name);
    const stat = await fs.lstat(stage).catch(() => undefined);
    const stale = stat?.isDirectory() && stat.uid === process.getuid?.() && Date.now() - stat.mtimeMs > 60 * 60 * 1000;
    if (stale) await fs.rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
}
