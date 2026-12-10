import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { loadConfig } from '../../config/index.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { type ClusterInfo, deployedK8sServices, launchCluster, launchedServices, podLogsArgs, readLaunchContext } from '../../k8s/index.ts';
import { createLinePrinter, inspectResource, ownershipVerdict, prefixStream, readPids, serviceLiveness, serviceLogPath } from '../../process/index.ts';
import { closablePipe } from '../../process/relay.ts';
import { pathExists } from '../../util/fs.ts';
import { sleep } from '../../util/sleep.ts';
import type { PortlerConfig } from '../../types/index.ts';
import type { ParsedArgs } from '../args.ts';
import { readerGone } from '../output.ts';
import { selectServiceNames, selectServiceTargets } from '../services.ts';

const FOLLOW_POLL_MS = 250;

type LogSource =
  | { serviceName: string; kind: 'docker'; containerName: string }
  | { serviceName: string; kind: 'file'; filePath: string }
  | { serviceName: string; kind: 'k8s'; args: string[] };

async function ownedContainerId(containerName: string, projectDir: string): Promise<string | undefined> {
  const inspected = await inspectResource('container', containerName);
  if (inspected.status !== 'found') return undefined;
  return ownershipVerdict(inspected.labels, projectDir) === 'owned' ? inspected.id : undefined;
}

// Resolves to 1 when the command fails, so `portler logs` fails with it.
function streamCommandLogs(serviceName: string, command: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (child.stdout) prefixStream(serviceName, child.stdout, process.stdout);
    if (child.stderr) prefixStream(serviceName, child.stderr, process.stderr);
    // Set at once: under --follow a closed output pipe exits before every stream has ended.
    const fail = (): void => {
      process.exitCode = 1;
      resolve(1);
    };
    child.on('error', (error) => {
      process.stderr.write(`[portler] could not run ${command} for "${serviceName}": ${error.message}\n`);
      fail();
    });
    child.on('exit', (code) => (code === 0 ? resolve(0) : fail()));
  });
}

async function printLogFile(serviceName: string, filePath: string): Promise<void> {
  const content = await fs.readFile(filePath, 'utf8').catch(() => '');
  const printer = createLinePrinter(serviceName, process.stdout);

  printer.write(content);
  printer.flush();
}

// Polls forever. A restart replaces the file, so start over on a new generation or a shrink.
async function followLogFile(serviceName: string, filePath: string): Promise<void> {
  const printer = createLinePrinter(serviceName, process.stdout);
  let position = 0;
  let generation: string | undefined;

  for (;;) {
    // Open before stat so identity, size and bytes refer to the same generation,
    // even when a restart replaces the path during this poll.
    const handle = await fs.open(filePath, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (handle) {
      try {
        const stats = await handle.stat();
        const currentGeneration = `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
        if (currentGeneration !== generation || stats.size < position) {
          // Do not merge an old run's trailing partial line into the new run.
          printer.flush();
          position = 0;
        }
        generation = currentGeneration;
        if (stats.size > position) {
          const length = stats.size - position;
          const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, position);
          printer.write(buffer.subarray(0, bytesRead));
          position += bytesRead;
        }
      } finally {
        await handle.close();
      }
    }

    await sleep(FOLLOW_POLL_MS);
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

    const containerId = containerName ? await ownedContainerId(containerName, projectDir) : undefined;
    const localGone = !(serviceName === PROXY_SERVICE_NAME && config.proxy) && (!entry || (hasLaunchRecord && (await serviceLiveness(projectDir, entry)).status === 'dead'));
    const inCluster = entry?.runMode === 'k8s' || (localGone && hasLaunchRecord && (await deployedNames())?.includes(serviceName));
    if (inCluster) {
      const target = await cluster();
      if (target) sources.push({ serviceName, kind: 'k8s', args: podLogsArgs(target.cluster, config, target.namespace, serviceName, follow) });
    } else if (localGone && hasLaunchRecord && (await deployedNames()) === undefined && launched?.includes(serviceName)) {
      unreachable.push(serviceName);
    } else if (containerId) {
      sources.push({ serviceName, kind: 'docker', containerName: containerId });
    } else if (await pathExists(filePath)) {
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

  if (args.follow) {
    // File followers never resolve; Ctrl+C ends the stream.
    const codes = await Promise.all(
      sources.map((source): Promise<number | void> => {
        if (source.kind === 'docker') return streamCommandLogs(source.serviceName, 'docker', ['logs', '--follow', source.containerName]);
        if (source.kind === 'k8s') return streamCommandLogs(source.serviceName, 'kubectl', source.args);
        return followLogFile(source.serviceName, source.filePath);
      }),
    );
    return codes.some((code) => code === 1) ? 1 : lookupFailed;
  }

  let failed = 0;
  for (const source of sources) {
    if (source.kind === 'docker') failed |= await streamCommandLogs(source.serviceName, 'docker', ['logs', source.containerName]);
    else if (source.kind === 'k8s') failed |= await streamCommandLogs(source.serviceName, 'kubectl', source.args);
    else await printLogFile(source.serviceName, source.filePath);
  }

  return failed || lookupFailed;
}
