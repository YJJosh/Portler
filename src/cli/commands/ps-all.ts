// `ps --all`: every project Portler knows on this machine and what runs there. Read-only: it starts, stops, unpauses and
// deletes nothing, and a project it cannot check is listed with the reason instead of failing the command.
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../../config/index.ts';
import { ConfigNotFoundError } from '../../config/loader.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { readPids, serviceLiveness } from '../../process/index.ts';
import type { ServiceLiveness } from '../../process/index.ts';
import { pidsPath } from '../../process/pids.ts';
import { launchContextPath, launchedServices, readLaunchContext } from '../../k8s/index.ts';
import { assertUsablePortlerDir, portlerDir, readState, statePath } from '../../state/index.ts';
import { lifecycleLockHolder, STARTING_PURPOSES } from '../../state/lock.ts';
import type { PidServiceInfo, PidsFile, PortlerConfig, PortTransport, StateFile } from '../../types/index.ts';
import type { CommandRunner } from '../../util/exec.ts';
import { runnerWithDeadline } from '../bounded-runner.ts';
import { withoutAdvice } from '../../update/hint.ts';
import { printable } from '../../util/terminal.ts';
import { fitEnd, fitMiddle } from '../../util/text-width.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { checkoutReader, folderState, home, knownProjects, projectLabel, type FolderState, type KnownProject } from '../known-projects.ts';
import { printJson, printTable, portLabel } from '../table.ts';
import { clusterRows, modeOf, sharedLabel, statusLabel, transportFromConfig } from './ps.ts';

/** How long one `docker inspect` of another project's container may take before it counts as unknown. */
const INSPECT_DEADLINE_MS = 10_000;
/** How long one project's cluster lookups (several kubectl calls) may take together. */
const CLUSTER_DEADLINE_MS = 15_000;

interface ServiceView {
  name: string;
  mode: 'local' | 'docker' | 'k8s' | null;
  /** How `up` started it: `docker` for `up docker`, where `mode` is also `docker` for a container of a plain `up`. */
  runMode: 'local' | 'docker' | 'k8s' | null;
  prod: boolean;
  /** `false` when it was started with `--no-setup`. */
  setup: boolean | null;
  pid: number | null;
  status: 'running' | 'dead' | 'unknown' | 'stopped';
  via: string | null;
  port: number | null;
  transport: string | null;
  url: string | null;
  shared: string | null;
  container: string | null;
  image: string | null;
  volumeSet: string | null;
  share: string | null;
  startedAt: string | null;
  earlierRun: boolean;
  /** The run that recorded it still waits for it to be ready (as in `ps`). */
  starting: boolean;
  /** For the table: the ps status label. */
  label: string;
}

interface ProjectView {
  /** `name:` from portler.yml, else the folder's name (the JSON `name`). */
  name: string;
  /** What every list of all projects calls it (`projectLabel`). */
  folderName: string;
  dir: string;
  folder: FolderState;
  status: 'running' | 'unknown' | 'stopped';
  config: { file: string | null; error: string | null };
  projectUrl: string | null;
  lastUpAt: string | null;
  services: ServiceView[];
  problems: string[];
  /** The cluster `up k8s` deployed to could not be asked. */
  clusterUnreachable: boolean;
  /** An `up` or `restart` holds the project's lifecycle lock now: what it does, for the table. */
  startingBy: string | null;
}

type EntryCheck = 'absent' | 'file' | 'unusable';

/** A path in another project's `.portler/`, read only when it is no link (as the port registry reads them). */
async function checkEntry(target: string, problems: string[], kind: 'directory' | 'file' = 'file'): Promise<EntryCheck> {
  const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : error));
  if (stat === null) return 'absent';
  if (stat instanceof Error) {
    problems.push(`cannot read ${target}: ${stat.message}`);
    return 'unusable';
  }
  if (stat.isSymbolicLink()) {
    problems.push(`${target} is a symbolic link, not Portler's; it was not read`);
    return 'unusable';
  }
  // A FIFO or device in its place would block the read.
  if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) {
    problems.push(`${target} is not a ${kind === 'directory' ? 'folder' : 'plain file'}; it was not read`);
    return 'unusable';
  }
  return 'file';
}

// In the machine's time zone, as `ls -l` shows times; `--json` keeps the ISO time in UTC.
function localMinute(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '-';
  const two = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export interface ProjectState {
  /** undefined: pids.json exists but could not be read, so what runs there is not known. */
  pids: PidsFile | null | undefined;
  /** state.json may be read. */
  state: boolean;
  /** k8s-context.json: none, one that may be read, or one in its place that must not be. */
  k8s: EntryCheck;
}

export async function readProjectState(dir: string, problems: string[]): Promise<ProjectState> {
  const root = await checkEntry(portlerDir(dir), problems, 'directory');
  if (root === 'absent') return { pids: null, state: false, k8s: 'absent' };
  // Nothing in it is read, so nothing is known of a cluster either: the project is unknown through `pids`.
  if (root === 'unusable') return { pids: undefined, state: false, k8s: 'absent' };
  const [pidsEntry, stateEntry, k8sEntry] = await Promise.all(
    [pidsPath(dir), statePath(dir), launchContextPath(dir)].map((target) => checkEntry(target, problems)),
  );
  let pids: PidsFile | null | undefined = pidsEntry === 'absent' ? null : undefined;
  if (pidsEntry === 'file') {
    pids = await readPids(dir).catch((error: Error) => {
      problems.push(error.message);
      return undefined;
    });
  }
  return { pids, state: stateEntry === 'file', k8s: k8sEntry };
}

async function loadProjectConfig(known: KnownProject): Promise<{ config: PortlerConfig | null; file: string | null; error: string | null }> {
  // The file `up` read, which `--file` may have named; never another one in its place.
  const file = known.record?.file;
  try {
    // This shell's PORTLER_VOLUME_SET is not another project's.
    // A project without services lists what .portler/ still records, as in its own folder.
    const config = await loadConfig(known.dir, file, { volumeSetEnv: false, allowNoServices: true });
    return { config, file: config.filePath, error: null };
  } catch (error) {
    // loadConfig speaks of the current directory, which is not this project's. One line per project: the advice
    // under an error is for a command run in its folder.
    const message = error instanceof ConfigNotFoundError ? error.fact : withoutAdvice((error as Error).message);
    return { config: null, file: file ?? null, error: message.replace('in the current directory', `in ${known.dir}`) };
  }
}

function recordedService(
  config: PortlerConfig | null,
  name: string,
  info: PidServiceInfo,
  liveness: ServiceLiveness,
  shared: string,
  earlierRun: boolean,
  starting: boolean,
): ServiceView {
  const mode = modeOf(info);
  return {
    name,
    mode,
    runMode: info.runMode ?? null,
    prod: info.prod === true,
    setup: info.setup !== false,
    pid: info.pid,
    status: liveness.status,
    via: liveness.status === 'running' ? liveness.via : null,
    starting,
    port: info.port ?? null,
    transport: info.port === undefined ? null : mode === 'k8s' ? 'tcp' : transportFromConfig(config, name),
    url: info.url ?? null,
    shared: shared === '-' ? null : shared,
    container: info.dockerContainer ?? null,
    image: info.image ?? null,
    // '' records the base set.
    volumeSet: info.volumeSet || null,
    share: info.share?.target ?? null,
    startedAt: info.startedAt,
    earlierRun,
    label: starting ? 'starting' : statusLabel(liveness),
  };
}

function clusterService(name: string, status: 'running' | 'unknown'): ServiceView {
  return {
    name, mode: 'k8s', runMode: 'k8s', prod: false, setup: null, pid: null, status, via: 'cluster', starting: false, port: null, transport: null, url: null,
    shared: null, container: null, image: null, volumeSet: null, share: null, startedAt: null, earlierRun: false,
    label: status === 'running' ? 'running (cluster)' : 'unknown (cluster unreachable)',
  };
}

function stoppedService(config: PortlerConfig, name: string, state: StateFile | null): ServiceView {
  const assignment = state?.services[name];
  return {
    name, mode: null, runMode: null, prod: false, setup: null, pid: null, status: 'stopped', via: null, starting: false,
    port: assignment?.port ?? null,
    transport: assignment ? assignment.transport ?? 'tcp' : name === PROXY_SERVICE_NAME ? 'tcp' : transportFromConfig(config, name),
    url: assignment?.url ?? null,
    shared: null, container: null, image: null, volumeSet: null, share: null, startedAt: null, earlierRun: false,
    label: 'stopped',
  };
}

async function inspectProject(known: KnownProject, run: CommandRunner): Promise<ProjectView> {
  const problems: string[] = [];
  const folder = await folderState(known.dir);
  if (folder === 'unknown') problems.push(`cannot tell whether ${known.dir} still exists`);
  // As every command checks its own: a link anywhere in `.portler/` (a preset or --file there too) is never followed.
  const unsafe = folder === 'present' ? await assertUsablePortlerDir(known.dir, { stopOnly: true }).then(() => null, (unsafeError: Error) => unsafeError.message) : null;
  if (unsafe !== null) problems.push(unsafe);
  const { config, file, error } = folder === 'present' && unsafe === null
    ? await loadProjectConfig(known)
    : { config: null, file: known.record?.file ?? null, error: unsafe === null ? null : 'not loaded: its .portler/ is not safe to read' };

  // A folder that is gone (or cannot be checked) leaves only the copy of its pids.json; one that cannot be checked and
  // has no copy: what runs there is not known.
  const current = known.copies.find((copy) => copy.kind === 'current')?.pids ?? null;
  const read: ProjectState = unsafe !== null
    ? { pids: undefined, state: false, k8s: 'absent' }
    : folder === 'present'
    ? await readProjectState(known.dir, problems)
    : { pids: folder === 'unknown' ? current ?? undefined : current, state: false, k8s: 'absent' };
  const pids = read.pids ?? null;
  // A folder whose pids.json is gone while the copy still records a run: what that run left is tracked nowhere else.
  const orphaned = folder === 'present' && read.pids === null && current ? [current] : [];
  const recorded: Array<{ name: string; info: PidServiceInfo; earlierRun: boolean }> = [
    ...Object.entries(pids?.services ?? {}).map(([name, info]) => ({ name, info, earlierRun: false })),
    ...[...orphaned, ...known.copies.filter((copy) => copy.kind === 'earlier').map((copy) => copy.pids)].flatMap((copy) =>
      Object.entries(copy.services).map(([name, info]) => ({ name, info, earlierRun: true })),
    ),
  ];
  const liveness = await Promise.all(recorded.map(({ name, info }) => serviceLiveness(known.dir, name, info, run)));
  // What an earlier run left and is gone since is nobody's business any more.
  const kept = recorded.flatMap((entry, index) => (entry.earlierRun && liveness[index]!.status === 'dead' ? [] : [{ ...entry, liveness: liveness[index]! }]));
  for (const { name, info, liveness: entry } of kept) {
    if (entry.status === 'unknown') problems.push(`could not inspect container "${info.dockerContainer}" of ${name}: ${entry.message}`);
    if (entry.status === 'running' && entry.via === 'group') problems.push(`${name}: ${entry.message}`);
  }
  const shared = await Promise.all(kept.map(({ name, info, liveness: entry }) => sharedLabel(config, name, info, entry)));
  // Also with nothing recorded yet: `up` may still be in its setup steps.
  const holder = folder === 'present' && unsafe === null ? await lifecycleLockHolder(known.dir).catch(() => null) : null;
  const startingBy = holder?.purpose !== undefined && STARTING_PURPOSES.includes(holder.purpose) ? `${holder.purpose}, pid ${holder.pid}` : null;
  const services = kept.map(({ name, info, liveness: entry, earlierRun }, index) =>
    recordedService(config, name, info, entry, shared[index]!, earlierRun, holder !== null && !earlierRun && info.startingBy === holder.pid && entry.status === 'running'));

  let clusterUnreachable = false;
  // As `ps`: the cluster is asked only while `up k8s` has a launch record. One that cannot be read may name a cluster
  // that runs some of the services.
  let launch: 'none' | 'recorded' | 'unreadable' = read.k8s === 'unusable' ? 'unreadable' : 'none';
  if (read.k8s === 'file') {
    launch = await readLaunchContext(known.dir).then(
      (context) => (context === null ? 'none' : 'recorded'),
      (launchError: Error) => {
        problems.push(launchError.message);
        return 'unreadable';
      },
    );
  }
  const replaceWithClusterRow = (name: string, status: 'running' | 'unknown'): void => {
    // A dead local entry of a service that runs in the cluster shows as its cluster row, as in `ps`.
    const dead = services.findIndex((service) => service.name === name && !service.earlierRun && service.status === 'dead');
    if (dead >= 0) services.splice(dead, 1);
    if (!services.some((service) => service.name === name && !service.earlierRun)) services.push(clusterService(name, status));
  };
  if (launch === 'unreadable') {
    clusterUnreachable = true;
  } else if (launch === 'recorded' && config) {
    const live = new Set(services.filter((service) => service.status !== 'dead' && !service.earlierRun).map((service) => service.name));
    const cluster = await clusterRows(config, live, runnerWithDeadline(CLUSTER_DEADLINE_MS, { shared: true })).catch((clusterError: Error) => ({ rows: [], unreachable: clusterError.message }));
    for (const row of cluster.rows) replaceWithClusterRow(row.name, row.status);
    if (cluster.unreachable !== undefined) {
      clusterUnreachable = true;
      problems.push(`could not reach the cluster this project runs in (${cluster.unreachable})`);
      // Also what `up k8s` recorded under a name portler.yml no longer has, which plain `ps` leaves out.
      for (const name of (await launchedServices(known.dir).catch(() => undefined)) ?? []) replaceWithClusterRow(name, 'unknown');
    }
  } else if (launch === 'recorded') {
    // Without a portler.yml the cluster cannot be asked which Deployments are this project's: what `up k8s` recorded may run.
    clusterUnreachable = true;
    problems.push('portler.yml cannot be loaded, so the cluster "up k8s" deployed to was not asked');
    for (const name of (await launchedServices(known.dir).catch(() => undefined)) ?? []) replaceWithClusterRow(name, 'unknown');
  }

  let state: StateFile | null = null;
  if (config) {
    if (read.state) {
      state = await readState(known.dir).catch((stateError: Error) => {
        problems.push(stateError.message);
        return null;
      });
    }
    const names = [...Object.keys(config.services), ...(config.proxy ? [PROXY_SERVICE_NAME] : [])];
    for (const name of names) {
      if (!services.some((service) => service.name === name)) services.push(stoppedService(config, name, state));
    }
  }

  const statuses = new Set(services.map((service) => service.status));
  return {
    // As before this field had a folder name too ("" for /): scripts may compare it.
    name: config?.name ?? path.basename(known.dir),
    folderName: projectLabel(known.dir),
    dir: known.dir,
    folder,
    // A pids.json that cannot be read may record services that run; a cluster that cannot be asked may run some.
    status: statuses.has('running') ? 'running' : statuses.has('unknown') || read.pids === undefined || clusterUnreachable ? 'unknown' : 'stopped',
    config: { file, error },
    projectUrl: config?.proxy ? state?.services[PROXY_SERVICE_NAME]?.url ?? null : null,
    lastUpAt: known.record?.lastUpAt ?? null,
    services,
    problems,
    clusterUnreachable,
    startingBy,
  };
}

function serviceJson(service: ServiceView): Omit<ServiceView, 'label'> {
  const { label, ...json } = service;
  void label;
  return json;
}

const STATUS_ORDER = { running: 0, unknown: 1, stopped: 2 } as const;


function folderNote(project: ProjectView): string {
  if (project.folder === 'gone') return project.status === 'stopped' ? 'folder gone' : 'folder gone; "portler clean --global" stops what still runs';
  if (project.folder === 'unknown') return 'folder cannot be checked';
  if (project.config.error) return 'portler.yml cannot be loaded';
  return project.status === 'stopped' && project.startingBy ? project.startingBy : '';
}

/** The folder's name, and the `name:` from portler.yml when that differs. */
// Longer names and folders are cut, so one of them does not widen every row; --json has them whole.
const NAME_COLUMNS = 40;
const FOLDER_COLUMNS = 80;

// Escaped before it is measured and cut, with tabs and line breaks as spaces, so a cell is one line of known width.
function cell(text: string): string {
  return printable(text).replace(/[\t\r\n]/g, ' ');
}

function nameText(project: ProjectView): string {
  const folderName = fitEnd(cell(project.folderName), NAME_COLUMNS);
  return project.name === project.folderName || project.name === path.basename(project.dir) ? folderName : `${folderName} (name: ${fitEnd(cell(project.name), NAME_COLUMNS)})`;
}

function folderText(project: ProjectView): string {
  return fitMiddle(cell(home(project.dir)), FOLDER_COLUMNS);
}

/** folderText, but whole for folders that would look the same once cut. */
function folderTexts(projects: readonly ProjectView[]): Map<ProjectView, string> {
  const cut = new Map(projects.map((project) => [project, folderText(project)]));
  const counts = new Map<string, number>();
  for (const text of cut.values()) counts.set(text, (counts.get(text) ?? 0) + 1);
  for (const [project, text] of cut) if ((counts.get(text) ?? 0) > 1) cut.set(project, cell(home(project.dir)));
  return cut;
}

function printProjects(projects: ProjectView[]): void {
  if (projects.length === 0) {
    process.stdout.write('[portler] no projects known on this machine yet. "portler up" in a project adds it.\n');
    return;
  }
  const folders = folderTexts(projects);
  const active = projects.filter((project) => project.status !== 'stopped');
  for (const project of active) {
    // Only an entry whose container mounts "@" volumes records a set.
    const sets = [...new Set(project.services.map((service) => service.volumeSet).filter((set) => set !== null))];
    const shares = [...new Set(project.services.map((service) => service.share).filter((share) => share !== null))];
    const notes = [
      ...(sets.length > 0 ? [`volume set${sets.length > 1 ? 's' : ''}: ${sets.join(', ')}`] : []),
      ...(shares.length > 0 ? [`shared: ${shares.join(', ')}`] : []),
      ...(project.projectUrl ? [`url: ${project.projectUrl}`] : []),
      ...(folderNote(project) ? [folderNote(project)] : []),
    ];
    process.stdout.write(`${nameText(project)}  ${project.status}  ${folders.get(project)!}${notes.length > 0 ? `  (${printable(notes.join(', '))})` : ''}\n`);
    const rows = project.services
      .filter((service) => service.status !== 'stopped')
      .map((service) => {
        const mode = service.mode === null ? '-' : `${service.mode}${service.prod ? ' (prod)' : ''}`;
        return [
          `${printable(service.name)}${service.earlierRun ? ' (earlier run)' : ''}`,
          mode,
          service.label,
          service.port === null ? '-' : portLabel(service.port, (service.transport ?? undefined) as PortTransport | undefined),
          printable(service.url ?? '-'),
        ];
      });
    if (rows.length > 0) printTable(['SERVICE', 'MODE', 'STATUS', 'PORT', 'URL'], rows, '  ');
    else process.stdout.write('  what runs there could not be read; the warnings above say why\n');
    process.stdout.write('\n');
  }
  const stopped = projects.filter((project) => project.status === 'stopped');
  if (stopped.length > 0) {
    printTable(
      ['STOPPED', 'LAST UP', 'FOLDER'],
      stopped.map((project) => [
        nameText(project),
        project.lastUpAt ? localMinute(project.lastUpAt) : '-',
        `${folders.get(project)!}${folderNote(project) ? ` (${folderNote(project)})` : ''}`,
      ]),
    );
  }
}

export async function commandPsAll(args: ParsedArgs): Promise<number> {
  if (args.positionals.length > 0) throw new UsageError('"portler ps --all" lists every project; it takes no service names');
  if (args.file !== undefined) throw new UsageError('--file does not apply to "portler ps --all"');

  const problems: string[] = [];
  const known = await knownProjects(problems);
  const run = runnerWithDeadline(INSPECT_DEADLINE_MS);
  const projects = (await Promise.all(known.map((project) => inspectProject(project, run)))).sort(
    (left, right) => STATUS_ORDER[left.status] - STATUS_ORDER[right.status] || left.folderName.localeCompare(right.folderName) || left.dir.localeCompare(right.dir),
  );

  for (const problem of problems) process.stderr.write(`[portler] warning: ${printable(problem)}\n`);
  for (const project of projects) {
    for (const problem of project.problems) process.stderr.write(`[portler] warning: ${nameText(project)} (${folderText(project)}): ${printable(problem)}\n`);
    if (project.config.error && project.folder === 'present') {
      process.stderr.write(`[portler] warning: ${nameText(project)} (${folderText(project)}): ${printable(project.config.error)}\n`);
    }
  }

  if (args.json) {
    const checkoutOf = checkoutReader();
    const checkouts = await Promise.all(projects.map((project) => checkoutOf(project.dir, project.folder)));
    printJson({
      projects: projects.map((project, index) => ({
        name: project.name,
        folderName: project.folderName,
        dir: project.dir,
        folder: project.folder,
        checkout: checkouts[index]!,
        status: project.status,
        config: project.config,
        projectUrl: project.projectUrl,
        lastUpAt: project.lastUpAt,
        starting: project.startingBy !== null,
        services: project.services.map(serviceJson),
        problems: project.problems,
      })),
      problems,
    });
  } else {
    printProjects(projects);
  }
  // As `ps`: what the list shows may be incomplete.
  return projects.some((project) => project.clusterUnreachable) ? 3 : 0;
}
