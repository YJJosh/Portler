// `portler volumes fork-set` and `remove-set`: every `@` volume of one volume set at once, under the volume locks of the
// sets, so no `up` starts a container on them meanwhile. See docs/reference/cli/volumes.md.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeVolumeSet, volumeFullName, volumeLabelArgs, volumeScope } from '../config/index.ts';
import { ownershipVerdict, PROJECT_LABEL } from '../process/ownership.ts';
import { shellQuote } from '../process/docker.ts';
import { dockerOrThrow, ensureDockerRunning, runDocker } from './docker.ts';
import { withVolumeLock } from './in-use.ts';
import {
  containersUsing,
  copyBatchPath,
  copyIntoNewVolume,
  copyRecordPath,
  dropCopyRecord,
  ensureCopyImage,
  FORK_ATTEMPT_LABEL,
  parseProjectVolumeName,
  refuseSharedRemoval,
  refuseUnlinkedWorktree,
  unfinishedForkSet,
  volumeLabels,
} from './manager.ts';
import { interruptible, seedCutShort, writeRecord } from './seed.ts';
import { forgetVolumeSetupReceipts } from '../setup/index.ts';
import type { PortlerConfig } from '../types/index.ts';

interface SetVolume {
  name: string;
  fullName: string;
  owned: boolean;
  labels: Record<string, string>;
}

/** How a command line names a `portler volumes` subcommand: with the `--file` and `--prod` the scope needs. */
export type VolumesCommand = (rest: string) => string;

export function setLabel(set: string | undefined): string {
  return set === undefined ? 'the base set' : `set "${set}"`;
}

/** This project's volumes in `set` (undefined: the base set) that exist, by name. */
async function volumesOfSet(config: PortlerConfig, set: string | undefined): Promise<SetVolume[]> {
  const owner = volumeScope(config).owner;
  const output = await dockerOrThrow(['volume', 'ls', '--format', '{{.Name}}']);
  const volumes: SetVolume[] = [];
  for (const fullName of output.split('\n').map((line) => line.trim()).filter(Boolean)) {
    const parsed = parseProjectVolumeName(config, fullName);
    if (parsed === undefined || parsed.volumeSet !== set) continue;
    const labels = await volumeLabels(fullName);
    if (labels === null) continue;
    volumes.push({ name: parsed.name, fullName, owned: ownershipVerdict(labels, owner) === 'owned', labels });
  }
  return volumes.sort((left, right) => left.name.localeCompare(right.name));
}

/** The sets this project has, for an error about one it lacks; without `withBase`, only sets remove-set can remove. */
async function otherSets(config: PortlerConfig, withBase: boolean): Promise<string> {
  // Only volumes labelled as this project's: a set of someone else's volumes under the name is none remove-set takes.
  const result = await runDocker(['volume', 'ls', '--filter', `label=${PROJECT_LABEL}=${volumeScope(config).owner}`, '--format', '{{.Name}}']);
  const sets = new Set<string>();
  let hasBase = false;
  for (const fullName of result.stdout.split('\n').map((line) => line.trim()).filter(Boolean)) {
    const parsed = parseProjectVolumeName(config, fullName);
    if (parsed === undefined) continue;
    if (parsed.volumeSet === undefined) hasBase = true;
    else sets.add(parsed.volumeSet);
  }
  const names = [...[...sets].sort(), ...(withBase && hasBase ? ['the base set'] : [])];
  if (names.length > 0) return `This project's volume sets: ${names.join(', ')}.`;
  return hasBase ? 'This project has no volume sets besides the base set.' : 'This project has no volumes yet.';
}

// Sorted, so two commands that lock the same two sets cannot each hold one and wait for the other.
function withSetLocks<T>(config: PortlerConfig, sets: Array<string | undefined>, purpose: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const ordered = [...new Set(sets.map((set) => set ?? ''))].sort();
  const lock = (index: number): Promise<T> =>
    index === ordered.length ? fn() : withVolumeLock(volumeScope(config).prefix, ordered[index] || undefined, purpose, () => lock(index + 1), signal);
  return lock(0);
}

/** Running users; with `stopped`, also stopped containers, which `docker volume rm` refuses too. */
async function usersOf(volumes: readonly SetVolume[], stopped = false): Promise<Array<{ volume: SetVolume; users: string[] }>> {
  const used = [];
  for (const volume of volumes) {
    const users = stopped
      ? (await dockerOrThrow(['ps', '-a', '--filter', `volume=${volume.fullName}`, '--format', '{{.Names}}'])).split('\n').map((line) => line.trim()).filter(Boolean)
      : await containersUsing(volume.fullName);
    if (users.length > 0) used.push({ volume, users });
  }
  return used;
}

function usedText(used: Awaited<ReturnType<typeof usersOf>>): string {
  return used.map(({ volume, users }) => `${volume.fullName} is in use by ${users.join(', ')}`).join('; ');
}

// The copy container a killed fork or worktree copy left runs on until `cp` ends.
function stopHint(used: Awaited<ReturnType<typeof usersOf>>, what: string, stopped = false): string {
  const copies = used.some(({ users }) => users.some((user) => user.startsWith('portler-copy-')));
  return copies
    ? `A portler-copy-… container is a copy a killed Portler left; wait until it has ended, then ${what} again.`
    : stopped
      ? `Stop and remove the containers that use it, also stopped ones (portler down, in the checkout that started them, removes its own), then ${what} again.`
      : `Stop the containers that use it (portler down, in the checkout that started them), then ${what} again.`;
}

/** Drops the copy records of `set`'s volumes in this scope, also of targets a killed fork never made. */
async function dropSetRecords(config: PortlerConfig, set: string): Promise<void> {
  const dir = path.dirname(copyRecordPath('x'));
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  for (const file of files.filter((entry) => entry.endsWith('.json'))) {
    const target = file.slice(0, -'.json'.length);
    if (parseProjectVolumeName(config, target)?.volumeSet !== set) continue;
    if ((await volumeLabels(target)) !== null) continue;
    await dropCopyRecord(target);
  }
}

/**
 * Copies every volume of the active set (config.volumeSet; the base set when unset) that this project owns into the
 * new set `rawTarget`, all or none: a failed or interrupted copy removes the targets this batch created, proven by its
 * attempt labels. Refuses a target set that has volumes, and a source volume a running container mounts. Its copy
 * records in `~/.portler/copies/` make `up` refuse a target a killed fork left (assertVolumesOwned).
 */
export async function forkVolumeSet(config: PortlerConfig, rawTarget: string, command: VolumesCommand, signal?: AbortSignal): Promise<string[]> {
  const target = normalizeVolumeSet(rawTarget);
  if (target === undefined) throw new Error('fork-set needs the name of the new set, e.g. "portler volumes fork-set migration"');
  const source = config.volumeSet;
  if (target === source) throw new Error(`${setLabel(source)} is the set to copy from; name a new set to copy it into`);
  refuseUnlinkedWorktree(config);
  await ensureDockerRunning();
  const { owner, prefix } = volumeScope(config);
  process.stdout.write(`[portler] forking ${setLabel(source)} into set "${target}"\n`);

  return withSetLocks(config, [source, target], `forking ${setLabel(source)} into set "${target}" for ${config.projectDir}`, async () => {
    const volumes = await volumesOfSet(config, source);
    const declared = new Set(config.volumes.map((volume) => volume.name));
    const foreign = volumes.filter((volume) => !volume.owned);
    const foreignDeclared = foreign.filter((volume) => declared.has(volume.name));
    if (foreignDeclared.length > 0) {
      throw new Error(
        `${foreignDeclared.map((volume) => volume.fullName).join(', ')} of ${setLabel(source)} ${foreignDeclared.length === 1 ? 'is' : 'are'} not ` +
          `labelled ${PROJECT_LABEL}=${owner}, so Portler does not copy ${foreignDeclared.length === 1 ? 'it' : 'them'}, and the new set would miss data.`,
      );
    }
    const copies = volumes.filter((volume) => volume.owned).map((volume) => ({ ...volume, to: volumeFullName(prefix, volume.name, target) }));
    if (copies.length === 0) throw new Error(`${setLabel(source)} has no volumes of this project to copy. ${await otherSets(config, true)}`);
    for (const copy of copies) {
      const partial = await unfinishedForkSet(copy.fullName, copy.labels);
      if (partial !== undefined) {
        throw new Error(
          `${copy.fullName} holds only part of an earlier fork-set copy, so Portler does not copy it. Remove that set with ` +
            `"${command(`remove-set ${shellQuote(partial)} --yes`)}" and fork it again.`,
        );
      }
      if (await seedCutShort(copy.fullName)) {
        throw new Error(
          `${copy.fullName} holds only part of this checkout's copy from the checkout it was made from, so Portler does not ` +
            'copy it. Run "portler up" here once, which copies it again, then fork the set.',
        );
      }
    }

    const existing = await volumesOfSet(config, target);
    if (existing.length > 0) {
      throw new Error(
        `set "${target}" already has ${existing.map((volume) => volume.fullName).join(', ')}. ` +
          (existing.every((volume) => volume.owned)
            ? `Pick another name, or remove it first with "${command(`remove-set ${shellQuote(target)} --yes`)}".`
            : 'Pick another name.'),
      );
    }
    const used = await usersOf(copies);
    if (used.length > 0) throw new Error(`${usedText(used)}, and a copy of a running database can be broken. ${stopHint(used, 'fork the set')}`);
    for (const volume of foreign) process.stdout.write(`[portler] ${volume.fullName} is not this project's, so it is not copied\n`);
    for (const name of [...declared].filter((name) => !copies.some((copy) => copy.name === name))) {
      process.stdout.write(`[portler] @${name}: not in ${setLabel(source)}, so it starts empty in set "${target}"\n`);
    }

    const recordDir = path.dirname(copyRecordPath(copies[0]!.to));
    await fs.mkdir(recordDir, { recursive: true, mode: 0o700 });
    await interruptible(signal, [], async (stop) => {
      await ensureCopyImage(stop);
      if (stop.aborted) throw new Error(`interrupted (${String(stop.reason)}) before copying ${setLabel(source)}`);
      const batch = randomUUID();
      const attempts = copies.map(() => randomUUID());
      await fs.writeFile(copyBatchPath(batch), '');
      for (const [index, copy] of copies.entries()) {
        await writeRecord(copyRecordPath(copy.to), { attempt: attempts[index], batch, name: copy.name, forkSet: target });
      }
      try {
        for (const [index, copy] of copies.entries()) {
          if (stop.aborted) throw new Error(`copying ${setLabel(source)} was interrupted (${String(stop.reason)})`);
          process.stdout.write(`[portler] @${copy.name}: copying ${copy.fullName} -> ${copy.to}\n`);
          await copyIntoNewVolume(copy.fullName, copy.to, owner, volumeLabelArgs(owner, copy.name, target, config.checkoutSource), attempts[index], stop);
        }
      } catch (error) {
        // All or none: a finished copy alone would be from another point in time than the rest. Only targets this
        // batch created go, proven by their attempt labels; the target set's lock keeps `up` off them.
        for (const [index, copy] of copies.entries()) {
          let labels = await volumeLabels(copy.to, { detached: true }).catch(() => undefined);
          if (labels && ownershipVerdict(labels, owner) === 'owned' && labels[FORK_ATTEMPT_LABEL] === attempts[index]) {
            if ((await runDocker(['volume', 'rm', copy.to], { detached: true })).code === 0) labels = null;
          }
          // A record stays only for a target of this batch that is still there, so `up` keeps refusing it.
          if (labels === null || (labels !== undefined && labels[FORK_ATTEMPT_LABEL] !== attempts[index])) await dropCopyRecord(copy.to);
        }
        const left = await Promise.all(copies.map((copy) => fs.stat(copyRecordPath(copy.to)).then(() => true, () => false)));
        if (left.every((exists) => !exists)) await fs.rm(copyBatchPath(batch), { force: true });
        const kept = copies.filter((_, index) => left[index]).map((copy) => copy.to);
        throw new Error(
          `${(error as Error).message}. ` +
            (kept.length === 0
              ? `Set "${target}" was not made.`
              : `${kept.join(', ')} ${kept.length === 1 ? 'is' : 'are'} left; remove the set with "${command(`remove-set ${shellQuote(target)} --yes`)}".`),
        );
      }
      await fs.rm(copyBatchPath(batch), { force: true });
      for (const copy of copies) await fs.rm(copyRecordPath(copy.to), { force: true });
    });
    return copies.map((copy) => copy.to);
  }, signal);
}

/**
 * Deletes every volume of `rawSet` that this project owns, never the base set. Lists them first, and without `yes`
 * stops there (returns 1: nothing was removed). Refuses all while a running container mounts any; under the set's
 * lock, re-checks each one's label and users right before its `docker volume rm`. Volumes it does not own stay.
 */
export async function removeVolumeSet(config: PortlerConfig, rawSet: string, yes: boolean, command: VolumesCommand): Promise<number> {
  const set = normalizeVolumeSet(rawSet);
  if (set === undefined) throw new Error('remove-set needs the name of a set, e.g. "portler volumes remove-set migration"; it never removes the base set');
  refuseSharedRemoval(config, `volume set "${set}" is`, `remove-set ${shellQuote(set)} --yes`, `${volumeScope(config).prefix}<name>--${set}`);
  await ensureDockerRunning();
  const owner = volumeScope(config).owner;

  const listed = await volumesOfSet(config, set);
  if (listed.length === 0) throw new Error(`set "${set}" has no volumes. ${await otherSets(config, false)}`);
  const owned = listed.filter((volume) => volume.owned);
  for (const volume of listed) {
    process.stdout.write(volume.owned ? `[portler] ${volume.fullName}\n` : `[portler] ${volume.fullName}: not labelled ${PROJECT_LABEL}=${owner}, so Portler leaves it\n`);
  }
  if (owned.length === 0) throw new Error(`no volume of set "${set}" is this project's, so Portler removes none`);
  const refuseUsed = (used: Awaited<ReturnType<typeof usersOf>>): void => {
    if (used.length > 0) throw new Error(`${usedText(used)}. Nothing was removed. ${stopHint(used, 'remove the set', true)}`);
  };
  refuseUsed(await usersOf(owned, true));
  if (!yes) {
    process.stdout.write(`[portler] nothing removed; run "${command(`remove-set ${shellQuote(set)} --yes`)}" to delete ${owned.length === 1 ? 'it and its data' : `these ${owned.length} and their data`}\n`);
    return 1;
  }

  return withVolumeLock(volumeScope(config).prefix, set, `removing set "${set}" of ${config.projectDir}`, async () => {
    // A fork into the set can have finished while this waited for the lock.
    const now = (await volumesOfSet(config, set)).filter((volume) => volume.owned).map((volume) => volume.fullName);
    if (now.length !== owned.length || owned.some((volume) => !now.includes(volume.fullName))) {
      throw new Error(`set "${set}" changed while Portler waited for it; nothing was removed. Run the same command again to see it as it is now.`);
    }
    refuseUsed(await usersOf(owned, true));
    let failed = false;
    let removed = false;
    for (const volume of owned) {
      if ((await containersUsing(volume.fullName)).length > 0) {
        process.stderr.write(`[portler] ${volume.fullName} is in use now; left alone\n`);
        failed = true;
        continue;
      }
      // Right before the removal: the name can be reused while `docker ps` runs.
      const labels = await volumeLabels(volume.fullName);
      if (labels === null) continue;
      if (ownershipVerdict(labels, owner) !== 'owned') {
        process.stderr.write(`[portler] ${volume.fullName} changed since it was listed; left alone\n`);
        failed = true;
        continue;
      }
      const result = await runDocker(['volume', 'rm', volume.fullName]);
      if (result.code === 0) {
        await dropCopyRecord(volume.fullName);
        // At once: a set made under this name again starts empty, so its setup steps must run again.
        if (!removed) await forgetVolumeSetupReceipts({ ...config, volumeSet: set });
        removed = true;
        process.stdout.write(`[portler] removed ${volume.fullName}\n`);
      } else {
        process.stderr.write(`[portler] could not remove ${volume.fullName}: ${result.stderr.trim() || `exit code ${result.code}`}\n`);
        failed = true;
      }
    }
    await dropSetRecords(config, set);
    return failed ? 1 : 0;
  });
}
