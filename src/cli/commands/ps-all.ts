// `ps --all`: every project Portler knows on this machine and what runs there. Read-only: it starts, stops, unpauses and
// deletes nothing, and a project it cannot check is listed with the reason instead of failing the command.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../config/index.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { readPids, serviceLiveness } from '../../process/index.ts';
import type { ServiceLiveness } from '../../process/index.ts';
import { pidsPath } from '../../process/pids.ts';
import { portlerDir, readState } from '../../state/index.ts';
import type { PidServiceInfo, PidsFile, PortlerConfig, PortTransport, StateFile } from '../../types/index.ts';
import { runCommand, type CommandRunner } from '../../util/exec.ts';
import { printable } from '../../util/terminal.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { knownProjects, type KnownProject } from '../known-projects.ts';
import { printJson, printTable, portLabel } from '../table.ts';
import { clusterRows, modeOf, sharedLabel, statusLabel, transportFromConfig } from './ps.ts';

/** How long one `docker inspect` of another project's container may take before it counts as unknown. */
const INSPECT_DEADLINE_MS = 10_000;

export type FolderState = 'present' | 'gone' | 'unknown';

/** As `clean --global` judges it: only a folder proven missing is gone. */
export async function folderState(dir: string): Promise<FolderState> {
  try {
    await fs.stat(dir);
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unknown';
  }
}

/** A runner that gives up after `ms`: a hung Docker daemon must not hold up the list. */
export function runnerWithDeadline(ms: number, run: CommandRunner = runCommand): CommandRunner {
  return async (command, args, input) => {
    const signal = AbortSignal.timeout(ms);
    try {
      return await run(command, args, input, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      return { code: -1, stdout: '', stderr: `${command} did not answer within ${ms / 1000} s` };
    }
  };
}

interface ServiceView {
  name: string;
  mode: 'local' | 'docker' | 'k8s' | null;
  prod: boolean;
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
  /** For the table: the ps status label. */
  label: string;
}

interface ProjectView {
  name: string;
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
}

/**
 * Another project's pids.json, read only when neither it nor `.portler/` is a link (as the port registry reads them).
 * `usable` false: `.portler/` must not be read at all; `pids` undefined: what runs there is not known.
 */
async function readProjectPids(dir: string, problems: string[]): Promise<{ pids: PidsFile | null | undefined; usable: boolean }> {
  for (const target of [portlerDir(dir), pidsPath(dir)]) {
    const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : error));
    if (stat === null) return { pids: null, usable: target !== portlerDir(dir) };
    if (stat instanceof Error) {
      problems.push(`cannot read ${target}: ${stat.message}`);
      return { pids: undefined, usable: false };
    }
    if (stat.isSymbolicLink()) {
      problems.push(`${target} is a symbolic link, not Portler's; it was not read`);
      return { pids: undefined, usable: false };
    }
  }
  try {
    return { pids: await readPids(dir), usable: true };
  } catch (error) {
    problems.push((error as Error).message);
    return { pids: undefined, usable: true };
  }
}

async function loadProjectConfig(known: KnownProject): Promise<{ config: PortlerConfig | null; file: string | null; error: string | null }> {
  const recorded = known.record?.file;
  const file = recorded && (await fs.lstat(recorded).catch(() => null))?.isFile() ? recorded : undefined;
  try {
    const config = await loadConfig(known.dir, file);
    return { config, file: config.filePath, error: null };
  } catch (error) {
    return { config: null, file: file ?? null, error: (error as Error).message };
  }
}

function recordedService(
  config: PortlerConfig | null,
  name: string,
  info: PidServiceInfo,
  liveness: ServiceLiveness,
  shared: string,
  earlierRun: boolean,
): ServiceView {
  const mode = modeOf(info);
  return {
    name,
    mode,
    prod: info.prod === true,
    pid: info.pid,
    status: liveness.status,
    via: liveness.status === 'running' ? liveness.via : null,
    port: info.port ?? null,
    transport: info.port === undefined ? null : mode === 'k8s' ? 'tcp' : transportFromConfig(config, name),
    url: info.url ?? null,
    shared: shared === '-' ? null : shared,
    container: info.dockerContainer ?? null,
    image: info.image ?? null,
    volumeSet: info.volumeSet ?? null,
    share: info.share?.target ?? null,
    startedAt: info.startedAt,
    earlierRun,
    label: statusLabel(liveness),
  };
}

function stoppedService(config: PortlerConfig, name: string, state: StateFile | null): ServiceView {
  const assignment = state?.services[name];
  return {
    name, mode: null, prod: false, pid: null, status: 'stopped', via: null,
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
  const { config, file, error } = folder === 'present' ? await loadProjectConfig(known) : { config: null, file: known.record?.file ?? null, error: null };

  // A folder that is gone (or cannot be read) leaves only the copy of its pids.json.
  const current = known.copies.find((copy) => copy.kind === 'current')?.pids ?? null;
  // A folder that cannot be checked and has no copy: what runs there is not known.
  const read = folder === 'present' ? await readProjectPids(known.dir, problems) : { pids: folder === 'unknown' ? current ?? undefined : current, usable: false };
  const pids = read.pids ?? null;
  const recorded: Array<{ name: string; info: PidServiceInfo; earlierRun: boolean }> = [
    ...Object.entries(pids?.services ?? {}).map(([name, info]) => ({ name, info, earlierRun: false })),
    ...known.copies.filter((copy) => copy.kind === 'earlier').flatMap((copy) => Object.entries(copy.pids.services).map(([name, info]) => ({ name, info, earlierRun: true }))),
  ];
  const liveness = await Promise.all(recorded.map(({ name, info }) => serviceLiveness(known.dir, name, info, run)));
  // What an earlier run left and is gone since is nobody's business any more.
  const kept = recorded.flatMap((entry, index) => (entry.earlierRun && liveness[index]!.status === 'dead' ? [] : [{ ...entry, liveness: liveness[index]! }]));
  for (const { name, info, liveness: entry } of kept) {
    if (entry.status === 'unknown') problems.push(`could not inspect container "${info.dockerContainer}" of ${name}: ${entry.message}`);
    if (entry.status === 'running' && entry.via === 'group') problems.push(`${name}: ${entry.message}`);
  }
  const shared = await Promise.all(kept.map(({ name, info, liveness: entry }) => sharedLabel(config, name, info, entry)));
  const services = kept.map(({ name, info, liveness: entry, earlierRun }, index) => recordedService(config, name, info, entry, shared[index]!, earlierRun));

  let clusterUnreachable = false;
  if (config && read.usable) {
    const live = new Set(services.filter((service) => service.status !== 'dead' && !service.earlierRun).map((service) => service.name));
    const cluster = await clusterRows(config, live).catch((clusterError: Error) => ({ rows: [], unreachable: clusterError.message }));
    if (cluster.unreachable !== undefined) {
      clusterUnreachable = true;
      problems.push(`could not reach the cluster this project runs in (${cluster.unreachable})`);
    }
    for (const row of cluster.rows) {
      // A dead local entry of a service that runs in the cluster shows as its cluster row, as in `ps`.
      const dead = services.findIndex((service) => service.name === row.name && !service.earlierRun);
      if (dead >= 0) services.splice(dead, 1);
      services.push({
        name: row.name, mode: 'k8s', prod: false, pid: null, status: row.status, via: 'cluster', port: null, transport: null, url: null,
        shared: null, container: null, image: null, volumeSet: null, share: null, startedAt: null, earlierRun: false,
        label: row.status === 'running' ? 'running (cluster)' : 'unknown (cluster unreachable)',
      });
    }
  }

  let state: StateFile | null = null;
  if (config) {
    if (read.usable) {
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
    name: config?.name ?? path.basename(known.dir),
    dir: known.dir,
    folder,
    // A pids.json that cannot be read may record services that run.
    status: statuses.has('running') ? 'running' : statuses.has('unknown') || read.pids === undefined ? 'unknown' : 'stopped',
    config: { file, error },
    projectUrl: config?.proxy ? state?.services[PROXY_SERVICE_NAME]?.url ?? null : null,
    lastUpAt: known.record?.lastUpAt ?? null,
    services,
    problems,
    clusterUnreachable,
  };
}

function serviceJson(service: ServiceView): Omit<ServiceView, 'label'> {
  const { label, ...json } = service;
  void label;
  return json;
}

const STATUS_ORDER = { running: 0, unknown: 1, stopped: 2 } as const;

function home(dir: string): string {
  const homeDir = os.homedir();
  return dir === homeDir || dir.startsWith(`${homeDir}${path.sep}`) ? `~${dir.slice(homeDir.length)}` : dir;
}

function folderNote(project: ProjectView): string {
  if (project.folder === 'gone') return project.status === 'stopped' ? 'folder gone' : 'folder gone; "portler clean --global" stops what still runs';
  if (project.folder === 'unknown') return 'folder cannot be checked';
  return project.config.error ? 'portler.yml cannot be loaded' : '';
}

function printProjects(projects: ProjectView[]): void {
  if (projects.length === 0) {
    process.stdout.write('[portler] no projects known on this machine yet. "portler up" in a project adds it.\n');
    return;
  }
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
    process.stdout.write(`${printable(project.name)}  ${project.status}  ${printable(home(project.dir))}${notes.length > 0 ? `  (${printable(notes.join(', '))})` : ''}\n`);
    const rows = project.services
      .filter((service) => service.status !== 'stopped')
      .map((service) => {
        const mode = service.mode === null ? '-' : `${service.mode}${service.prod ? ' (prod)' : ''}`;
        return [
          `${printable(service.name)}${service.earlierRun ? ' (earlier run)' : ''}`,
          mode,
          service.label,
          service.port === null ? '-' : portLabel(service.port, (service.transport ?? undefined) as PortTransport | undefined),
          service.url ?? '-',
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
        printable(project.name),
        project.lastUpAt ? project.lastUpAt.slice(0, 16).replace('T', ' ') : '-',
        `${printable(home(project.dir))}${folderNote(project) ? ` (${folderNote(project)})` : ''}`,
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
    (left, right) => STATUS_ORDER[left.status] - STATUS_ORDER[right.status] || left.name.localeCompare(right.name) || left.dir.localeCompare(right.dir),
  );

  for (const problem of problems) process.stderr.write(`[portler] warning: ${printable(problem)}\n`);
  for (const project of projects) {
    for (const problem of project.problems) process.stderr.write(`[portler] warning: ${printable(project.name)} (${printable(project.dir)}): ${printable(problem)}\n`);
    if (project.config.error && project.folder === 'present') {
      process.stderr.write(`[portler] warning: ${printable(project.name)} (${printable(project.dir)}): ${printable(project.config.error)}\n`);
    }
  }

  if (args.json) {
    printJson({
      projects: projects.map((project) => ({
        name: project.name,
        dir: project.dir,
        folder: project.folder,
        status: project.status,
        config: project.config,
        projectUrl: project.projectUrl,
        lastUpAt: project.lastUpAt,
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
