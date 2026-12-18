import { loadConfig, normalizeVolumeSet, volumeScope } from '../../config/index.ts';
import { applyProduction } from '../../config/production.ts';
import { forkVolume, forkVolumeSet, linkedCheckoutVolumes, listProjectVolumes, pruneCheckoutVolumes, removeVolume, removeVolumeSet } from '../../volumes/index.ts';
import type { CheckoutVolume } from '../../volumes/index.ts';
import { scopedVolumesCommand } from '../../volumes/manager.ts';
import { forgetVolumeSetupReceipts } from '../../setup/index.ts';
import { withLifecycleLock } from '../../state/lock.ts';
import { shellQuote } from '../../process/docker.ts';
import type { PortlerConfig } from '../../types/index.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { printTable } from '../table.ts';

function checkoutLabel(volume: CheckoutVolume): string {
  if (volume.status === 'gone') return `${volume.checkout} (gone)`;
  if (volume.status === 'missing') return `${volume.checkout} (folder missing; not counted as gone)`;
  return volume.checkout;
}

async function listVolumes(config: PortlerConfig, json: boolean): Promise<number> {
  const volumes = await listProjectVolumes(config);
  const linked = (await linkedCheckoutVolumes(config)).filter((volume) => volume.status !== 'here');

  // `owner` is the portler.project label value a tool must set on volumes it creates for this project.
  if (json) {
    const scope = volumeScope(config);
    const rows = volumes.map((v) => ({ name: v.name, fullName: v.fullName, volumeSet: v.volumeSet ?? null, services: v.services, exists: v.exists, size: v.size ?? null, usedBy: v.usedBy }));
    const checkouts = linked.map((v) => ({ name: v.name, fullName: v.fullName, volumeSet: v.volumeSet ?? null, checkout: v.checkout, status: v.status, usedBy: v.usedBy.map((user) => user.container) }));
    process.stdout.write(`${JSON.stringify({
      prefix: scope.prefix, owner: scope.owner, source: config.checkoutSource ?? null, volumeSet: config.volumeSet ?? null, volumes: rows, checkouts,
    }, null, 2)}\n`);
    return 0;
  }

  if (volumes.length === 0 && linked.length === 0) {
    process.stdout.write('[portler] no project volumes. Declare one with "@name:/path" under a service\'s volumes.\n');
    return 0;
  }

  const owner = volumeScope(config).owner;
  printTable(
    ['VOLUME', 'SET', 'SERVICES', 'SIZE', 'IN USE BY', 'CHECKOUT'],
    [
      ...volumes.map((volume) => [
        volume.name,
        volume.volumeSet ?? '-',
        volume.services.join(',') || '-',
        volume.exists ? (volume.size ?? '-') : 'not created',
        volume.usedBy.join(',') || '-',
        config.production ? '-' : owner === config.projectDir ? 'this one' : `${owner} (shared)`,
      ]),
      ...linked.map((volume) => [
        volume.name,
        volume.volumeSet ?? '-',
        '-',
        '-',
        volume.usedBy.map((user) => user.container).join(',') || '-',
        checkoutLabel(volume),
      ]),
    ],
  );

  process.stdout.write(`\n[portler] volume name prefix: ${volumeScope(config).prefix}\n`);
  if (config.checkoutSource) process.stdout.write(`[portler] made from: ${config.checkoutSource} (worktrees.volumes: ${config.worktreeVolumes ?? 'fork'})\n`);
  if (linked.some((volume) => volume.status === 'gone')) {
    process.stdout.write('[portler] some checkouts are gone; "portler volumes prune" lists what it would delete\n');
  }
  if (config.production) process.stdout.write(`[portler] production scope: ${config.name ? `name "${config.name}"` : 'no name set, directory hash'}\n`);
  if (config.volumeSet) process.stdout.write(`[portler] active volume set: ${config.volumeSet}\n`);
  return 0;
}

/** Repeats --file and --prod: both decide the volume scope, so without them `up` would
 * mount another project's or the development variant. */
export function forkUpCommand(volumeSet: string, args: Pick<ParsedArgs, 'file' | 'prod'>): string {
  const parts = ['portler', 'up'];
  if (args.file) parts.push('--file', shellQuote(args.file));
  if (args.prod) parts.push('--prod');
  parts.push('--volume-set', shellQuote(volumeSet));
  return parts.join(' ');
}

export async function commandVolumes(args: ParsedArgs): Promise<number> {
  const [subcommand = 'list', ...rest] = args.positionals;
  if (args.json && !['list', 'ls'].includes(subcommand)) throw new UsageError('--json only applies to "portler volumes list"');
  if (args.yes && !['prune', 'remove-set'].includes(subcommand)) throw new UsageError('--yes only applies to "portler volumes prune" and "portler volumes remove-set"');
  if (args.force && !['remove', 'rm', 'fork'].includes(subcommand)) {
    throw new UsageError('--force only applies to "portler volumes remove" and "portler volumes fork"');
  }
  if (args.prod && subcommand === 'prune') throw new UsageError('"portler volumes prune" works on development volumes only; it does not take --prod');

  const config = applyProduction(await loadConfig(process.cwd(), args.file, { volumeSet: args.volumeSet }), args.prod);
  const command = (rest: string): string => scopedVolumesCommand(config, rest);

  switch (subcommand) {
    case 'list':
    case 'ls':
      if (rest.length > 0) throw new UsageError('usage: portler volumes [list]');
      return listVolumes(config, args.json);

    case 'fork': {
      const [volumeArg, newSet, extra] = rest;
      if (!volumeArg || !newSet || extra !== undefined) throw new UsageError('usage: portler volumes fork <volume> <new-set> [--force]');
      const fork = await forkVolume(config, volumeArg, newSet, args.force);
      process.stdout.write(`[portler] forked ${fork.source}\n[portler]     -> ${fork.target}\n`);
      process.stdout.write(`[portler] run against it with "${forkUpCommand(fork.volumeSet, args)}" (or PORTLER_VOLUME_SET=${fork.volumeSet} instead of --volume-set)\n`);
      return 0;
    }

    case 'remove':
    case 'rm': {
      const [volumeArg, extra] = rest;
      if (!volumeArg || extra !== undefined) throw new UsageError('usage: portler volumes remove <volume> [--force]');
      const removed = await removeVolume(config, volumeArg, args.force);
      process.stdout.write(`[portler] removed volume ${removed}\n`);
      return 0;
    }

    case 'fork-set': {
      const [newSet, extra] = rest;
      if (!newSet || extra !== undefined) throw new UsageError('usage: portler volumes fork-set <new-set> [--volume-set <from>]');
      const target = normalizeVolumeSet(newSet);
      // Under the lifecycle lock, as `up` takes it before the volume locks: setup receipts an earlier set of this name
      // left would say its steps ran on data they never saw.
      await withLifecycleLock(
        config.projectDir,
        async () => {
          await forkVolumeSet(config, newSet, command);
          await forgetVolumeSetupReceipts({ ...config, volumeSet: target });
        },
        { purpose: `portler volumes fork-set ${target} is copying volumes` },
      );
      process.stdout.write(`[portler] forked ${config.volumeSet === undefined ? 'the base set' : `set "${config.volumeSet}"`} into set "${target}"\n`);
      process.stdout.write(`[portler] run against it with "${forkUpCommand(target!, args)}" (or PORTLER_VOLUME_SET=${target} instead of --volume-set)\n`);
      return 0;
    }

    case 'remove-set': {
      const [set, extra] = rest;
      if (!set || extra !== undefined) throw new UsageError('usage: portler volumes remove-set <set> [--yes]');
      if (args.volumeSet !== undefined) throw new UsageError('"portler volumes remove-set" takes the set as its argument, not --volume-set');
      // Without --yes it only lists: no lock, so it never waits for a fork-set copy.
      if (!args.yes) return removeVolumeSet(config, set, false, command);
      return withLifecycleLock(config.projectDir, () => removeVolumeSet(config, set, true, command), { purpose: `portler volumes remove-set ${set} is removing volumes` });
    }

    case 'prune':
      if (rest.length > 0) throw new UsageError('usage: portler volumes prune [--yes]');
      if (args.volumeSet !== undefined) throw new UsageError('"portler volumes prune" covers every volume set; it does not take --volume-set');
      return pruneCheckoutVolumes(config, args.yes);

    default:
      throw new UsageError(`unknown volumes subcommand "${subcommand}" (expected list, fork, fork-set, remove, remove-set, or prune)`);
  }
}
