// `volumes --all`: every Portler volume on this machine, whose it is, and what uses it. Read-only, and every engine call
// has a deadline, so a hung daemon gives a partial list with the reason instead of a hang.
import path from 'node:path';
import { SOURCE_LABEL } from '../../config/volumes.ts';
import { containerEngine, containerEngineCommand } from '../../process/engine.ts';
import { PROJECT_LABEL, SERVICE_LABEL, parseInspectLabels } from '../../process/ownership.ts';
import { parseVolumeSizes, volumeSizesCommand } from '../../volumes/manager.ts';
import type { CommandResult } from '../../util/exec.ts';
import { printable } from '../../util/terminal.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { printJson, printTable } from '../table.ts';
import { checkoutReader, folderState, home, projectLabel as folderLabel, type FolderState } from '../known-projects.ts';
import { DEADLINE_TEXT, runnerWithDeadline } from '../bounded-runner.ts';

const ENGINE_DEADLINE_MS = 15_000;
// `docker volume inspect` takes names as arguments: chunks keep the command line short.
const INSPECT_CHUNK = 100;
const USER_LOOKUPS_AT_ONCE = 8;

export interface VolumeUser {
  container: string;
  /** As the engine says it: running, paused, exited, created, … */
  state: string;
  project: string | null;
  service: string | null;
}

interface VolumeView {
  fullName: string;
  name: string | null;
  volumeSet: string | null;
  owner: string | null;
  /** 'folder': the owner is the folder whose volumes these are; 'name': a production `name:`; 'unknown': its labels
   * could not be read; null: it has no portler.project label. */
  ownerKind: 'folder' | 'name' | 'unknown' | null;
  ownerFolder: FolderState | null;
  source: string | null;
  size: string | null;
  use: 'running' | 'stopped' | 'none' | 'unknown';
  users: VolumeUser[];
}

// Cancelled as a process group with SIGKILL after a grace period: an engine CLI that ignores SIGTERM cannot hold the list up.
const runWithDeadline = runnerWithDeadline(ENGINE_DEADLINE_MS, { stopAfterMiss: true });

function engine(args: string[]): Promise<CommandResult> {
  return runWithDeadline(containerEngineCommand(), args);
}

function failure(args: string[], result: CommandResult): string {
  return `"${containerEngine()} ${args.slice(0, 2).join(' ')}" failed: ${result.stderr.trim().split('\n')[0] || `exit code ${result.code}`}`;
}

async function labelsOf(names: string[], problems: string[]): Promise<Map<string, Record<string, string>>> {
  const labels = new Map<string, Record<string, string>>();
  for (let start = 0; start < names.length; start += INSPECT_CHUNK) {
    const args = ['volume', 'inspect', '--format', '{{.Name}}\t{{json .Labels}}', ...names.slice(start, start + INSPECT_CHUNK)];
    const result = await engine(args);
    if (result.code !== 0) problems.push(failure(args, result));
    // An engine that stopped answering would hold up every later chunk too.
    if (result.stderr.includes(DEADLINE_TEXT)) break;
    // A volume removed meanwhile fails the call, but the others are still printed.
    for (const line of result.stdout.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab > 0) labels.set(line.slice(0, tab), parseInspectLabels(line.slice(tab + 1)) ?? {});
    }
  }
  return labels;
}

async function usersOf(fullName: string): Promise<VolumeUser[] | string> {
  const args = ['ps', '--all', '--filter', `volume=${fullName}`, '--format', `{{.Names}}\t{{.State}}\t{{.Label "${PROJECT_LABEL}"}}\t{{.Label "${SERVICE_LABEL}"}}`];
  const result = await engine(args);
  if (result.code !== 0) return failure(args, result);
  return result.stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [container = '', state = '', project = '', service = ''] = line.split('\t');
      return { container: container.trim(), state: state.trim().toLowerCase(), project: project || null, service: service.trim() || null };
    });
}

/** Lookups `size` at a time; once one fails because the engine did not answer, the rest are not tried. */
export async function usersOfAll(names: string[], size: number, lookup: (name: string) => Promise<VolumeUser[] | string> = usersOf): Promise<Array<VolumeUser[] | string>> {
  const results: Array<VolumeUser[] | string> = [];
  let stalled: string | undefined;
  for (let start = 0; start < names.length; start += size) {
    const batch = names.slice(start, start + size);
    if (stalled !== undefined) {
      results.push(...batch.map(() => `not asked, after an earlier lookup ${stalled}`));
      continue;
    }
    const found = await Promise.all(batch.map(lookup));
    stalled = found.find((result): result is string => typeof result === 'string' && result.includes(DEADLINE_TEXT));
    if (stalled !== undefined) stalled = 'did not answer';
    results.push(...found);
  }
  return results;
}

function useOf(users: VolumeUser[] | string): VolumeView['use'] {
  if (typeof users === 'string') return 'unknown';
  // A paused container is up: `volumes fork` pauses the users of a volume it copies.
  if (users.some((user) => user.state === 'running' || user.state === 'paused' || user.state === 'restarting')) return 'running';
  return users.length > 0 ? 'stopped' : 'none';
}


function ownerLabel(volume: VolumeView): string {
  if (volume.ownerKind === 'unknown') return '(labels could not be read)';
  if (volume.owner === null) return '(no portler.project label)';
  if (volume.ownerKind === 'name') return `${volume.owner} (production name)`;
  const folder = home(volume.owner);
  return volume.ownerFolder === 'gone' ? `${folder} (gone)` : volume.ownerFolder === 'unknown' ? `${folder} (cannot be checked)` : folder;
}

function projectLabel(volume: VolumeView): string {
  if (volume.owner === null) return '?';
  // Its label holds only the production `name:`, written as `ps --all` writes a `name:`.
  return volume.ownerKind === 'name' ? `(name: ${volume.owner})` : folderLabel(volume.owner);
}

export async function commandVolumesAll(args: ParsedArgs): Promise<number> {
  const [subcommand = 'list', ...rest] = args.positionals;
  if (!['list', 'ls'].includes(subcommand) || rest.length > 0) throw new UsageError('--all only applies to "portler volumes [list]"');
  for (const [given, flag] of [[args.file, '--file'], [args.volumeSet, '--volume-set'], [args.prod, '--prod'], [args.force, '--force'], [args.yes, '--yes']] as const) {
    if (given !== undefined && given !== false) throw new UsageError(`${flag} does not apply to "portler volumes --all"`);
  }

  const problems: string[] = [];
  const engineName = containerEngine();
  const version = await engine(['version', '--format', '{{.Server.Version}}']);
  if (version.code !== 0) {
    const reason = version.stderr.trim().split('\n')[0] || `exit code ${version.code}`;
    const name = engineName === 'podman' ? 'Podman' : 'Docker';
    process.stderr.write(`[portler] warning: ${name} is not reachable (${printable(reason)}), so no volumes could be listed; start it and retry\n`);
    if (args.json) printJson({ engine: { name: engineName, reachable: false, error: reason }, volumes: [], problems });
    return 3;
  }

  const listArgs = ['volume', 'ls', '--format', '{{.Name}}'];
  const listed = await engine(listArgs);
  if (listed.code !== 0) problems.push(failure(listArgs, listed));
  // Portler names every volume it makes portler-…; the labels then say whose it is.
  const names = listed.stdout.split('\n').map((line) => line.trim()).filter((name) => name.startsWith('portler-'));
  const nothing = names.length === 0;
  const [labels, sizes, users] = nothing ? [new Map<string, Record<string, string>>(), new Map<string, string>(), []] : await Promise.all([
    labelsOf(names, problems),
    engine(volumeSizesCommand()).then((result) => {
      if (result.code === 0) return parseVolumeSizes(result.stdout);
      problems.push(`volume sizes could not be read: ${failure(volumeSizesCommand(), result)}`);
      return new Map<string, string>();
    }),
    usersOfAll(names, USER_LOOKUPS_AT_ONCE),
  ]);
  const folders = new Map<string, Promise<FolderState>>();

  const volumes: VolumeView[] = await Promise.all(
    names.map(async (fullName, index): Promise<VolumeView> => {
      const volumeLabels = labels.get(fullName) ?? {};
      const owner = volumeLabels[PROJECT_LABEL] || null;
      const ownerKind = !labels.has(fullName) ? 'unknown' : owner === null ? null : path.isAbsolute(owner) ? 'folder' : 'name';
      let ownerFolder: FolderState | null = null;
      if (owner !== null && ownerKind === 'folder') {
        if (!folders.has(owner)) folders.set(owner, folderState(owner));
        ownerFolder = await folders.get(owner)!;
      }
      const found = users[index]!;
      if (typeof found === 'string') problems.push(`${fullName}: could not list the containers that use it: ${found}`);
      return {
        fullName,
        name: volumeLabels['portler.volume'] || null,
        volumeSet: volumeLabels['portler.volume-set'] || null,
        owner,
        ownerKind,
        ownerFolder,
        source: volumeLabels[SOURCE_LABEL] || null,
        size: sizes.get(fullName) ?? null,
        use: useOf(found),
        users: typeof found === 'string' ? [] : found,
      };
    }),
  );
  volumes.sort((left, right) => (left.owner ?? '\uffff').localeCompare(right.owner ?? '\uffff') || left.fullName.localeCompare(right.fullName));

  for (const problem of problems) process.stderr.write(`[portler] warning: ${printable(problem)}\n`);
  if (args.json) {
    const checkoutOf = checkoutReader();
    const withCheckouts = await Promise.all(
      volumes.map(async (volume) => ({
        ...volume,
        checkout: volume.owner !== null && volume.ownerFolder !== null ? await checkoutOf(volume.owner, volume.ownerFolder, volume.source) : null,
      })),
    );
    printJson({ engine: { name: engineName, reachable: true, error: null }, volumes: withCheckouts, problems });
  } else if (volumes.length === 0) {
    if (listed.code === 0) process.stdout.write('[portler] no Portler volumes on this machine.\n');
  } else {
    printTable(
      ['PROJECT', 'VOLUME', 'SET', 'SIZE', 'USE', 'USED BY', 'OWNER'],
      volumes.map((volume) => [
        printable(projectLabel(volume)),
        printable(volume.name ?? volume.fullName),
        printable(volume.volumeSet ?? '-'),
        volume.size ?? '-',
        volume.use,
        printable(volume.users.map((user) => (user.state === 'running' ? user.container : `${user.container} (${user.state})`)).join(', ') || '-'),
        printable(ownerLabel(volume)),
      ]),
    );
  }
  return problems.length > 0 ? 3 : 0;
}
