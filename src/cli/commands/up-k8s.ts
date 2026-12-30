import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { applyImageOverrides, configForRunMode, loadConfig, proxyServiceConfig } from '../../config/index.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { buildGeneratedEnv, hostResolveOptions } from '../../env/index.ts';
import {
  applyManifestFiles,
  buildServiceImages,
  type ClusterInfo,
  deleteK8sResources,
  deployedK8sServices,
  detectCluster,
  ensureNamespace,
  ensureNamespaceClaimable,
  followPodLogs,
  getNamespacePhase,
  loadImageIntoCluster,
  k8sServiceNames,
  portForwardPidInfo,
  forgetLaunchedServices,
  recordLaunchContext,
  renderManifests,
  spawnPortForward,
  waitForNamespaceDeleted,
  waitForRollout,
  waitForStablePods,
  writeManifestFiles,
} from '../../k8s/index.ts';
import { runCommand, type CommandRunner } from '../../util/exec.ts';
import { pullThroughMirror } from '../../net/images.ts';
import { allocateAssignments, releasePorts } from '../../ports/index.ts';
import { serviceTransport } from '../../ports/transport.ts';
import { forgetStopped, readPids, liveServiceNames, serviceLiveness, serviceLogPath, stopOwnChildren, stopServices, updatePids, waitForForegroundServices } from '../../process/index.ts';
import { proxyListening, proxyPidInfoFor, spawnProxy } from '../../proxy/index.ts';
import { isTcpReady, logLocationHint, waitForServiceReady } from '../../readiness/index.ts';
import { readState, statePath, writeRuntimeEnv, writeState } from '../../state/index.ts';
import { UP_K8S_PURPOSE, withLifecycleLock, withLifecycleLockForTeardown } from '../../state/lock.ts';
import type { Assignments, PidServiceInfo, PortlerConfig, ServiceAssignment } from '../../types/index.ts';
import type { ParsedArgs } from '../args.ts';
import { recordKnownProject } from '../known-projects.ts';
import { printPortTable } from '../table.ts';
import { assertImageTargets, dependencyLevels, endOfLifeWarnings, ensureNoOverlap, expandAndOrderServices, noCommandForImage, reportImageOverrides, selectServiceNames, servicesWithPorts, validateGeneratedBuilds, validateImageOverrideTargets, validateImages } from '../services.ts';
import { writeGeneratedDockerfiles } from '../../runtime/dockerfile.ts';
import { applyShare, chooseShare } from '../../share/settings.ts';
import { reportShare } from '../../share/report.ts';
import { readinessProvesListening, waitForSharedPort } from '../../share/ready.ts';
import { shareForwardSpec } from '../../share/command.ts';
import { IncompleteTeardownError, listenForStartupCancellation, readyMarks, reportIncompleteTeardown, shareDefault, shareRequest } from './up.ts';

// How long a namespace left Terminating by an earlier `down` may take to clear.
const NAMESPACE_TERMINATION_TIMEOUT_MS = 120_000;
// Final pre-ready sweep: every forwarded port must accept a TCP connection.
const FORWARD_VERIFY_TIMEOUT_MS = 10_000;

export function validateK8sMode(config: PortlerConfig, selectedNames: string[]): void {
  // The whole project's name mapping, not only the selection: `up k8s foo_bar` then
  // `up k8s foo-bar` would apply over the same Deployment/Service.
  k8sServiceNames(Object.keys(config.services));

  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    if (!service.docker) {
      throw new Error(
        service.runtime && !service.command
          ? noCommandForImage(serviceName)
          : `service "${serviceName}" has no container config for Kubernetes. Add image, build, dockerfile, or docker: {...}, or a runtime: so Portler builds the image`,
      );
    }
  }
  validateGeneratedBuilds(config, selectedNames);
}

/** `kubectl port-forward` carries TCP only, so `up k8s` refuses a UDP-only service (`k8s render`
 * still renders it) and forwards only the TCP half of a tcp+udp one. */
export function validateK8sForwards(config: PortlerConfig, selectedNames: string[]): void {
  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    if (service.port === undefined) continue;
    const transport = serviceTransport(service);
    if (transport === 'udp') {
      throw new Error(
        `service "${serviceName}" uses UDP, and "portler up k8s" reaches services through kubectl port-forward, which only carries TCP. ` +
          'Run it with "portler up docker", or expose it from the cluster yourself (render it with "portler k8s render").',
      );
    }
    if (transport === 'tcp+udp') {
      process.stderr.write(
        `[portler] warning: service "${serviceName}" uses TCP and UDP; kubectl port-forward only forwards its TCP port to this machine.\n`,
      );
    }
  }
}

/** For the local side of `up k8s`: kubectl port-forward binds only TCP here, so a tcp+udp service
 * needs only a free TCP port. Manifests keep the service's own transport. */
export function k8sForwardConfig(config: PortlerConfig): PortlerConfig {
  if (!Object.values(config.services).some((service) => serviceTransport(service) === 'tcp+udp')) return config;
  const services = Object.fromEntries(
    Object.entries(config.services).map(([name, service]) => [
      name,
      serviceTransport(service) === 'tcp+udp' ? { ...service, transport: 'tcp' as const } : service,
    ]),
  );
  return { ...config, services };
}

async function writePortForwardPid(
  config: PortlerConfig,
  serviceName: string,
  child: ChildProcess,
  assignment: ServiceAssignment,
  image: string | undefined,
): Promise<PidServiceInfo> {
  const info = { ...(await portForwardPidInfo(config, config.services[serviceName]!, child, assignment, image)), startingBy: process.pid };

  await updatePids(config.projectDir, (pids) => {
    pids.services[serviceName] = info;
  });
  return info;
}

// A `down k8s --volumes` can leave the namespace Terminating, and applying into it fails
// ("namespace is being terminated").
async function waitOutTerminatingNamespace(cluster: ClusterInfo, config: PortlerConfig, signal?: AbortSignal): Promise<void> {
  if ((await getNamespacePhase(cluster, config.k8sNamespace, undefined, signal)) !== 'Terminating') return;

  process.stdout.write(
    `[portler] namespace ${config.k8sNamespace} is still terminating from a previous down; waiting for it to finish...\n`,
  );
  if (!(await waitForNamespaceDeleted(cluster, config.k8sNamespace, NAMESPACE_TERMINATION_TIMEOUT_MS, undefined, signal))) {
    throw new Error(
      `namespace ${config.k8sNamespace} did not finish terminating within ${NAMESPACE_TERMINATION_TIMEOUT_MS / 1_000}s; ` +
        'check for stuck finalizers ("kubectl get namespace") and retry',
    );
  }
}

// A late pod restart can kill a forward after its readiness check passed.
async function verifyForwards(
  config: PortlerConfig,
  children: Map<string, ChildProcess>,
  assignments: Assignments,
  signal?: AbortSignal,
): Promise<void> {
  for (const [serviceName, child] of children) {
    const assignment = assignments[serviceName];
    if (!assignment) continue;

    const deadline = Date.now() + FORWARD_VERIFY_TIMEOUT_MS;
    let connected = false;

    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`port-forward for service "${serviceName}" exited; ${assignment.url} is not reachable`);
      }
      if (await isTcpReady(assignment.host, assignment.port, 1_000, 0, signal)) {
        connected = true;
        break;
      }
      await delay(500, undefined, { signal });
    }

    if (!connected) {
      throw new Error(
        `port-forward for service "${serviceName}" is not accepting connections on ${assignment.host}:${assignment.port}`,
      );
    }
  }

  if (children.size > 0) {
    process.stdout.write(`[portler] verified ${children.size} port-forward(s): all localhost ports accepting connections\n`);
  }
}

/**
 * The selected services that already have a Deployment, and those of ours without a port, which count as running the
 * way a live port-forward does. Throws when kubectl cannot list them.
 */
async function deployedBeforeThisRun(
  cluster: ClusterInfo,
  config: PortlerConfig,
  selectedNames: string[],
  run: CommandRunner,
): Promise<{ before: Set<string>; running: string[] }> {
  // Left Terminating by `down k8s --volumes`: what is in it goes with it before this run applies.
  if ((await getNamespacePhase(cluster, config.k8sNamespace, run)) === 'Terminating') return { before: new Set(), running: [] };
  // Same-named Deployments without our labels count too (apply takes them over), but only ours can be `down k8s`-ed.
  const [deployed, labelled] = [await deployedK8sServices(cluster, config, run, true), await deployedK8sServices(cluster, config, run)];
  if (deployed === undefined || labelled === undefined) {
    throw new Error(`could not list this project's Deployments in namespace ${config.k8sNamespace}, so Portler cannot tell what already runs there`);
  }
  const selected = new Set(selectedNames);
  const before = new Set(deployed.filter((serviceName) => selected.has(serviceName)));
  const running = labelled.filter((serviceName) => selected.has(serviceName) && config.services[serviceName]!.port === undefined);
  return { before, running };
}

interface K8sStack {
  children: Map<string, ChildProcess>;
  /** UNLOCKED, like the local one (see StartedStack in up.ts): the caller owns the locking. */
  teardown: () => Promise<void>;
}

// Runs under the lifecycle lock. An aborted `signal` ends startup like a failure: the rollback stops
// this run's port-forwards, deletes the Deployments it created and releases its ports before the error returns.
async function startK8sPhase(
  args: ParsedArgs,
  launchedConfig: PortlerConfig,
  cluster: ClusterInfo,
  selectedNames: string[],
  signal?: AbortSignal,
): Promise<K8sStack> {
  signal?.throwIfAborted();
  const pids = await readPids(launchedConfig.projectDir);
  // The overlap check can run docker inspect for an earlier launch, so it is cancellable too.
  const run: CommandRunner = (command, args, input) => runCommand(command, args, input, signal);
  const runningNames = new Set(await liveServiceNames(launchedConfig.projectDir, pids, undefined, run));
  const liveEntries = [...runningNames].flatMap((name) => pids?.services[name] ?? []);
  const request = shareRequest(args) ?? (liveEntries.length === 0 ? shareDefault(args) : undefined);
  const config = applyShare(launchedConfig, await chooseShare(liveEntries, request));
  ensureNoOverlap(runningNames, selectedNames);
  // Read the cached state before writing the record, so a corrupt cache leaves none behind.
  const state = await readState(config.projectDir);
  // Before anything touches the cluster: `env` and `down k8s` find it through this record.
  // Only a complete teardown takes it back, since a rollback can fail to delete what it
  // applied. Its kubectl reads are cancellable; the rollback's are not, since it must finish.
  const forgetOwnRecord = await recordLaunchContext(config, cluster, run, selectedNames);
  // A service without a port has no port-forward, so pids.json cannot say it runs: ask the cluster.
  // Deployments from an earlier run are never this run's to delete, even after a failed start.
  let deployedBefore: Set<string>;
  let running: string[];
  try {
    ({ before: deployedBefore, running } = await deployedBeforeThisRun(cluster, config, selectedNames, run));
  } catch (error) {
    await forgetOwnRecord();
    throw error;
  }
  // The record stays: it is how `down k8s` finds what runs there.
  if (running.length > 0) throw new Error(`already running in Kubernetes: ${running.join(', ')}. Use "portler down k8s ${running.join(' ')}" first.`);

  const reserveNames = servicesWithPorts(config, selectedNames);
  const startProxy = config.proxy !== undefined && !runningNames.has(PROXY_SERVICE_NAME);
  if (startProxy) reserveNames.push(PROXY_SERVICE_NAME);
  // Ctrl-C may end the wait for another project's hold on the port registry.
  const assignments = await allocateAssignments(k8sForwardConfig(config), state, reserveNames, runningNames, {
    recorded: pids?.services,
    signal,
  }).catch(
    async (error: unknown) => {
      // Nothing is reserved or applied yet.
      await forgetOwnRecord();
      throw error;
    },
  );
  const generatedEnv = buildGeneratedEnv(assignments, config);

  const children = new Map<string, ChildProcess>();
  // Teardown deletes exactly these by label, even when every service was selected: the
  // config may have grown since, and a newer run may own the added services.
  const appliedNames: string[] = [];
  // Rollback never deletes volumes: a PVC with a database's data must survive a startup crash-loop. A
  // failed delete must not abort it: ports still need releasing, and a throw would hide the startup error.
  const stopNames = startProxy ? [...selectedNames, PROXY_SERVICE_NAME] : selectedNames;
  // Kubectl children this process holds; stopping them stops only their own streams.
  const logStreams: Array<() => void> = [];
  // The pid entries this run wrote. A later run can replace one (`down k8s api`, then `up k8s api -d`).
  const startedEntries = new Map<string, PidServiceInfo>();
  const ready = readyMarks(config.projectDir);
  // On what this run applies, so its teardown deletes nothing a later run applied over it.
  const runId = randomBytes(6).toString('hex');
  const teardown = async (): Promise<void> => {
    for (const stop of logStreams.splice(0)) stop();
    // A forward without an entry (its write failed, or pids.json is unreadable) is known only as this process's child.
    const listed = (await readPids(config.projectDir).catch(() => null))?.services;
    const unlisted = [...children].filter(([serviceName, child]) => listed?.[serviceName]?.pid !== child.pid);
    if (unlisted.length > 0) await stopOwnChildren(new Map(unlisted));
    // As in local mode: stop this run's entries and dead ones, never a live entry another run wrote.
    const current = await readPids(config.projectDir);
    const replaced = new Set<string>();
    const ownStops: string[] = [];
    for (const serviceName of stopNames) {
      const info = current?.services[serviceName];
      if (!info) continue;
      const started = startedEntries.get(serviceName);
      if ((started && info.pid === started.pid && info.startToken === started.startToken) || (await serviceLiveness(config.projectDir, serviceName, info)).status === 'dead') {
        ownStops.push(serviceName);
      } else {
        replaced.add(serviceName);
        process.stderr.write(`[portler] leaving service "${serviceName}" alone: another run started it.\n`);
      }
    }
    const result = await stopServices(config.projectDir, ownStops);
    const incomplete = reportIncompleteTeardown(result);
    let resourceCleanupError: Error | undefined;

    const kept = appliedNames.filter((serviceName) => deployedBefore.has(serviceName));
    const ownNames = appliedNames.filter((serviceName) => !deployedBefore.has(serviceName));
    if (kept.length > 0) {
      process.stderr.write(
        `[portler] left ${kept.join(', ')} in the cluster: ${kept.length === 1 ? 'it was' : 'they were'} deployed before this run; "portler down k8s ${kept.join(' ')}" deletes ${kept.length === 1 ? 'it' : 'them'}\n`,
      );
    }
    let deletedNames: string[] = [];
    if (ownNames.length > 0) {
      try {
        deletedNames = (await deleteK8sResources(cluster, config, { serviceNames: ownNames, runId })).services;
      } catch (error) {
        resourceCleanupError = error as Error;
        process.stderr.write(`[portler] warning: could not clean up Kubernetes resources: ${resourceCleanupError.message}\n`);
      }
    }

    // Keep reservations of forwards that survived, and all of them when the Kubernetes
    // delete failed: a later `down k8s` needs the bookkeeping intact.
    if (!resourceCleanupError) {
      const remaining = new Set([...result.remaining, ...replaced]);
      await releasePorts(
        config.projectDir,
        reserveNames.filter((serviceName) => !remaining.has(serviceName)),
      );
    }

    // A port-forward supervisor we could not stop is still forwarding into the
    // cluster; exiting 0 would report a teardown that did not happen.
    if (incomplete) throw new IncompleteTeardownError(result);
    if (resourceCleanupError) {
      throw new Error(`did not finish deleting this run's Kubernetes resources: ${resourceCleanupError.message}`);
    }
    // What stays in the cluster keeps the record that `down k8s` finds it through. Only what this run's
    // delete removed leaves it: another run may have re-applied a service under its own run label.
    await forgetLaunchedServices(config.projectDir, deletedNames);
    if (kept.length === 0) await forgetOwnRecord();
  };

  try {
    // Inside the rollback, so a failed write releases the ports and the launch record.
    await writeState(config.projectDir, assignments);
    // As up does: once the ports and state are written.
    await recordKnownProject(config.projectDir, config.filePath);
    await writeRuntimeEnv(config.projectDir, generatedEnv);
    printPortTable(assignments, config.proxy ? [...selectedNames, PROXY_SERVICE_NAME] : selectedNames);
    reportShare(config, startProxy ? [...selectedNames, PROXY_SERVICE_NAME] : selectedNames, assignments);

    signal?.throwIfAborted();
    // Rendering checks required env, so it comes before any build or cluster change.
    const rendered = await renderManifests(config, selectedNames, assignments, runId);
    for (const warning of endOfLifeWarnings(config, selectedNames)) process.stderr.write(`[portler] warning: ${warning}\n`);
    const networks = await writeGeneratedDockerfiles(config, selectedNames, signal);
    const builtImages = await buildServiceImages(config, selectedNames, assignments, signal, undefined, networks);

    for (const image of builtImages) {
      await loadImageIntoCluster(cluster, image, signal);
    }
    // An image a registry mirror serves comes through this machine's Docker (its login and CA), then into the
    // cluster like a built one; the manifest keeps the name as written.
    // A cluster of unknown flavor gets no image loaded, so it pulls the name as written itself.
    const pulled = new Set(selectedNames.flatMap((name) => (config.services[name]?.docker && !config.services[name]!.docker!.build ? [config.services[name]!.docker!.image] : [])));
    for (const image of builtImages) pulled.delete(image);
    for (const image of cluster.type === 'allowed' ? [] : pulled) {
      if (await pullThroughMirror(image, run)) await loadImageIntoCluster(cluster, image, signal);
    }

    const manifestDir = await writeManifestFiles(config.projectDir, rendered);

    await waitOutTerminatingNamespace(cluster, config, signal);
    signal?.throwIfAborted();

    // `kubectl create`, never apply: apply would adopt a namespace that appeared since the ownership
    // check and label it ours, so `down k8s --volumes` deletes it; ensureNamespace refuses one not ours.
    // 00-namespace.yml stays on disk for `k8s render` but is not in the apply set.
    await ensureNamespace(cluster, config, run);

    // One dependency level at a time, as locally: a service is applied once its dependencies' pods are
    // stable and answer through their forward, so an api does not crash-loop on a starting postgres.
    for (const level of dependencyLevels(config, selectedNames)) {
      signal?.throwIfAborted();
      // Recorded before the apply: a failed apply may still have created some.
      appliedNames.push(...level);
      await applyManifestFiles(
        cluster,
        level.map((serviceName) => path.join(manifestDir, `${rendered.names.get(serviceName)!}.yml`)),
        signal,
      );

      await Promise.all(
        level.map(async (serviceName) => {
          const name = rendered.names.get(serviceName)!;
          await waitForRollout(cluster, config, serviceName, name, signal);
          await waitForStablePods(cluster, config, serviceName, name, signal);
        }),
      );
      // In the foreground the pods' output shows here, as a local service's does.
      if (!args.detach) for (const serviceName of level) logStreams.push(followPodLogs(cluster, config, serviceName));
      signal?.throwIfAborted();

      // Probes start only once every forward has a pid entry: an abort during a sibling's write would
      // reject a probe nothing awaits yet, and Node exits on the unhandled rejection, skipping rollback.
      const readinessWaits: Array<() => Promise<void>> = [];

      // Not cancellable between a spawn and its pid entry: the entry is how the
      // rollback finds the port-forward to stop.
      for (const serviceName of level) {
        const service = config.services[serviceName]!;
        const assignment = assignments[serviceName];
        if (!assignment || service.port === undefined) continue;

        let forwardExited = false;
        const child = spawnPortForward(cluster, config, service, rendered.names.get(serviceName)!, assignment, !args.detach);
        child.once('exit', () => {
          forwardExited = true;
        });
        children.set(serviceName, child);
        if (args.detach) child.unref();

        const info = await writePortForwardPid(config, serviceName, child, assignment, args.images?.[serviceName]);
        startedEntries.set(serviceName, info);
        // applyK8sMode strips command healthchecks, so the readiness env is unused. An HTTP
        // healthcheck URL can use `${env.KEY}`, so resolve it with the env the pod got.
        const resolveOptions = hostResolveOptions(config, service, rendered.baseEnv, generatedEnv, assignments);
        readinessWaits.push(async () => {
          await waitForServiceReady(config, service, {}, assignments, assignment, () => forwardExited, 0, undefined, signal, resolveOptions);
          if (config.share && shareForwardSpec(config, service, assignment) && readinessProvesListening(service, assignment)) {
            await waitForSharedPort(config.share, assignment, () => forwardExited, signal);
          }
          await ready.record(serviceName, info);
        });
      }

      const waits = readinessWaits.map((wait) => wait());
      for (const wait of waits) wait.catch(() => {});
      await Promise.all(waits);
      signal?.throwIfAborted();
    }

    // Forwards of early levels may have died while later levels rolled out.
    await verifyForwards(config, children, assignments, signal);
    signal?.throwIfAborted();

    // The proxy stays a host process routing to the port-forwards, so the project URL and
    // PORTLER_PROXY_* work as in the other run modes.
    if (config.proxy && startProxy) {
      let proxyExited = false;
      const follow = { stateFile: statePath(config.projectDir), project: config.projectDir, shared: config.share !== undefined };
      const proxyLog = args.detach ? serviceLogPath(config.projectDir, PROXY_SERVICE_NAME) : undefined;
      const child = spawnProxy(config.proxy, assignments, !args.detach, config.share, follow, proxyLog);
      // From the spawn on: the message can come while the pid is recorded.
      const listening = proxyListening(child, signal);
      listening.catch(() => {});
      child.once('exit', () => {
        proxyExited = true;
      });
      children.set(PROXY_SERVICE_NAME, child);
      if (args.detach) child.unref();

      const info = { ...(await proxyPidInfoFor(config, child, assignments[PROXY_SERVICE_NAME]!)), startingBy: process.pid };
      startedEntries.set(PROXY_SERVICE_NAME, info);
      await updatePids(config.projectDir, (pids) => {
        pids.services[PROXY_SERVICE_NAME] = info;
      });
      await listening;
      await waitForServiceReady(
        config,
        proxyServiceConfig(config, config.proxy),
        {},
        assignments,
        assignments[PROXY_SERVICE_NAME],
        () => proxyExited,
        0,
        proxyLog,
        signal,
      );
      if (config.share) {
        await waitForSharedPort(config.share, assignments[PROXY_SERVICE_NAME]!, () => proxyExited, signal);
        if (proxyExited) throw new Error(`the proxy exited while it was opening its shared listeners. ${logLocationHint(PROXY_SERVICE_NAME, proxyLog)}, then run the same command again.`);
      }
      await ready.record(PROXY_SERVICE_NAME, info);
      // The mark can wait a moment for the project lock: the proxy must still run after it.
      if (proxyExited) throw new Error(`the proxy exited while the stack was still starting. ${logLocationHint(PROXY_SERVICE_NAME, proxyLog)}, then run the same command again.`);
      signal?.throwIfAborted();
    }
    if (config.proxy) process.stdout.write(`[portler] project url: ${assignments[PROXY_SERVICE_NAME]!.url}\n`);
  } catch (error) {
    await ready.stop();
    // As in local mode: the rollback reports its own problems, and must not
    // replace the startup error with a cleanup one.
    try {
      await teardown();
    } catch (teardownError) {
      process.stderr.write(`[portler] warning: rollback was incomplete: ${(teardownError as Error).message}\n`);
    }
    throw error;
  }

  await forgetStopped(config.projectDir, [...selectedNames, PROXY_SERVICE_NAME]);
  return { children, teardown };
}

export async function commandUpK8s(args: ParsedArgs, requested: string[]): Promise<number> {
  // Dev PVCs are named without a volume set; --volume-set is refused for up k8s.
  const rawConfig = await loadConfig(process.cwd(), args.file, { volumeSetEnv: false });
  assertImageTargets(rawConfig, args.images);
  const requestedRootNames = selectServiceNames(rawConfig, requested);
  const selectedNames = expandAndOrderServices(rawConfig, requestedRootNames);
  const modeConfig = configForRunMode(rawConfig, 'k8s');
  const config = applyImageOverrides(modeConfig, args.images ?? {});
  validateImageOverrideTargets(args.images ?? {}, selectedNames, new Set<string>());
  reportImageOverrides(modeConfig, args.images ?? {});

  validateK8sMode(config, selectedNames);
  validateImages(config, selectedNames, { fromBlock: true, imageFlag: true });
  validateK8sForwards(config, selectedNames);

  // As in local mode (startServices in up.ts): a foreground run that gets Ctrl-C, SIGTERM
  // or SIGHUP during startup rolls back what it started and exits 130, 143 or 129.
  const cancellation = listenForStartupCancellation(args.detach);
  const { signal } = cancellation;
  try {
    // Resolve the cluster and check namespace ownership (read-only) before anything is
    // reserved or spawned; the context is then pinned on every kubectl call. Cancellable,
    // so a hung API server or credential helper cannot swallow Ctrl-C.
    const run: CommandRunner = (command, args, input) => runCommand(command, args, input, signal);
    const cluster = await detectCluster(run);
    process.stdout.write(`[portler] kubectl context: ${cluster.context} (${cluster.type})\n`);
    await ensureNamespaceClaimable(cluster, config, run);

    // The lock covers decisions, not the foreground wait; the teardown that ends the wait retakes it.
    // The failure path inside uses the raw teardown, so nothing nests. The signal also ends a lock wait.
    const stack = await withLifecycleLock(config.projectDir, async () => {
      const stack = await startK8sPhase(args, config, cluster, selectedNames, signal);
      // A signal that arrived after the last startup check still rolls back under this lock.
      if (signal?.aborted) {
        await stack.teardown();
        signal.throwIfAborted();
      }
      return stack;
    }, { signal, purpose: UP_K8S_PURPOSE });

    if (args.detach) {
      process.stdout.write('[portler] services running in Kubernetes; port-forwards started in background\n');
      return 0;
    }
    if (signal?.aborted) {
      await withLifecycleLockForTeardown(config.projectDir, stack.teardown);
      return cancellation.exitCode()!;
    }

    process.stdout.write('[portler] services running in Kubernetes; press Ctrl+C to stop them\n');
    return cancellation.handOff(() => waitForForegroundServices(stack.children, () => withLifecycleLockForTeardown(config.projectDir, stack.teardown)));
  } catch (error) {
    const exitCode = cancellation.exitCode();
    if (exitCode !== undefined) return exitCode;
    throw error;
  } finally {
    cancellation.unlisten();
  }
}
