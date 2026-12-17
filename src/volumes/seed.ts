// `worktrees.volumes: fork`: a linked checkout's first `up` copies each `@` volume it does not have yet from the
// checkout it was made from (config.checkoutSource). The source is only read. See docs/guide/volumes.md.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { projectVolumePrefix, volumeFullName, volumeLabelArgs, volumeScope } from '../config/index.ts';
import { resolveVolumeRoot } from '../config/volumes.ts';
import { ownershipVerdict, PROJECT_LABEL } from '../process/ownership.ts';
import { runDocker } from './docker.ts';
import { linkedCheckoutVolumes } from './checkouts.ts';
import { withVolumeLock } from './in-use.ts';
import { copyBatchPath, copyIntoNewVolume, copyRecordPath, dropCopyRecord, ensureCopyImage, FORK_ATTEMPT_LABEL, managedVolumesFor, unfinishedForkSet, volumeLabels, volumeOwnership } from './manager.ts';
import { whilePaused } from './pause.ts';
import type { PortlerConfig } from '../types/index.ts';

interface Copy {
  name: string;
  from: string;
  to: string;
}

const pendingPath = copyRecordPath;

// A record names its target's attempt and its batch: it is done once the batch's marker is gone.
async function pendingAttempt(target: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await fs.readFile(pendingPath(target), 'utf8');
  } catch (error) {
    // An unreadable record still says a copy was cut short: an attempt that cannot be proven.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : '';
  }
  let record: { attempt?: unknown; batch?: unknown; forkSet?: unknown };
  try {
    record = JSON.parse(text) as typeof record;
  } catch {
    return '';
  }
  // A `volumes fork-set` copy, not one from the source checkout: `up` refuses its volume (assertVolumesOwned).
  if (record.forkSet !== undefined) return undefined;
  if (typeof record.batch === 'string') {
    const marker = await fs.stat(copyBatchPath(record.batch)).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : undefined));
    if (marker === null) {
      await fs.rm(pendingPath(target), { force: true });
      return undefined;
    }
  }
  return typeof record.attempt === 'string' ? record.attempt : '';
}

/** Whether `volume` holds only part of a linked checkout's copy from its source; the next `up` copies it again. */
export async function seedCutShort(volume: string): Promise<boolean> {
  return (await pendingAttempt(volume)) !== undefined;
}

/** Adds to `needed` every other copy of this checkout that was cut short (an `up` of fewer services), so all of them
 * are copied again at one point in time, even when one target's record is already gone. Throws for one it cannot place. */
async function addInterruptedBatchmates(config: PortlerConfig, needed: Copy[], sourcePrefix: string): Promise<void> {
  const prefix = volumeScope(config).prefix;
  const dir = path.dirname(pendingPath(needed[0]!.to));
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const file of files.filter((entry) => entry.endsWith('.json'))) {
    const target = file.slice(0, -'.json'.length);
    if (!target.startsWith(prefix) || needed.some((copy) => copy.to === target)) continue;
    if ((await pendingAttempt(target)) === undefined) continue;
    let name: unknown;
    try {
      const record = JSON.parse(await fs.readFile(pendingPath(target), 'utf8')) as { name?: unknown; forkSet?: unknown };
      // A `volumes fork-set` copy is not this checkout's copy from its source: `up` refuses it (assertVolumesOwned).
      if (record.forkSet !== undefined) continue;
      name = record.name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
    }
    if (typeof name !== 'string' || volumeFullName(prefix, name, config.volumeSet) !== target) {
      if (typeof name === 'string') continue; // another volume set of this checkout
      throw new Error(`${target} was cut short in an earlier copy; run "portler up" for all services that use it, so it is copied again with the others`);
    }
    needed.push({ name, from: volumeFullName(sourcePrefix, name, config.volumeSet), to: target });
  }
}

async function pathExists(file: string): Promise<boolean> {
  return fs.stat(file).then(() => true, () => false);
}

export async function writeRecord(file: string, value: unknown): Promise<void> {
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value));
  await fs.rename(temp, file);
}

async function volumeExists(fullName: string): Promise<boolean> {
  const result = await runDocker(['volume', 'inspect', fullName]);
  if (result.code === 0) return true;
  if (/no such volume/i.test(result.stderr)) return false;
  throw new Error(`could not inspect Docker volume ${fullName}: ${result.stderr.trim().split('\n')[0] || `exit code ${result.code}`}`);
}

async function containersUsing(fullName: string): Promise<Array<{ name: string; project: string }>> {
  const result = await runDocker(['ps', '--filter', `volume=${fullName}`, '--format', `{{.Names}}\t{{.Label "${PROJECT_LABEL}"}}`]);
  if (result.code !== 0) {
    throw new Error(`could not check which containers use volume ${fullName}: ${result.stderr.trim().split('\n')[0] || `docker ps exited ${result.code}`}`);
  }
  return result.stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [name = '', project = ''] = line.split('\t');
      return { name: name.trim(), project };
    });
}

// Removes a target an interrupted copy of this checkout left, proven by the attempt it recorded. Throws otherwise.
async function dropInterruptedCopy(config: PortlerConfig, copy: Copy, attempt: string): Promise<void> {
  const labels = await volumeLabels(copy.to);
  const ours = labels !== null && ownershipVerdict(labels, volumeScope(config).owner) === 'owned' && attempt !== '' && labels[FORK_ATTEMPT_LABEL] === attempt;
  const users = ours ? await containersUsing(copy.to) : [];
  if (users.length > 0) {
    throw new Error(
      `the copy of @${copy.name} into ${copy.to} was interrupted, and ${users.map((user) => user.name).join(', ')} still uses it ` +
        '(a copy container keeps running when Portler is killed). Run the same command again once it has ended.',
    );
  }
  if (!ours) {
    throw new Error(
      `the copy of @${copy.name} into ${copy.to} was interrupted, so it may hold only part of the data. ` +
        `Remove it with "portler volumes remove ${copy.to}" and run the same command again.`,
    );
  }
  // The name can be reused while `docker ps` runs.
  const again = await volumeLabels(copy.to);
  if (again === null || ownershipVerdict(again, volumeScope(config).owner) !== 'owned' || again[FORK_ATTEMPT_LABEL] !== attempt) {
    throw new Error(`${copy.to} changed while Portler checked it; run the same command again`);
  }
  const removed = await runDocker(['volume', 'rm', copy.to]);
  if (removed.code !== 0) throw new Error(`could not remove the interrupted copy ${copy.to}: ${removed.stderr.trim()}`);
  await dropCopyRecord(copy.to);
  process.stdout.write(`[portler] @${copy.name}: the last copy was interrupted; copying again\n`);
}

// Node ends the process on these signals when nothing listens, which would skip the unpause (`up -d` listens to
// none). While `fn` runs they abort its signal instead, which stops the copy container.
export async function interruptible<T>(outer: AbortSignal | undefined, paused: readonly string[], fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  // Like `up`: a second signal gets the default handling, so a stuck cleanup can still be interrupted; the pause
  // and copy records let a later command finish it. The first one says so, since `up -d` prints nothing else.
  const unlisten = (): void => {
    for (const [name, handler] of handlers) process.off(name, handler);
  };
  const handlers = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((name) => {
    const handler = (): void => {
      unlisten();
      const left = paused.length > 0 ? `unpausing ${paused.join(', ')}` : 'cleaning up';
      process.stderr.write(`[portler] ${name}: stopping the copy and ${left}; a second one quits now and leaves that to the next Portler command\n`);
      controller.abort(name);
    };
    process.on(name, handler);
    return [name, handler] as const;
  });
  try {
    return await fn(outer === undefined ? controller.signal : AbortSignal.any([outer, controller.signal]));
  } finally {
    unlisten();
  }
}

// Each linked checkout holds a full copy of the data; those of removed checkouts stay until pruned.
const GONE_CHECKOUTS_HINT = 3;

async function hintGoneCheckouts(config: PortlerConfig, source: string): Promise<void> {
  const volumes = (await linkedCheckoutVolumes(config, { users: false }).catch(() => [])).filter((volume) => volume.status === 'gone');
  const checkouts = new Set(volumes.map((volume) => volume.checkout)).size;
  if (checkouts < GONE_CHECKOUTS_HINT) return;
  process.stdout.write(
    `[portler] ${volumes.length} volumes of ${checkouts} removed checkouts of ${source} still take disk space; ` +
      'list them with "portler volumes prune", delete them with "portler volumes prune --yes"\n',
  );
}

/**
 * Copies the services' missing `@` volumes (in the active set) from the source checkout, under the source's volume
 * lock, with the source's Portler containers that use them paused once for all of them, so data spread over several
 * volumes is copied at one point in time. A volume the source does not have starts empty. `signal`, SIGINT, SIGTERM
 * or SIGHUP stop the copy (throwing, the containers unpaused). Development only; returns the names it copied.
 */
export async function seedCheckoutVolumes(config: PortlerConfig, serviceNames: readonly string[], signal?: AbortSignal): Promise<string[]> {
  const source = config.checkoutSource;
  if (config.production || source === undefined) return [];
  const sourcePrefix = projectVolumePrefix(source);
  const dockerNames = serviceNames.filter((name) => config.services[name]?.docker !== undefined);
  const candidates = managedVolumesFor(config, dockerNames).map((name): Copy => ({
    name,
    from: volumeFullName(sourcePrefix, name, config.volumeSet),
    to: volumeFullName(volumeScope(config).prefix, name, config.volumeSet),
  }));
  if ((config.worktreeVolumes ?? 'fork') !== 'fork') {
    // `empty` does not copy, but must not start on part of an interrupted copy either.
    for (const copy of candidates) {
      if ((await pendingAttempt(copy.to)) === undefined) continue;
      if (!(await volumeExists(copy.to))) {
        await dropCopyRecord(copy.to);
        continue;
      }
      throw new Error(
        `${copy.to} holds part of an interrupted copy of ${source}. Remove it with "portler volumes remove ${copy.to}" to start ` +
          'empty, or set "worktrees: { volumes: fork }" to copy it again.',
      );
    }
    return [];
  }
  const needed: Copy[] = [];
  for (const copy of candidates) {
    if (!(await volumeExists(copy.to)) || (await pendingAttempt(copy.to)) !== undefined) needed.push(copy);
  }
  if (needed.length === 0) return [];
  await addInterruptedBatchmates(config, needed, sourcePrefix);

  const owner = volumeScope(config).owner;
  const copied = await withVolumeLock(sourcePrefix, config.volumeSet, `copying the data of ${source} for ${config.projectDir}`, async () => {
    const copies: Copy[] = [];
    for (const copy of needed) {
      const attempt = await pendingAttempt(copy.to);
      if (await volumeExists(copy.to)) {
        // Another `up` of this checkout cannot run (lifecycle lock), so only an interrupted copy is left to redo.
        if (attempt === undefined) continue;
        await dropInterruptedCopy(config, copy, attempt);
      }
      if (!(await volumeExists(copy.from))) {
        process.stdout.write(`[portler] @${copy.name}: ${source} has no data to copy (${copy.from}), so it starts empty\n`);
        await dropCopyRecord(copy.to);
        continue;
      }
      const fromLabels = await volumeLabels(copy.from);
      if (fromLabels !== null && (await unfinishedForkSet(copy.from, fromLabels)) !== undefined) {
        throw new Error(`volume ${copy.from} of ${source} holds only part of a "portler volumes fork-set" copy, so Portler does not copy it; fix it in ${source} first`);
      }
      if ((await volumeOwnership(copy.from, source)) !== 'owned') {
        throw new Error(
          `volume ${copy.from} of ${source} is not labelled ${PROJECT_LABEL}=${source}, so Portler does not copy it. ` +
            'Set "worktrees: { volumes: empty }" in portler.yml to start with empty data.',
        );
      }
      copies.push(copy);
    }
    if (copies.length === 0) return [];

    const users = (await Promise.all(copies.map((copy) => containersUsing(copy.from)))).flat();
    // Only pause what Portler started for a checkout of this repository: the source, or a worktree sharing its volumes.
    const ours = await Promise.all(users.map(async (user) => user.project !== '' && (user.project === source || (await resolveVolumeRoot(user.project)) === source)));
    const foreign = users.filter((_, index) => !ours[index]);
    if (foreign.length > 0) {
      throw new Error(
        `the data of ${source} is in use by ${[...new Set(foreign.map((user) => user.name))].join(', ')}, which Portler did not start ` +
          'for this repository, so Portler does not pause it for a consistent copy. Stop it and run the same command again.',
      );
    }
    const paused = [...new Set(users.map((user) => user.name))];
    const names = copies.map((copy) => `@${copy.name}`).join(', ');
    const startedAt = Date.now();
    await fs.mkdir(path.dirname(pendingPath(copies[0]!.to)), { recursive: true, mode: 0o700 });
    await interruptible(signal, paused, async (stop) => {
      await ensureCopyImage(stop);
      if (stop.aborted) throw new Error(`interrupted (${String(stop.reason)}) before copying the data of ${source}`);
      process.stdout.write(`[portler] ${names}: copying the data of ${source}${paused.length > 0 ? ` (pausing ${paused.join(', ')} meanwhile)` : ''}...\n`);
      return whilePaused(paused, async () => {
        // The batch is done only when its marker is removed, at once for all copies: a later `up` redoes all or none.
        const batch = randomUUID();
        const attempts = copies.map(() => randomUUID());
        await fs.writeFile(copyBatchPath(batch), '');
        for (const [index, copy] of copies.entries()) await writeRecord(pendingPath(copy.to), { attempt: attempts[index], batch, name: copy.name });
        try {
          for (const [index, copy] of copies.entries()) {
            if (stop.aborted) throw new Error(`copying the data of ${source} was interrupted (${String(stop.reason)})`);
            await copyIntoNewVolume(copy.from, copy.to, owner, volumeLabelArgs(owner, copy.name, config.volumeSet, source), attempts[index], stop);
          }
        } catch (error) {
          // Undo the whole batch: a finished copy alone is from another point in time than the rest. Its targets are
          // proven by this batch's attempt labels, and nothing used them: the checkout's own `up` holds its lifecycle lock.
          for (const [index, copy] of copies.entries()) {
            let labels = await volumeLabels(copy.to, { detached: true }).catch(() => undefined);
            if (labels && ownershipVerdict(labels, owner) === 'owned' && labels[FORK_ATTEMPT_LABEL] === attempts[index]) {
              if ((await runDocker(['volume', 'rm', copy.to], { detached: true })).code === 0) labels = null;
            }
            // A record stays only for a target of this batch that is still there, for the next `up` to redo.
            if (labels === null || (labels !== undefined && labels[FORK_ATTEMPT_LABEL] !== attempts[index])) await dropCopyRecord(copy.to);
          }
          if ((await Promise.all(copies.map((copy) => pathExists(pendingPath(copy.to))))).every((exists) => !exists)) {
            await fs.rm(copyBatchPath(batch), { force: true });
          }
          throw error;
        }
        await fs.rm(copyBatchPath(batch), { force: true });
        for (const copy of copies) await fs.rm(pendingPath(copy.to), { force: true });
      }, stop).then((result) => {
        if (stop.aborted) throw new Error(`interrupted (${String(stop.reason)}) right after copying the data of ${source}`);
        return result;
      });
    });
    process.stdout.write(`[portler] ${names}: copied in ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`);
    return copies.map((copy) => copy.name);
  }, signal);
  // Outside the lock: the next checkout's copy need not wait for this count.
  if (copied.length > 0) await hintGoneCheckouts(config, source);
  return copied;
}
