import fs from 'node:fs/promises';
import path from 'node:path';
import { loadBaseEnv } from '../config/index.ts';
import { assertEnvRequirements, buildGeneratedEnv, buildServiceEnv, isSecretEnvKey } from '../env/index.ts';
import { generatedSecret } from '../env/generated-secrets.ts';
import { urlCredentials } from '../util/url-credentials.ts';
import { formatYamlDocuments } from '../parse/yaml-format.ts';
import { assertUsablePortlerDir, projectStatePath, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from '../state/index.ts';
import { checkDevVolumes, containerEnvEntries, k8sServiceNames, namespaceManifest, serviceManifests, type K8sManifest } from './manifests.ts';
import type { Assignments, EnvMap, PortlerConfig } from '../types/index.ts';

export function k8sManifestDir(projectDir: string): string {
  return projectStatePath(projectDir, 'k8s');
}

/** The stored value that keys the `portler.dev/env-checksum` annotation. */
export const ENV_CHECKSUM_KEY = 'PORTLER_ENV_CHECKSUM_KEY';

/** Sorts first so `kubectl apply -f dir` creates the namespace before namespaced resources. */
export const NAMESPACE_MANIFEST_FILE = '00-namespace.yml';

export interface RenderedManifests {
  /** One YAML file per resource group, NAMESPACE_MANIFEST_FILE first. `shown` is `text` with Secret values masked. */
  files: Array<{ fileName: string; text: string; shown: string }>;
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
  for (const warning of checkDevVolumes(config, selectedNames)) {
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
    { fileName: NAMESPACE_MANIFEST_FILE, ...texts([namespaceManifest(config)]) },
  ];

  let envChecksumKey: string | undefined;
  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    const name = names.get(serviceName)!;
    if (`${name}.yml` === NAMESPACE_MANIFEST_FILE) {
      throw new Error(`service "${serviceName}" would overwrite ${NAMESPACE_MANIFEST_FILE} in Kubernetes mode; rename the service`);
    }
    const { env, explicitKeys, secrets } = environments.get(serviceName)!;
    // What `portler env` masks: secret keys and values, and passwords in URLs.
    const isSecret = (key: string) => (secrets.get(key) ?? isSecretEnvKey(key)) || urlCredentials(env[key]!).length > 0;
    const entries = containerEnvEntries(env, explicitKeys, isSecret);
    // Made on first use and kept with the project's generated values, so a re-render of unchanged values changes nothing.
    if (entries.some((entry) => entry.secret)) envChecksumKey ??= generatedSecret(config.secretsRoot ?? config.volumeRoot, ENV_CHECKSUM_KEY);
    const manifests = serviceManifests(config, service, name, entries, runId, envChecksumKey);
    files.push({ fileName: `${name}.yml`, ...texts(manifests) });
  }

  return { files, names, baseEnv };
}

function texts(manifests: K8sManifest[]): { text: string; shown: string } {
  const shown = manifests.map((manifest) => manifest.kind === 'Secret'
    ? { ...manifest, stringData: Object.fromEntries(Object.keys(manifest.stringData as object).map((key) => [key, '***'])) }
    : manifest);
  return { text: formatYamlDocuments(manifests), shown: formatYamlDocuments(shown) };
}

/** Replace `.portler/k8s/` with the rendered files; returns the directory. */
export async function writeManifestFiles(projectDir: string, rendered: { files: ReadonlyArray<{ fileName: string; text: string }> }): Promise<string> {
  const dir = k8sManifestDir(projectDir);

  await assertUsablePortlerDir(projectDir);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });

  // Owner-only: development manifests carry env values, generated secrets included, in plain text.
  for (const file of rendered.files) {
    await fs.writeFile(path.join(dir, file.fileName), file.text, { encoding: 'utf8', mode: PRIVATE_FILE_MODE, flag: 'wx' });
  }

  return dir;
}
