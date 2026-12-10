// `worktrees.volumes: fork`: a linked checkout's first `up` copies each `@` volume it does not have yet from the
// checkout it was made from (config.checkoutSource). The source is only read. See docs/guide/volumes.md.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { projectVolumePrefix, volumeFullName, volumeLabelArgs, volumeScope } from '../config/index.ts';
import { resolveVolumeRoot } from '../config/volumes.ts';
import { ownershipVerdict, PROJECT_LABEL } from '../process/ownership.ts';
import { globalPortlerDir } from '../ports/locations.ts';
import { runDocker } from './docker.ts';
import { withVolumeLock } from './in-use.ts';
import { copyIntoNewVolume, ensureCopyImage, FORK_ATTEMPT_LABEL, managedVolumesFor, volumeLabels, volumeOwnership } from './manager.ts';
import { whilePaused } from './pause.ts';
import type { PortlerConfig } from '../types/index.ts';

interface Copy {
  name: string;
  from: string;
  to: string;
}

// A copy in progress, by target volume: one that is still here was interrupted, and its target holds part of the data.
function pendingPath(target: string): string {
  return path.join(globalPortlerDir(), 'copies', `${target}.json`);
}

async function pendingAttempt(target: string): Promise<string | undefined> {
  const text = await fs.readFile(pendingPath(target), 'utf8').catch(() => undefined);
  if (text === undefined) return undefined;
  const attempt = (JSON.parse(text) as { attempt?: unknown }).attempt;
  return typeof attempt === 'string' ? attempt : '';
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
  if (!ours || (await containersUsing(copy.to)).length > 0) {
    throw new Error(
      `the copy of @${copy.name} into ${copy.to} was interrupted, so it may hold only part of the data. ` +
        `Remove it with "portler volumes remove ${copy.to}" and run the same command again.`,
    );
  }
  const removed = await runDocker(['volume', 'rm', copy.to]);
  if (removed.code !== 0) throw new Error(`could not remove the interrupted copy ${copy.to}: ${removed.stderr.trim()}`);
  process.stdout.write(`[portler] @${copy.name}: the last copy was interrupted; copying again\n`);
}

/**
 * Copies the services' missing `@` volumes (in the active set) from the source checkout, under the source's volume
 * lock, with the source's Portler containers that use them paused once for all of them, so data spread over several
 * volumes is copied at one point in time. A volume the source does not have starts empty. Development only; returns
 * the names it copied.
 */
export async function seedCheckoutVolumes(config: PortlerConfig, serviceNames: readonly string[]): Promise<string[]> {
  const source = config.checkoutSource;
  if (config.production || source === undefined || (config.worktreeVolumes ?? 'fork') !== 'fork') return [];
  const sourcePrefix = projectVolumePrefix(source);
  const dockerNames = serviceNames.filter((name) => config.services[name]?.docker !== undefined);
  const candidates = managedVolumesFor(config, dockerNames).map((name): Copy => ({
    name,
    from: volumeFullName(sourcePrefix, name, config.volumeSet),
    to: volumeFullName(volumeScope(config).prefix, name, config.volumeSet),
  }));
  const needed: Copy[] = [];
  for (const copy of candidates) {
    if (!(await volumeExists(copy.to)) || (await pendingAttempt(copy.to)) !== undefined) needed.push(copy);
  }
  if (needed.length === 0) return [];

  const owner = volumeScope(config).owner;
  return withVolumeLock(sourcePrefix, config.volumeSet, async () => {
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
        await fs.rm(pendingPath(copy.to), { force: true });
        continue;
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
    if (paused.length > 0) await ensureCopyImage();
    const names = copies.map((copy) => `@${copy.name}`).join(', ');
    process.stdout.write(`[portler] ${names}: copying the data of ${source}${paused.length > 0 ? ` (pausing ${paused.join(', ')} meanwhile)` : ''}...\n`);
    const startedAt = Date.now();
    await fs.mkdir(path.dirname(pendingPath(copies[0]!.to)), { recursive: true, mode: 0o700 });
    await whilePaused(paused, async () => {
      for (const copy of copies) {
        const attempt = randomUUID();
        await fs.writeFile(pendingPath(copy.to), JSON.stringify({ attempt }));
        await copyIntoNewVolume(copy.from, copy.to, owner, volumeLabelArgs(owner, copy.name, config.volumeSet, source), attempt);
        await fs.rm(pendingPath(copy.to), { force: true });
      }
    });
    process.stdout.write(`[portler] ${names}: copied in ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`);
    return copies.map((copy) => copy.name);
  });
}
