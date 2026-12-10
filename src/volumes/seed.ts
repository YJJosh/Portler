// `worktrees.volumes: fork`: a linked checkout's first `up` copies each `@` volume it does not have yet from the
// checkout it was made from (config.checkoutSource). The source is only read. See docs/guide/volumes.md.
import { projectVolumePrefix, volumeFullName, volumeLabelArgs, volumeScope } from '../config/index.ts';
import { resolveVolumeRoot } from '../config/volumes.ts';
import { PROJECT_LABEL } from '../process/ownership.ts';
import { runDocker } from './docker.ts';
import { withVolumeLock } from './in-use.ts';
import { copyIntoNewVolume, ensureCopyImage, managedVolumesFor, volumeOwnership } from './manager.ts';
import { whilePaused } from './pause.ts';
import type { PortlerConfig } from '../types/index.ts';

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

/**
 * Copies the services' missing `@` volumes (in the active set) from the source checkout, under the source's volume
 * lock, pausing the source's Portler containers during each copy. A volume the source does not have starts empty.
 * Development only; returns the names it copied.
 */
export async function seedCheckoutVolumes(config: PortlerConfig, serviceNames: readonly string[]): Promise<string[]> {
  const source = config.checkoutSource;
  if (config.production || source === undefined || (config.worktreeVolumes ?? 'fork') !== 'fork') return [];
  const dockerNames = serviceNames.filter((name) => config.services[name]?.docker !== undefined);
  const missing: string[] = [];
  for (const name of managedVolumesFor(config, dockerNames)) {
    if (!(await volumeExists(volumeFullName(volumeScope(config).prefix, name, config.volumeSet)))) missing.push(name);
  }
  if (missing.length === 0) return [];

  const sourcePrefix = projectVolumePrefix(source);
  const owner = volumeScope(config).owner;
  return withVolumeLock(sourcePrefix, config.volumeSet, async () => {
    const copied: string[] = [];
    for (const name of missing) {
      const from = volumeFullName(sourcePrefix, name, config.volumeSet);
      const to = volumeFullName(volumeScope(config).prefix, name, config.volumeSet);
      // Another `up` of this checkout cannot run (lifecycle lock), but check again after waiting for the lock.
      if (await volumeExists(to)) continue;
      if (!(await volumeExists(from))) {
        process.stdout.write(`[portler] @${name}: ${source} has no data to copy (${from}), so it starts empty\n`);
        continue;
      }
      if ((await volumeOwnership(from, source)) !== 'owned') {
        throw new Error(
          `volume ${from} of ${source} is not labelled ${PROJECT_LABEL}=${source}, so Portler does not copy it. ` +
            'Set "worktrees: { volumes: empty }" in portler.yml to start with empty data.',
        );
      }
      const users = await containersUsing(from);
      // Only pause what Portler started for a checkout of this repository: the source, or a worktree sharing its volumes.
      const ours = await Promise.all(users.map(async (user) => user.project !== '' && (user.project === source || (await resolveVolumeRoot(user.project)) === source)));
      const foreign = users.filter((_, index) => !ours[index]);
      if (foreign.length > 0) {
        throw new Error(
          `volume ${from} of ${source} is in use by ${foreign.map((user) => user.name).join(', ')}, which Portler did not start ` +
            'for this repository, so Portler does not pause it for a consistent copy. Stop it and run the same command again.',
        );
      }
      if (users.length > 0) await ensureCopyImage();
      const paused = users.map((user) => user.name);
      process.stdout.write(
        `[portler] @${name}: copying the data of ${source}${paused.length > 0 ? ` (pausing ${paused.join(', ')} meanwhile)` : ''}...\n`,
      );
      const startedAt = Date.now();
      await whilePaused(paused, () => copyIntoNewVolume(from, to, owner, volumeLabelArgs(owner, name, config.volumeSet, source)));
      process.stdout.write(`[portler] @${name}: copied in ${((Date.now() - startedAt) / 1000).toFixed(1)}s\n`);
      copied.push(name);
    }
    return copied;
  });
}
