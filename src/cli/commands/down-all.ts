// `down --all`: stop what runs in every project Portler knows on this machine, from any folder. Without --yes it only
// lists what it would stop. Each project is stopped the way `down` stops it when its portler.yml cannot be read: by its
// own pids.json alone, with the same identity checks (never --force). Another project's portler.yml is never loaded.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { releasePorts } from '../../ports/index.ts';
import { forgetStopped, serviceLiveness, stopServices } from '../../process/index.ts';
import { pidsPath, projectPidStore, type PidStore } from '../../process/pids.ts';
import { launchedServices } from '../../k8s/index.ts';
import { identityVerdict, recordedIdentity } from '../../process/identity.ts';
import type { ServiceLiveness, StopResult } from '../../process/index.ts';
import { assertUsablePortlerDir, portlerDir } from '../../state/index.ts';
import { pathExists } from '../../util/fs.ts';
import { withLifecycleLock } from '../../state/lock.ts';
import { LockTimeoutError } from '../../util/lock.ts';
import type { PidServiceInfo, PidsFile } from '../../types/index.ts';
import type { CommandRunner } from '../../util/exec.ts';
import { printable } from '../../util/terminal.ts';
import { unpauseLeftovers } from '../../volumes/pause.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { runnerWithDeadline } from '../bounded-runner.ts';
import { folderState, home, knownProjects, projectLabel, type KnownProject } from '../known-projects.ts';
import { printTable } from '../table.ts';
import { readProjectState } from './ps-all.ts';
import { modeOf } from './ps.ts';

/** How long one `docker inspect` while listing may take before the service counts as unknown. */
const INSPECT_DEADLINE_MS = 10_000;
/** How long one Docker command while stopping (`docker rm -f`, `docker network rm`) may take. */
const STOP_DEADLINE_MS = 30_000;
/** How long to wait for a project another Portler command (an `up`, a `down`) holds. */
const LOCK_WAIT_MS = 10_000;

interface Entry {
  name: string;
  info: PidServiceInfo;
  liveness: ServiceLiveness;
  /** Why `down` will not signal it, when it will not. */
  unproven: string | null;
}

/** A project whose own pids.json records something that may still run: `--yes` stops it. */
interface Target {
  dir: string;
  /** The entries as read while listing: under the lock they must still be these. */
  services: string;
  entries: Entry[];
}

/** Something that runs, but that `down --all` does not stop, with why. */
interface LeftRunning {
  dir: string;
  services: string[];
  reason: string;
}

interface Plan {
  targets: Target[];
  left: LeftRunning[];
  notChecked: Array<{ dir: string; reason: string }>;
  /** Problems that belong to no project (an unreadable registry or runs/ folder). */
  problems: string[];
}

function label(dir: string): string {
  return printable(projectLabel(dir));
}

/** What the lines after the table call each project: its folder's name, and the folder too when another project it
 * stops has a folder of the same name (two checkouts `~/a/app` and `~/b/app`). */
function lineNames(targets: readonly Target[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const { dir } of targets) {
    const name = label(dir);
    count.set(name, (count.get(name) ?? 0) + 1);
  }
  return new Map(targets.map(({ dir }) => {
    const name = label(dir);
    return [dir, count.get(name)! > 1 ? `${name} (${printable(home(dir))})` : name];
  }));
}

function modeText(info: PidServiceInfo): string {
  const mode = modeOf(info);
  return mode === 'k8s' ? 'k8s port-forward' : mode;
}

function entryText(entry: Entry): string {
  if (entry.liveness.status === 'dead') return `${printable(entry.name)} (not running; what is left in Docker is removed)`;
  const text = `${printable(entry.name)} (${modeText(entry.info)}`;
  return entry.unproven ? `${text}; ${entry.unproven}, so it may be left running)` : `${text})`;
}

// What `down` will refuse to signal without --force, said before it is asked to.
async function unproven(info: PidServiceInfo, liveness: ServiceLiveness): Promise<string | null> {
  if (liveness.status === 'unknown') return 'its container could not be inspected';
  if (liveness.status !== 'running') return null;
  if (liveness.via === 'group') return "its process group is not proven Portler's";
  if (liveness.via === 'container') return null;
  const identity = recordedIdentity(info);
  const verdict = identityVerdict(identity.token, await identity.read(info.pid), true);
  return verdict === 'match' ? null : 'its process is not proven to be the one Portler started';
}

/** `withCleanup`: also dead entries that still name a Docker container or network (the project's own pids.json). */
async function liveEntries(dir: string, pids: PidsFile, run: CommandRunner, withCleanup = false): Promise<Entry[]> {
  const entries = Object.entries(pids.services);
  const liveness = await Promise.all(entries.map(([name, info]) => serviceLiveness(dir, name, info, run)));
  // An entry kept after a Docker container or network could not be removed: `down` there retries that cleanup.
  const pending = (info: PidServiceInfo): boolean => info.dockerContainer !== undefined || info.dockerNetwork !== undefined;
  const live = entries.flatMap(([name, info], index) =>
    liveness[index]!.status === 'dead' && !(withCleanup && pending(info)) ? [] : [{ name, info, liveness: liveness[index]! }],
  );
  return Promise.all(live.map(async (entry) => ({ ...entry, unproven: await unproven(entry.info, entry.liveness) })));
}

async function liveNames(dir: string, copies: readonly PidsFile[], run: CommandRunner): Promise<string[]> {
  const found = await Promise.all(copies.map((copy) => liveEntries(dir, copy, run)));
  return [...new Set(found.flat().map((entry) => entry.name))];
}

async function planProject(known: KnownProject, plan: Plan, run: CommandRunner): Promise<void> {
  const { dir } = known;
  const folder = await folderState(dir);
  if (folder === 'unknown') {
    plan.notChecked.push({ dir, reason: 'cannot tell whether the folder still exists' });
    return;
  }
  if (folder === 'gone') {
    const names = await liveNames(dir, known.copies.map((copy) => copy.pids), run);
    if (names.length > 0) plan.left.push({ dir, services: names, reason: 'its folder is gone; "portler clean --global" stops what it left' });
    return;
  }
  try {
    await assertUsablePortlerDir(dir, { stopOnly: true });
  } catch (error) {
    plan.notChecked.push({ dir, reason: (error as Error).message });
    return;
  }
  const problems: string[] = [];
  const state = await readProjectState(dir, problems);
  if (state.pids === undefined) {
    plan.notChecked.push({ dir, reason: problems.join('; ') || 'its pids.json could not be read' });
    return;
  }
  // What an earlier run of this folder left: `down` there does not stop it either.
  const current = known.copies.find((copy) => copy.kind === 'current')?.pids;
  const earlier = [
    ...(state.pids === null && current ? [current] : []),
    ...known.copies.filter((copy) => copy.kind === 'earlier').map((copy) => copy.pids),
  ];
  const leftOver = await liveNames(dir, earlier, run);
  if (leftOver.length > 0) {
    plan.left.push({ dir, services: leftOver, reason: 'an earlier run of this folder started them; Portler does not stop those (see "portler ps -a")' });
  }
  // What `up k8s` deployed is not deleted: only port-forwards stop.
  // A record whose services were all deleted by `down k8s <service>` names nothing left in the cluster.
  const deployed = state.k8s === 'file' ? await launchedServices(dir).then((names) => names === undefined || names.length > 0, () => true) : state.k8s !== 'absent';
  if (deployed) {
    plan.left.push({ dir, services: ['what "portler up k8s" deployed'], reason: `the cluster is not touched; "portler down k8s" in ${home(dir)} deletes it` });
  }
  if (state.pids === null) return;
  const entries = await liveEntries(dir, state.pids, run, true);
  if (entries.length === 0) return;
  plan.targets.push({ dir, services: listedServices(state.pids.services), entries });
}

// Without the starting marks: a service that became ready since it was listed is the same service.
function listedServices(services: PidsFile['services']): string {
  return JSON.stringify(Object.fromEntries(Object.entries(services).map(([name, { startingBy: _, ...info }]) => [name, info])));
}

async function makePlan(): Promise<Plan> {
  const plan: Plan = { targets: [], left: [], notChecked: [], problems: [] };
  const projects = await knownProjects(plan.problems);
  // Once one inspect did not answer, the engine is stuck: the rest are not asked, and count as unknown.
  const run = runnerWithDeadline(INSPECT_DEADLINE_MS, { stopAfterMiss: true });
  await Promise.all(
    projects.map((known) =>
      // One project that cannot be checked (a damaged entry) never keeps the others from the list.
      planProject(known, plan, run).catch((error: Error) => plan.notChecked.push({ dir: known.dir, reason: error.message })),
    ),
  );
  const byName = (a: { dir: string }, b: { dir: string }): number => label(a.dir).localeCompare(label(b.dir)) || a.dir.localeCompare(b.dir);
  plan.targets.sort(byName);
  plan.left.sort(byName);
  plan.notChecked.sort(byName);
  return plan;
}

function printPlan(plan: Plan, yes: boolean): void {
  for (const problem of plan.problems) process.stderr.write(`[portler] warning: ${printable(problem)}\n`);
  if (plan.targets.length === 0) {
    const other = plan.left.length > 0 || plan.notChecked.length > 0;
    process.stdout.write(other ? '[portler] nothing to stop\n' : '[portler] no running projects found\n');
  } else {
    const count = `${plan.targets.length} ${plan.targets.length === 1 ? 'project' : 'projects'}`;
    process.stdout.write(`${yes ? 'Stopping' : 'Would stop'} ${count}:\n`);
    printTable(
      ['PROJECT', 'FOLDER', 'SERVICES'],
      plan.targets.map((target) => [label(target.dir), printable(home(target.dir)), target.entries.map(entryText).join(', ')]),
      '  ',
    );
  }
  if (plan.left.length > 0) {
    process.stdout.write('\nLeft running:\n');
    for (const left of plan.left) {
      process.stdout.write(`  ${label(left.dir)}  ${printable(home(left.dir))}: ${left.services.map(printable).join(', ')}: ${printable(left.reason)}\n`);
    }
  }
  if (plan.notChecked.length > 0) {
    process.stdout.write('\nNot checked:\n');
    for (const skipped of plan.notChecked) process.stdout.write(`  ${label(skipped.dir)}  ${printable(home(skipped.dir))}: ${printable(skipped.reason)}\n`);
  }
}

type Outcome = 'stopped' | 'incomplete';

function report(name: string, result: StopResult): Outcome {
  if (result.stopped.length > 0) process.stdout.write(`[portler] ${name}: stopped ${result.stopped.map(printable).join(', ')}\n`);
  // Nothing ran any more: what an earlier stop left in Docker was removed.
  else if (result.completed.length > 0 && result.failures.length === 0 && result.unverified.length === 0) {
    process.stdout.write(`[portler] ${name}: cleaned up ${result.completed.map(printable).join(', ')}\n`);
  }
  if (result.unverified.length > 0) {
    process.stderr.write(`[portler] ${name}: did not stop ${result.unverified.map(printable).join(', ')} (identity not verified); their entries were kept\n`);
  }
  for (const failure of result.failures) process.stderr.write(`[portler] ${name}: ${printable(failure)}\n`);
  return result.unverified.length > 0 || result.failures.length > 0 ? 'incomplete' : 'stopped';
}

// The entries as read under the lock, kept in memory: a service that deletes its checkout when it stops takes pids.json
// with it, and what it depends on must still be stopped. Writes reach pids.json only while its `.portler/` is still a
// real folder, the one the stop began with, and pids.json is still in it: removed, swapped for a link or for another
// run's `.portler/` during the stop, it is never written, made again, or emptied of that run's entries.
function snapshotPidStore(dir: string, pids: PidsFile, unchanged: () => Promise<boolean>): PidStore {
  const own = projectPidStore(dir);
  const current = structuredClone(pids);
  // This store removed the last entry, and with it pids.json: putting one back (a Docker network that could not be
  // removed) writes it again.
  let emptied = false;
  const whileThere = async (write: () => Promise<void>): Promise<void> => {
    if (!(await unchanged())) return;
    // Only a plain pids.json, or none where this store removed it: never one put there through a link.
    const file = await fs.lstat(pidsPath(dir)).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? 'absent' as const : null));
    if (file === 'absent' ? emptied : file?.isFile()) await write();
  };
  return {
    read: async () => structuredClone(current),
    update: async (mutate) => {
      mutate(current);
      await whileThere(() => own.update(mutate));
      // Written again: from now on it is there to update.
      if (Object.keys(current.services).length > 0) emptied = false;
    },
    remove: async (names) => {
      for (const serviceName of names) delete current.services[serviceName];
      await whileThere(async () => {
        await own.remove(names);
        if (Object.keys(current.services).length === 0) emptied = true;
      });
    },
  };
}

type FolderId = { dev: number; ino: number } | null;

async function folderId(target: string): Promise<FolderId> {
  const stat = await fs.lstat(target).catch(() => null);
  return stat?.isDirectory() ? { dev: stat.dev, ino: stat.ino } : null;
}

/** This process still holds the lifecycle lock in `.portler/`: a folder made again in its place (which may even get
 * the same inode) holds none, or another command's. */
async function holdsLifecycleLock(dir: string): Promise<boolean> {
  const lock = path.join(portlerDir(dir), 'lifecycle.lock');
  const owner = path.join(lock, 'owner');
  if (!(await fs.lstat(lock).catch(() => null))?.isDirectory() || !(await fs.lstat(owner).catch(() => null))?.isFile()) return false;
  try {
    const recorded = JSON.parse(await fs.readFile(owner, 'utf8')) as { pid?: unknown; host?: unknown };
    return recorded.pid === process.pid && recorded.host === os.hostname();
  } catch {
    return false;
  }
}

async function stopProject(target: Target, name: string): Promise<Outcome> {
  const { dir } = target;
  // Set once the stop begins: what fails after that may already have stopped something.
  let started = false;
  try {
    // As `down` checks before it takes the lock: a link put there since the list is never followed.
    await assertUsablePortlerDir(dir, { stopOnly: true });
    if (!(await pathExists(portlerDir(dir)))) {
      process.stderr.write(`[portler] ${name}: its .portler/ is gone since it was listed, so nothing was stopped\n`);
      return 'incomplete';
    }
    // Never made again: a folder removed since it was listed stays removed.
    return await withLifecycleLock(
      dir,
      async () => {
        // Checked again under the lock: a link put there meanwhile is never followed.
        await assertUsablePortlerDir(dir, { stopOnly: true });
        const problems: string[] = [];
        const state = await readProjectState(dir, problems);
        if (state.pids === undefined) throw new Error(problems.join('; ') || 'its pids.json could not be read');
        // The `.portler/` this stop works in: another one in its place later is another run's.
        const own = await folderId(portlerDir(dir));
        const unchanged = async (): Promise<boolean> => {
          const now = await folderId(portlerDir(dir));
          return own !== null && now !== null && now.dev === own.dev && now.ino === own.ino && (await holdsLifecycleLock(dir));
        };
        // Another command (an `up`, a `restart`) ran meanwhile: what runs now is not what was listed.
        if (state.pids === null || listedServices(state.pids.services) !== target.services) {
          process.stderr.write(`[portler] ${name}: changed since it was listed, so nothing was stopped; run "portler down --all" again\n`);
          return 'incomplete';
        }
        started = true;
        const result = await stopServices(dir, undefined, { force: false }, {
          rerun: `portler down" in "${printable(home(dir))}`,
          // Once one Docker command of this project did not answer, the engine is stuck: the rest fail at once.
          run: runnerWithDeadline(STOP_DEADLINE_MS, { stopAfterMiss: true }),
          store: snapshotPidStore(dir, state.pids, unchanged),
        });
        const outcome = report(name, result);
        if ((await folderId(portlerDir(dir))) !== null && !(await unchanged())) {
          process.stderr.write(`[portler] ${name}: its .portler/ was replaced while it stopped, so its ports were kept; "portler down" there shows what runs\n`);
          return 'incomplete';
        }
        await forgetStopped(dir);
        // As `down` does: only what still runs keeps its port, also what `env` or `ports` reserved.
        await releasePorts(dir, undefined, new Set(result.remaining)).catch((error: Error) => {
          process.stderr.write(`[portler] ${name}: could not release its ports: ${printable(error.message)}\n`);
          throw Object.assign(error, { reported: true });
        });
        return outcome;
      },
      { existing: true, waitMs: LOCK_WAIT_MS },
    );
  } catch (error) {
    if ((error as { reported?: boolean }).reported) return 'incomplete';
    const reason = !started && error instanceof LockTimeoutError
      ? `nothing was stopped: ${error.message}`
      : started
        ? `${(error as Error).message} (while stopping it: "portler down" there shows what is left)`
        : (error as Error).message;
    process.stderr.write(`[portler] ${name}: ${printable(reason)}\n`);
    return 'incomplete';
  }
}

export async function commandDownAll(args: ParsedArgs): Promise<number> {
  if (args.positionals.length > 0) throw new UsageError('down --all stops every project, so it takes no service names and no mode (docker, k8s)');
  if (args.file !== undefined) throw new UsageError('--file does not apply to "portler down --all": it stops every project');
  if (args.force) throw new UsageError('--force does not apply to "portler down --all": run "portler down --force" in that project');
  if (args.volumes) throw new UsageError('--volumes does not apply to "portler down --all": it deletes nothing from a cluster');

  const plan = await makePlan();
  printPlan(plan, args.yes);
  if (!args.yes) {
    if (plan.targets.length > 0) process.stdout.write('\nNothing was stopped. Run "portler down --all --yes" to stop them.\n');
    return 0;
  }

  const unfinished = plan.left.length > 0 || plan.notChecked.length > 0 || plan.problems.length > 0;
  if (plan.targets.length === 0) return unfinished ? 1 : 0;
  process.stdout.write('\n');
  // As `down` does: a paused container (an interrupted volume copy) would not stop cleanly.
  await unpauseLeftovers(runnerWithDeadline(STOP_DEADLINE_MS, { stopAfterMiss: true }));
  const incomplete: string[] = [];
  const names = lineNames(plan.targets);
  for (const target of plan.targets) {
    if ((await stopProject(target, names.get(target.dir)!)) === 'incomplete') incomplete.push(target.dir);
  }
  const stopped = plan.targets.length - incomplete.length;
  process.stdout.write(`[portler] stopped ${stopped} of ${plan.targets.length} ${plan.targets.length === 1 ? 'project' : 'projects'}\n`);
  if (incomplete.length > 0) {
    process.stderr.write(`[portler] not fully stopped: ${incomplete.map((dir) => printable(home(dir))).join(', ')}. Run "portler down" there to see why.\n`);
  }
  return incomplete.length > 0 || unfinished ? 1 : 0;
}
