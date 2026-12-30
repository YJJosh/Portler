import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Stats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { loadConfig } from '../../config/index.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { type ClusterInfo, deployedK8sServices, launchCluster, launchedServices, podLogsArgs, readLaunchContext } from '../../k8s/index.ts';
import { createLinePrinter, inspectResource, type LinePrinter, olderLogPath, ownershipVerdict, prefixStream, readPids, serviceLiveness, serviceLogPath, SERVICE_LABEL } from '../../process/index.ts';
import { closablePipe } from '../../process/relay.ts';
import { runCommand } from '../../util/exec.ts';
import { sleep } from '../../util/sleep.ts';
import type { PortlerConfig } from '../../types/index.ts';
import type { ParsedArgs } from '../args.ts';
import { readerGone } from '../output.ts';
import { selectServiceNames, selectServiceTargets } from '../services.ts';
import { containerEngine, containerEngineCommand } from '../../process/engine.ts';
import { describeStateError } from '../../util/state-errors.ts';

const FOLLOW_POLL_MS = 250;
// Each look for a service's next run reads pids.json and runs `docker inspect`.
const CONTAINER_POLL_MS = 1000;
// A `docker logs` that ran at least this long before it failed may be tried again.
const STREAM_RETRY_MS = 5000;

type LogSource =
  /** `runFile`: the service's log file as it was before its container was found (a detached run writes it too). */
  | { serviceName: string; kind: 'docker'; containerName: string; runFile: string | undefined }
  | { serviceName: string; kind: 'file'; filePath: string }
  | { serviceName: string; kind: 'k8s'; args: string[] };

type OwnedContainer = { status: 'owned'; id: string; running: boolean } | { status: 'none' } | { status: 'error'; message: string };

async function ownedContainer(containerName: string, projectDir: string, serviceName: string): Promise<OwnedContainer> {
  const inspected = await inspectResource('container', containerName);
  if (inspected.status === 'error') return inspected;
  if (inspected.status !== 'found') return { status: 'none' };
  return ownershipVerdict(inspected.labels, projectDir) === 'owned' && inspected.labels[SERVICE_LABEL] === serviceName
    ? { status: 'owned', id: inspected.id, running: inspected.running === true }
    : { status: 'none' };
}

// Started again (`docker restart`), as two known start times show: its new run, by the daemon's clock. Else it kept
// running: since the stream ended, by this machine's clock.
function sinceFor(before: string | undefined, now: string | undefined, endedAt: string): string {
  return before !== undefined && now !== undefined && now !== before ? now : endedAt;
}

// When the container's current run started, by the Docker daemon's clock (`.State.StartedAt`).
async function containerStartedAt(containerId: string): Promise<string | undefined> {
  // Podman prints a Go time unless formatted; `logs --since` takes RFC 3339.
  const format = containerEngine() === 'podman' ? '{{.State.StartedAt.Format "2006-01-02T15:04:05.999999999Z07:00"}}' : '{{.State.StartedAt}}';
  const result = await runCommand(containerEngineCommand(), ['inspect', '--type', 'container', '--format', format, containerId]);
  const text = result.stdout.trim();
  return result.code === 0 && text !== '' ? text : undefined;
}

async function ownedContainerId(containerName: string, projectDir: string, serviceName: string): Promise<string | undefined> {
  const owned = await ownedContainer(containerName, projectDir, serviceName);
  return owned.status === 'owned' ? owned.id : undefined;
}

// Resolves to 1 when the command fails. `seen.output` turns true once it printed to stdout.
function runCommandLogs(serviceName: string, command: string, args: string[], seen?: { output: boolean }): Promise<0 | 1> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (seen) child.stdout?.once('data', () => (seen.output = true));

    if (child.stdout) prefixStream(serviceName, child.stdout, process.stdout);
    if (child.stderr) prefixStream(serviceName, child.stderr, process.stderr);
    child.on('error', (error) => {
      process.stderr.write(`[portler] could not run ${command} for "${serviceName}": ${error.message}\n`);
      resolve(1);
    });
    // 'close' waits for the output a slow reader held back, so the next service's lines come after it.
    child.on('close', (code) => resolve(code === 0 ? 0 : 1));
  });
}

// Resolves to 1 when the command fails, so `portler logs` fails with it.
async function streamCommandLogs(serviceName: string, command: string, args: string[]): Promise<number> {
  const code = await runCommandLogs(serviceName, command, args);
  // Set at once: under --follow a closed output pipe exits before every stream has ended.
  if (code === 1) process.exitCode = 1;
  return code;
}

// Read and printed in pieces: a log can outgrow memory and the longest string Node can hold.
const READ_CHUNK = 64 * 1024;
const LF = 0x0a;
const CR = 0x0d;

/**
 * Where the last `lines` lines start, counted as `createLinePrinter` prints them: a run of `\r` alone also ends a
 * line, and neither an empty redraw nor the empty end after a final line end counts. `missing`: how many of the lines
 * the file does not have.
 */
async function tailStart(handle: FileHandle, buffer: Buffer, size: number, lines: number): Promise<{ start: number; missing: number }> {
  if (lines === 0) return { start: size, missing: 0 };
  let found = 0;
  // The line to the right of the scan: its length so far and the kind of line end after it.
  let length = 0;
  let endedBy: 'none' | 'cr' | 'lf' = 'none';
  let next = -1;
  for (let end = size; end > 0; ) {
    const start = Math.max(0, end - READ_CHUNK);
    const { bytesRead } = await handle.read(buffer, 0, end - start, start);
    for (let index = bytesRead - 1; index >= 0; index -= 1) {
      const byte = buffer[index]!;
      // A `\r` before another `\r` or a `\n` belongs to the line end found already.
      const sameLineEnd = byte === CR && (next === LF || next === CR);
      next = byte;
      if (sameLineEnd) continue;
      if (byte !== LF && byte !== CR) {
        length += 1;
        continue;
      }
      if (length > 0 || endedBy === 'lf') {
        found += 1;
        if (found === lines) return { start: start + index + 1, missing: 0 };
      }
      length = 0;
      endedBy = byte === LF ? 'lf' : 'cr';
    }
    end = start;
  }
  if (length > 0 || endedBy === 'lf') found += 1;
  return { start: 0, missing: lines - found };
}

let stdoutDrain: Promise<unknown> | undefined;

// One wait shared by every follower, so many of them add one listener.
function stdoutDrained(): Promise<unknown> {
  stdoutDrain ??= once(process.stdout, 'drain').finally(() => {
    stdoutDrain = undefined;
  });
  return stdoutDrain;
}

// Prints bytes from `position` up to `end` and returns where it stopped, waiting for a slow reader between pieces.
async function printRange(handle: FileHandle, buffer: Buffer, printer: LinePrinter, position: number, end: number): Promise<number> {
  while (position < end) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - position), position);
    if (bytesRead === 0) break;
    position += bytesRead;
    if (!printer.write(buffer.subarray(0, bytesRead))) await stdoutDrained();
  }
  return position;
}

// A read finds this too, but --tail 0 reads nothing.
async function logStats(handle: FileHandle, filePath: string): Promise<Stats> {
  const stats = await handle.stat();
  if (stats.isDirectory()) throw Object.assign(new Error(`EISDIR: ${filePath} is a directory`), { code: 'EISDIR' });
  return stats;
}

// Fails at once, so a reader that closes the pipe later still sees exit code 1.
function readFailed(serviceName: string, error: unknown): 1 {
  process.exitCode = 1;
  process.stderr.write(`[portler] could not read the log of "${serviceName}": ${describeStateError(error) ?? (error as Error).message}\n`);
  return 1;
}

// Prints what was moved out of a full log: from where `startAt` says for a copy of that size.
async function printOlderLog(filePath: string, buffer: Buffer, printer: LinePrinter, startAt: (older: FileHandle, size: number) => number | Promise<number>): Promise<void> {
  const older = await fs.open(olderLogPath(filePath), 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!older) return;
  try {
    const { size } = await older.stat();
    await printRange(older, buffer, printer, await startAt(older, size), size);
  } finally {
    await older.close();
  }
}

// The copy may end inside a line that goes on in the log, where it is counted already.
async function olderTailStart(older: FileHandle, buffer: Buffer, size: number, lines: number, logSize: number): Promise<number> {
  const last = size > 0 && logSize > 0 ? (await older.read(buffer, 0, 1, size - 1), buffer[0]) : LF;
  return (await tailStart(older, buffer, size, last === LF || last === CR ? lines : lines + 1)).start;
}

// Prints the older log's lines that `tail` asks for, or its piece of the first line, and returns where to start in the log itself.
async function startOfLog(handle: FileHandle, filePath: string, buffer: Buffer, printer: LinePrinter, size: number, tail: number | undefined): Promise<number> {
  const { start, missing } = tail === undefined ? { start: 0, missing: undefined } : await tailStart(handle, buffer, size, tail);
  if (start === 0) await printOlderLog(filePath, buffer, printer, (older, olderSize) => (missing === undefined ? 0 : olderTailStart(older, buffer, olderSize, missing, size)));
  return start;
}

// Resolves to 1 when the file cannot be read. A file gone since the lookup has nothing to show.
async function printLogFile(serviceName: string, filePath: string, tail: number | undefined): Promise<number> {
  const printer = createLinePrinter(serviceName, process.stdout);
  const buffer = Buffer.alloc(READ_CHUNK);
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const { size } = await logStats(handle, filePath);
      await printRange(handle, buffer, printer, await startOfLog(handle, filePath, buffer, printer, size, tail), size);
    } finally {
      await handle.close();
    }
  } catch (error) {
    printer.flush();
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : readFailed(serviceName, error);
  }
  printer.flush();
  return 0;
}

async function olderStats(filePath: string): Promise<Stats | undefined> {
  return fs.stat(olderLogPath(filePath)).catch(() => undefined);
}

function fileGeneration(stats: Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
}

// Polls until the file cannot be read (then resolves to 1); a missing file is waited for. A restart replaces the
// file, so start over on a new generation. Each move of a full log makes a new older file: its rest is read there. Nothing of the `skip` generation is printed.
async function followLogFile(serviceName: string, filePath: string, tail: number | undefined, skip?: string): Promise<number> {
  const printer = createLinePrinter(serviceName, process.stdout);
  const buffer = Buffer.alloc(READ_CHUNK);
  // --tail applies to the file as it is when `logs` starts, not to a later run.
  let firstTail = tail;
  let position = 0;
  let generation: string | undefined;
  let olderGeneration: string | undefined;

  for (;;) {
    try {
      // Open before stat so identity, size and bytes refer to the same generation,
      // even when a restart replaces the path during this poll.
      const handle = await fs.open(filePath, 'r').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (handle) {
        try {
          const older = await olderStats(filePath);
          const stats = await logStats(handle, filePath);
          const currentGeneration = fileGeneration(stats);
          const moved = older !== undefined && fileGeneration(older) !== olderGeneration;
          if (currentGeneration === skip) {
            position = stats.size;
          } else if (currentGeneration !== generation) {
            // Do not merge an old run's trailing partial line into the new run.
            printer.flush();
            position = await startOfLog(handle, filePath, buffer, printer, stats.size, firstTail);
            olderGeneration = older && fileGeneration(older);
          } else if (moved && stats.size < older.size) {
            // Not before the log was emptied, or its lines would show twice.
            const readTo = position;
            await printOlderLog(filePath, buffer, printer, () => readTo);
            position = 0;
            olderGeneration = fileGeneration(older);
          } else if (stats.size < position && (await olderStats(filePath))?.ino === older?.ino) {
            // Emptied by hand. A move that just happened is read at the next look instead.
            position = 0;
          }
          generation = currentGeneration;
          position = await printRange(handle, buffer, printer, position, stats.size);
        } finally {
          await handle.close();
        }
      }
    } catch (error) {
      printer.flush();
      return readFailed(serviceName, error);
    }
    firstTail = undefined;

    await sleep(FOLLOW_POLL_MS);
  }
}

async function currentFileGeneration(filePath: string): Promise<string | undefined> {
  return fs.stat(filePath).then(fileGeneration, () => undefined);
}

// `docker logs --follow` ends with its container, and each start of a Docker service runs a new one (`docker run --rm`):
// follow the service, not one container. A detached run writes its own log file, which also keeps the lines of a
// container that exits between two looks: follow that file from then on. A run without one (`up docker` in the
// foreground, `docker restart`) is followed once its container runs; `docker logs` ends at once for one that does not.
async function followDockerService(
  projectDir: string,
  serviceName: string,
  containerId: string,
  runFile: string | undefined,
  tail: number | undefined,
): Promise<number> {
  const filePath = serviceLogPath(projectDir, serviceName);
  let sinceArgs = tail === undefined ? [] : ['--tail', String(tail)];
  let started = await containerStartedAt(containerId);
  let warned = false;
  let retried = false;
  for (;;) {
    const streamStart = Date.now();
    const seen = { output: false };
    const code = await runCommandLogs(serviceName, containerEngineCommand(), ['logs', '--follow', ...sinceArgs, containerId], seen);
    // This machine's clock: only for a stream of a container that kept running (a daemon that dropped it and came back).
    const endedAt = new Date().toISOString();
    if (code === 0 || Date.now() - streamStart >= STREAM_RETRY_MS) retried = false;
    if (code === 1) {
      const now = await ownedContainer(containerId, projectDir, serviceName);
      if (now.status === 'owned' && now.id === containerId && now.running) {
        // Once more from where it stopped; a second quick failure (a log driver `docker logs` cannot read) is final.
        if (retried) {
          process.exitCode = 1;
          return 1;
        }
        retried = true;
        await sleep(CONTAINER_POLL_MS);
        const nowStarted = await containerStartedAt(containerId);
        // Nothing printed yet: ask again as before (--tail, all of it), or the history asked for is lost.
        if (seen.output || (nowStarted !== undefined && nowStarted !== started)) sinceArgs = ['--since', sinceFor(started, nowStarted, endedAt)];
        started = nowStarted ?? started;
        continue;
      }
    }
    for (;;) {
      await sleep(CONTAINER_POLL_MS);
      const file = await currentFileGeneration(filePath);
      if (file !== undefined && file !== runFile) return followLogFile(serviceName, filePath, undefined, runFile);
      const entry = (await readPids(projectDir).catch(() => null))?.services[serviceName];
      if (!entry?.dockerContainer) continue;
      const next = await ownedContainer(entry.dockerContainer, projectDir, serviceName);
      if (next.status === 'error' && !warned) {
        warned = true;
        process.stderr.write(`[portler] warning: could not ask Docker about the container of "${serviceName}": ${next.message}; still waiting for it\n`);
      }
      if (next.status !== 'owned' || !next.running) continue;
      warned = false;
      // A detached run that wrote its file during the lookup: its container may be gone already.
      const fileNow = await currentFileGeneration(filePath);
      if (fileNow !== undefined && fileNow !== runFile) return followLogFile(serviceName, filePath, undefined, runFile);
      const nextStarted = await containerStartedAt(next.id);
      if (next.id !== containerId) {
        sinceArgs = [];
        retried = false;
        started = nextStarted;
      } else {
        sinceArgs = ['--since', sinceFor(started, nextStarted, endedAt)];
        started = nextStarted ?? started;
      }
      containerId = next.id;
      break;
    }
  }
}

// Where `up k8s` runs this project: its pods' logs, never a `.portler/logs/` file an earlier local run left.
// Undefined (with a warning) when the cluster cannot be asked.
async function k8sLogTarget(config: PortlerConfig): Promise<{ cluster: ClusterInfo; namespace: string } | undefined> {
  try {
    const launch = await launchCluster(config.projectDir);
    if (launch.source === 'gone') {
      process.stderr.write(`[portler] warning: kubectl context "${launch.context}", where "portler up k8s" started this project, no longer exists\n`);
      return undefined;
    }
    return { cluster: launch.cluster, namespace: launch.source === 'recorded' ? launch.namespace : config.k8sNamespace };
  } catch (error) {
    process.stderr.write(`[portler] warning: could not reach the cluster "portler up k8s" started this project in: ${(error as Error).message}\n`);
    return undefined;
  }
}

// Only a missing file means no log: one that cannot be read is shown as a failure.
async function logFileMayExist(filePath: string): Promise<boolean> {
  return fs.lstat(filePath).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code !== 'ENOENT',
  );
}

interface ResolvedLogs {
  sources: LogSource[];
  /** Services `up k8s` deployed to a cluster that could not be asked; their logs are not shown. */
  unreachable: string[];
}

// A k8s entry reads its pods; a live Docker container wins over the `.portler/logs/` file that `up --detach` writes.
// A port-less Kubernetes service has no entry, so while `up k8s` has a launch record the cluster says whether it runs.

async function resolveLogSources(config: PortlerConfig, serviceNames: string[], explicit: boolean, follow: boolean): Promise<ResolvedLogs> {
  const { projectDir } = config;
  const pids = await readPids(projectDir);
  const sources: LogSource[] = [];
  let k8s: { cluster: ClusterInfo; namespace: string } | undefined | null = null;
  let deployed: string[] | undefined | null = null;
  const cluster = async (): Promise<typeof k8s> => {
    if (k8s === null) k8s = await k8sLogTarget(config);
    return k8s;
  };
  const deployedNames = async (): Promise<string[] | undefined> => {
    if (deployed === null) {
      const target = await cluster();
      deployed = target && (await deployedK8sServices(target.cluster, { ...config, k8sNamespace: target.namespace }));
      if (target && deployed === undefined && launched === undefined) {
        process.stderr.write('[portler] warning: could not list the Deployments "portler up k8s" started; a service without a port-forward shows its local logs only\n');
      }
    }
    return deployed ?? undefined;
  };
  const context = await readLaunchContext(projectDir).catch(() => null);
  const hasLaunchRecord = context !== null;
  // An older Portler's record names no services: then a failed lookup falls back to local logs.
  const launched = hasLaunchRecord ? await launchedServices(projectDir).catch(() => undefined) : undefined;
  const unreachable: string[] = [];

  for (const serviceName of serviceNames) {
    const entry = pids?.services[serviceName];
    const containerName = entry?.dockerContainer;
    const filePath = serviceLogPath(projectDir, serviceName);

    // Read before the lookup: a run that replaces the container meanwhile then shows twice, never not at all.
    const fileBefore = containerName ? await currentFileGeneration(filePath) : undefined;
    const containerId = containerName ? await ownedContainerId(containerName, projectDir, serviceName) : undefined;
    const runFile = containerId ? fileBefore : undefined;
    const localGone = !(serviceName === PROXY_SERVICE_NAME && config.proxy) && (!entry || (hasLaunchRecord && (await serviceLiveness(projectDir, serviceName, entry)).status === 'dead'));
    const inCluster = entry?.runMode === 'k8s' || (localGone && hasLaunchRecord && (await deployedNames())?.includes(serviceName));
    if (inCluster) {
      const target = await cluster();
      if (target) sources.push({ serviceName, kind: 'k8s', args: podLogsArgs(target.cluster, config, target.namespace, serviceName, follow) });
    } else if (localGone && hasLaunchRecord && (await deployedNames()) === undefined && launched?.includes(serviceName)) {
      unreachable.push(serviceName);
    } else if (containerId) {
      sources.push({ serviceName, kind: 'docker', containerName: containerId, runFile });
    } else if (await logFileMayExist(filePath)) {
      sources.push({ serviceName, kind: 'file', filePath });
    } else if (explicit) {
      process.stderr.write(`[portler] no logs for "${serviceName}". Logs are captured for services started with "portler up -d".\n`);
    }
  }

  if (unreachable.length > 0) {
    process.stderr.write(
      `[portler] warning: could not reach the cluster this project runs in (kubectl context "${context}"); no logs for ${unreachable.join(', ')}\n`,
    );
  }
  return { sources, unreachable };
}

// Read-only, and `--follow` never ends by itself: stop once nobody reads the logs. Container stderr goes to stderr,
// which counts only when it shares stdout's pipe (`2>&1`); a separate stderr reader may go while stdout is read.
function exitOnClosedOutput(): void {
  // Without an argument, process.exit keeps an exit code a failure already set.
  const exit = (error: NodeJS.ErrnoException): never => (readerGone(error) ? process.exit() : process.exit(1));
  process.stdout.on('error', exit);
  const out = closablePipe(1);
  if (out !== undefined && out === closablePipe(2)) process.stderr.on('error', exit);
}

export async function commandLogs(args: ParsedArgs): Promise<number> {
  const config = await loadConfig(process.cwd(), args.file);
  const serviceNames =
    args.positionals.length > 0
      ? selectServiceTargets(config, args.positionals)
      : [...selectServiceNames(config, []), ...(config.proxy ? [PROXY_SERVICE_NAME] : [])];
  const { sources, unreachable } = await resolveLogSources(config, serviceNames, args.positionals.length > 0, args.follow === true);
  // A lookup that failed, as in `ps`: some logs could not be shown.
  const lookupFailed = unreachable.length > 0 ? 3 : 0;

  if (sources.length === 0) {
    if (lookupFailed) return lookupFailed;
    process.stdout.write('[portler] no logs found. Start services with "portler up -d" first.\n');
    return args.positionals.length > 0 ? 1 : 0;
  }
  // Only now: an error before this point keeps its exit code 1. A closed reader ends `logs` with the code set here.
  if (lookupFailed) process.exitCode = lookupFailed;
  exitOnClosedOutput();

  const { tail } = args;
  const dockerArgs = (source: { containerName: string }): string[] => ['logs', ...(tail === undefined ? [] : ['--tail', String(tail)]), source.containerName];
  // kubectl takes the last --tail it is given.
  const kubectlArgs = (source: { args: string[] }): string[] => (tail === undefined ? source.args : [...source.args, `--tail=${tail}`]);

  if (args.follow) {
    // File and Docker followers end only when a file cannot be read or docker logs fails on a running container; Ctrl+C ends the stream.
    const codes = await Promise.all(
      sources.map((source): Promise<number> => {
        if (source.kind === 'docker') return followDockerService(config.projectDir, source.serviceName, source.containerName, source.runFile, tail);
        if (source.kind === 'k8s') return streamCommandLogs(source.serviceName, 'kubectl', kubectlArgs(source));
        return followLogFile(source.serviceName, source.filePath, tail);
      }),
    );
    return codes.some((code) => code === 1) ? 1 : lookupFailed;
  }

  let failed = 0;
  for (const source of sources) {
    if (source.kind === 'docker') failed |= await streamCommandLogs(source.serviceName, containerEngineCommand(), dockerArgs(source));
    else if (source.kind === 'k8s') failed |= await streamCommandLogs(source.serviceName, 'kubectl', kubectlArgs(source));
    else failed |= await printLogFile(source.serviceName, source.filePath, tail);
  }

  return failed || lookupFailed;
}
