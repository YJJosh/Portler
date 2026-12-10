import fs from 'node:fs/promises';
import path from 'node:path';
import { loadBaseEnv } from '../config/index.ts';
import { assertEnvRequirements, buildGeneratedEnv, buildServiceEnv } from '../env/index.ts';
import { formatYamlDocuments } from '../parse/yaml-format.ts';
import { portlerDir, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from '../state/index.ts';
import { checkDevVolumes, containerEnvEntries, k8sServiceNames, namespaceManifest, serviceManifests } from './manifests.ts';
import type { Assignments, EnvMap, PortlerConfig } from '../types/index.ts';

export function k8sManifestDir(projectDir: string): string {
  return path.join(portlerDir(projectDir), 'k8s');
}

/** Sorts first so `kubectl apply -f dir` creates the namespace before namespaced resources. */
export const NAMESPACE_MANIFEST_FILE = '00-namespace.yml';

export interface RenderedManifests {
  /** One YAML file per resource group, NAMESPACE_MANIFEST_FILE first. */
  files: Array<{ fileName: string; text: string }>;
  /** Portler service name -> sanitized Kubernetes resource name. */
  names: Map<string, string>;
  /** The shell/env-file values the manifests were built from, for host-side checks. */
  baseEnv: EnvMap;
}

/** `config` is a k8s-mode config. Writes nothing (see writeManifestFiles); throws on missing required env. */
export async function renderManifests(
  config: PortlerConfig,
  selectedNames: string[],
  assignments: Assignments,
  runId?: string,
): Promise<RenderedManifests> {
  const names = k8sServiceNames(selectedNames);
  for (const warning of checkDevVolumes(config, selectedNames, k8sServiceNames(Object.keys(config.services)))) {
    process.stderr.write(`[portler] warning: ${warning}\n`);
  }
  const generatedEnv = buildGeneratedEnv(assignments);
  const baseEnv = await loadBaseEnv(config);
  // Top-level setup never runs in Kubernetes mode.
  assertEnvRequirements(config, selectedNames, baseEnv, { projectSetup: false });
  const environments = new Map(selectedNames.map((name) => [name, buildServiceEnv(config, config.services[name]!, baseEnv, generatedEnv, assignments)]));
  assertEnvRequirements(config, selectedNames, baseEnv, {
    projectSetup: false, envs: new Map([...environments].map(([name, built]) => [name, built.env])),
  });

  const files: RenderedManifests['files'] = [
    { fileName: NAMESPACE_MANIFEST_FILE, text: formatYamlDocuments([namespaceManifest(config)]) },
  ];

  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    const name = names.get(serviceName)!;
    if (`${name}.yml` === NAMESPACE_MANIFEST_FILE) {
      throw new Error(`service "${serviceName}" would overwrite ${NAMESPACE_MANIFEST_FILE} in Kubernetes mode; rename the service`);
    }
    const { env, explicitKeys } = environments.get(serviceName)!;
    const manifests = serviceManifests(config, service, name, containerEnvEntries(env, explicitKeys), runId);
    files.push({ fileName: `${name}.yml`, text: formatYamlDocuments(manifests) });
  }

  return { files, names, baseEnv };
}

/** Replace `.portler/k8s/` with the rendered files; returns the directory. */
export async function writeManifestFiles(projectDir: string, rendered: RenderedManifests): Promise<string> {
  const dir = k8sManifestDir(projectDir);

  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });

  // Owner-only: development manifests carry env values, generated secrets included, in plain text.
  for (const file of rendered.files) {
    await fs.writeFile(path.join(dir, file.fileName), file.text, { encoding: 'utf8', mode: PRIVATE_FILE_MODE, flag: 'wx' });
  }

  return dir;
}
