import { existsSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { projectStatePath } from '../state/index.ts';
import { runCommand } from '../util/exec.ts';
import type { CommandRunner } from '../util/exec.ts';
import { isObject, isString } from '../util/guards.ts';
import { CorruptStateFileError, readValidatedJsonFile, writeJsonFile } from '../util/json-file.ts';
import { clusterForContext, contextExists, detectCluster } from './cluster.ts';
import type { ClusterInfo } from './cluster.ts';
import { projectDeploymentNames } from './kubectl.ts';
import type { PortlerConfig } from '../types/index.ts';

// The context `up k8s` deployed to, so after a context switch `env` and `down k8s` still act on
// that cluster. Read and written under the lifecycle lock.
interface LaunchContextFile {
  version: 1;
  project: string;
  context: string;
  /** The namespace it deployed to: portler.yml or --file may name another one by now. */
  namespace: string;
  /** The kubeconfig `up k8s` read the context from (see kubeconfigInUse). */
  kubeconfig: string;
  recordedAt: string;
  /** Services `up k8s` applied there and no `down k8s` deleted since; may still name some that are gone. */
  services?: string[];
}

export function launchContextPath(projectDir: string): string {
  return projectStatePath(projectDir, 'k8s-context.json');
}

function isLaunchContextFile(value: unknown): value is LaunchContextFile {
  return (
    isObject(value) &&
    value.version === 1 &&
    isString(value.project) &&
    isString(value.context) &&
    value.context !== '' &&
    isString(value.namespace) &&
    value.namespace !== '' &&
    isString(value.kubeconfig) &&
    (value.services === undefined || (Array.isArray(value.services) && value.services.every(isString)))
  );
}

const DESCRIPTION = 'Portler Kubernetes context file';

/** Null when there is none. One written for another folder (a copied or moved checkout) throws, saying which: what it
 * records may still run in that cluster, so Portler neither acts on it from here nor forgets it. */
async function readLaunchRecord(projectDir: string): Promise<LaunchContextFile | null> {
  const file = launchContextPath(projectDir);
  const record = await readValidatedJsonFile(file, DESCRIPTION, isLaunchContextFile);
  if (record === null || record.project === projectDir) return record;
  const where = `kubectl context "${record.context}" (namespace ${record.namespace})`;
  throw new CorruptStateFileError(
    file,
    DESCRIPTION,
    existsSync(record.project)
      ? `it was written for ${record.project}, so this folder is a copy: what "portler up k8s" started there runs in ${where} ` +
          'and belongs to that folder, manage it there. "portler clean --force" here resets only this copy\'s state'
      : `it was written for ${record.project}, which no longer exists, so this folder was moved: what "portler up k8s" ` +
          `started there may still run in ${where}. Move the folder back to ${record.project} and run "portler down k8s" there`,
    '',
  );
}

/** Null when no `up k8s` recorded one, or a full `down k8s` cleared it. */
export async function readLaunchContext(projectDir: string): Promise<string | null> {
  return (await readLaunchRecord(projectDir))?.context ?? null;
}

// KUBECONFIG made absolute (kubectl resolves it against the cwd), or ~/.kube/config, with
// symlinks resolved (/tmp vs /private/tmp on macOS).
function kubeconfigInUse(): string {
  const configured = process.env.KUBECONFIG ?? '';
  const paths = configured.split(path.delimiter).filter((entry) => entry !== '');
  // As in kubectl, only an unset or empty KUBECONFIG loads the default; `KUBECONFIG=:` loads none.
  if (configured === '') paths.push(path.join(os.homedir(), '.kube', 'config'));
  return paths.map((entry) => realPath(path.resolve(entry))).join(path.delimiter);
}

function realPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

// A context name is unique only within its kubeconfig (every Docker Desktop has "docker-desktop").
function differentKubeconfig(record: LaunchContextFile, refusal: string): Error | undefined {
  const here = kubeconfigInUse();
  if (record.kubeconfig === here) return undefined;
  return new Error(
    `kubectl context "${record.context}", where "portler up k8s" started this project, comes from a different kubeconfig: ` +
      `"portler up k8s" read ${record.kubeconfig}, this command reads ${here}. ${refusal} Run this again with ` +
      `KUBECONFIG=${record.kubeconfig}. If that cluster is gone for good, "portler clean" forgets it, along with the ` +
      "rest of this checkout's runtime state.",
  );
}

export async function forgetLaunchContext(projectDir: string): Promise<void> {
  await fs.rm(launchContextPath(projectDir), { force: true });
}

/** What `ps` lists when the cluster cannot be asked. Undefined without a record, or one an older Portler wrote. */
export async function launchedServices(projectDir: string): Promise<string[] | undefined> {
  return (await readLaunchRecord(projectDir))?.services;
}

/** Drops services a `down k8s` or a teardown deleted from the record. */
export async function forgetLaunchedServices(projectDir: string, serviceNames: readonly string[]): Promise<void> {
  const record = await readLaunchRecord(projectDir);
  if (record?.services === undefined) return;
  await writeJsonFile(launchContextPath(projectDir), { ...record, services: record.services.filter((name) => !serviceNames.includes(name)) });
}

/** Where this project's Kubernetes services run, as far as Portler can tell. */
export type LaunchCluster =
  /** The context `up k8s` recorded, checked like an active one, and the namespace it deployed to. */
  | { source: 'recorded'; cluster: ClusterInfo; namespace: string }
  /** Nothing recorded (no `up k8s` since the last full `down k8s`, or an older Portler): the active context. */
  | { source: 'active'; cluster: ClusterInfo }
  /** The recorded context is no longer in the kubeconfig `up k8s` read it from. */
  | { source: 'gone'; context: string };

/** The cluster `env` and `down k8s` act on. A recorded context passes the same local-cluster checks as an active one. */
export async function launchCluster(projectDir: string, run: CommandRunner = runCommand): Promise<LaunchCluster> {
  const record = await readLaunchRecord(projectDir);
  if (record === null) return { source: 'active', cluster: await detectCluster(run) };
  const error = differentKubeconfig(record, 'Portler will not assume an identically named context is the same cluster.');
  if (error) throw error;
  const { context } = record;
  if ((await contextExists(context, run)) === false) {
    return { source: 'gone', context };
  }
  try {
    return { source: 'recorded', cluster: await clusterForContext(context, run), namespace: record.namespace };
  } catch (error) {
    throw new Error(`could not use kubectl context "${context}", where "portler up k8s" started this project: ${(error as Error).message}`);
  }
}

/**
 * Record `cluster` before `up k8s` touches it. Throws while Deployments may remain in another recorded context,
 * since `env` and `down k8s` reach only one. The undo keeps a record an earlier `up k8s` wrote or a later one rewrote.
 */
export async function recordLaunchContext(
  config: PortlerConfig,
  cluster: ClusterInfo,
  run: CommandRunner = runCommand,
  serviceNames: readonly string[] = [],
): Promise<() => Promise<void>> {
  const record = await readLaunchRecord(config.projectDir);
  if (record !== null) {
    const error = differentKubeconfig(record, `Portler will not start it in "${cluster.context}" as well while it may still run there.`);
    if (error) throw error;
  }
  if (record !== null && record.context !== cluster.context) {
    const recorded = record.context;
    if ((await contextExists(recorded, run)) === false) {
      process.stderr.write(
        `[portler] kubectl context "${recorded}", where "portler up k8s" last started this project, no longer exists; ` +
          `starting in "${cluster.context}"\n`,
      );
    } else {
      let deployed: string[] | undefined;
      let reason = 'kubectl could not list its Deployments';
      try {
        deployed = await projectDeploymentNames(await clusterForContext(recorded, run), config, run, record.namespace);
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      const switchBack = `or switch back with "kubectl config use-context ${recorded}"`;
      if (deployed === undefined) {
        throw new Error(
          `"portler up k8s" started this project in kubectl context "${recorded}", and Portler could not ask that cluster ` +
            `whether it still runs there (${reason}), so it will not start it in "${cluster.context}" as well. Make ` +
            `"${recorded}" reachable and run "portler down k8s" (it acts on "${recorded}"), ${switchBack}. If that ` +
            'cluster is gone for good, "portler clean" forgets it, along with the rest of this checkout\'s runtime state.',
        );
      }
      if (deployed.length > 0) {
        throw new Error(
          `this project still runs in kubectl context "${recorded}" (${deployed.join(', ')}), where "portler up k8s" ` +
            `started it, and the active context is "${cluster.context}". Run "portler down k8s" to stop it there first ` +
            `(it acts on "${recorded}"), ${switchBack}.`,
        );
      }
    }
  }

  if (record !== null && record.context === cluster.context && record.namespace !== config.k8sNamespace) {
    const deployed = await projectDeploymentNames(cluster, config, run, record.namespace);
    if (deployed === undefined) {
      throw new Error(
        `"portler up k8s" started this project in namespace "${record.namespace}", and kubectl could not list its ` +
          `Deployments there, so Portler will not start it in "${config.k8sNamespace}" as well. Run "portler down k8s" first.`,
      );
    }
    if (deployed.length > 0) {
      throw new Error(
        `this project still runs in namespace "${record.namespace}" (${deployed.join(', ')}), where "portler up k8s" ` +
          `started it, and portler.yml now names "${config.k8sNamespace}". Run "portler down k8s" to stop it there first ` +
          '(it acts on the recorded namespace).',
      );
    }
  }

  const file: LaunchContextFile = {
    version: 1,
    project: config.projectDir,
    context: cluster.context,
    namespace: config.k8sNamespace,
    kubeconfig: kubeconfigInUse(),
    recordedAt: new Date().toISOString(),
  };
  const sameTarget = record !== null && record.context === cluster.context && record.namespace === config.k8sNamespace;
  // An older Portler's record does not say what it deployed: a list started now would miss those services.
  const previous = sameTarget ? record.services : [];
  if (previous !== undefined) file.services = [...new Set([...previous, ...serviceNames])];
  await writeJsonFile(launchContextPath(config.projectDir), file);

  const added = serviceNames.filter((name) => !previous?.includes(name));
  if (sameTarget) {
    // Only names this run added: the earlier record stays, and a later run's rewrite is left alone.
    return async () => {
      const current = await readLaunchRecord(config.projectDir).catch(() => null);
      if (current?.recordedAt === file.recordedAt) await forgetLaunchedServices(config.projectDir, added);
    };
  }
  return async () => {
    // Best effort: a record left behind only makes later commands more careful.
    const current = await readLaunchRecord(config.projectDir).catch(() => null);
    if (current?.recordedAt === file.recordedAt) await forgetLaunchContext(config.projectDir);
  };
}
