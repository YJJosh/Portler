import { createHash } from 'node:crypto';
import path from 'node:path';
import { k8sName } from '../config/index.ts';
import { managedVolumeName, normalizeVolumeToken } from '../config/volumes.ts';
import { PORTLER_INTERNAL_ENV_KEYS } from '../env/index.ts';
import { serviceTransport, transportProtocols } from '../ports/transport.ts';
import { projectHash } from '../util/hash.ts';
import type { EnvMap, PortlerConfig, ServiceConfig, UnknownMap } from '../types/index.ts';

/** One Kubernetes resource as a plain object ready for YAML serialization. */
export type K8sManifest = UnknownMap;

export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by';
export const PROJECT_LABEL = 'portler.dev/project';
/** On what one `up k8s` applied, so its teardown cannot delete what a later run applied over it. */
export const RUN_LABEL = 'portler.dev/run';

/**
 * Labels on every generated resource. The project label decides what this project may delete, so it uses the
 * collision-resistant projectHash, not the short name hash: colliding projects could delete each other's workloads.
 */
export function projectLabels(config: PortlerConfig): Record<string, string> {
  return {
    [MANAGED_BY_LABEL]: 'portler',
    [PROJECT_LABEL]: projectHash(config.projectDir),
  };
}

/** Throws when two services map to the same Kubernetes name. */
export function k8sServiceNames(serviceNames: string[]): Map<string, string> {
  const names = new Map<string, string>();
  const seen = new Map<string, string>();

  for (const serviceName of serviceNames) {
    const name = k8sName(serviceName);
    const existing = seen.get(name);
    if (existing) {
      throw new Error(`services "${existing}" and "${serviceName}" both map to Kubernetes name "${name}"; rename one`);
    }
    seen.set(name, serviceName);
    names.set(serviceName, name);
  }

  return names;
}

// Kubelet's `expansion.Expand` expands `$(VAR)` and reduces `$$` to `$` in `env[].value`, `command`, `args`, and exec probes.
// Escaping runs of `$` before `(` and runs of 2+ `$` preserves single `$` literals (`$10`, `$PORT`) cleanly.
export function escapeK8sExpansion(value: string): string {
  return value.replaceAll(/\$+(?=\()|\${2,}/g, (match) => '$'.repeat(match.length * 2));
}

/** As in Docker mode, only keys Portler composed are forwarded, never the inherited host env or PORTLER_INTERNAL_ENV_KEYS. */
export function containerEnvEntries(env: EnvMap, explicitEnvKeys: ReadonlySet<string>): Array<{ name: string; value: string }> {
  const entries: Array<{ name: string; value: string }> = [];

  for (const [key, value] of Object.entries(env)) {
    if (PORTLER_INTERNAL_ENV_KEYS.has(key)) continue;

    // Not by PORTLER_ prefix: inherited PORTLER_* controls and secrets must not reach a manifest.
    if (explicitEnvKeys.has(key)) entries.push({ name: key, value: escapeK8sExpansion(value) });
  }

  return entries.sort((left, right) => left.name.localeCompare(right.name));
}

/** The PVC name of a managed volume key (`<name>` or `<name>--<set>`), the same in `up k8s` and `k8s render --prod`. */
export function managedPvcName(logicalKey: string): string {
  const sanitized = logicalKey
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (sanitized.length === 0) {
    throw new Error(`cannot derive a Kubernetes PVC name from "${logicalKey}"`);
  }
  if (sanitized.length <= 63) return sanitized;
  // Deterministic hash suffix preserves full logical identity past Kubernetes' 63-char label limit.
  const digest = createHash('sha256').update(logicalKey).digest('hex').slice(0, 8);
  const prefix = sanitized.slice(0, 54).replace(/-+$/, '');
  return prefix.length > 0 ? `${prefix}-${digest}` : `pvc-${digest}`;
}

/** Size of a managed volume's PVC in `up k8s` when `k8s.volume.size` does not give one. */
export const DEFAULT_DEV_PVC_SIZE = '1Gi';

interface DevVolume {
  pvcName: string;
  mountPath: string;
  readOnly: boolean;
}

/** The service's `@name` volumes as PVCs, keyed by volume set like their Docker volumes. */
function managedVolumes(config: PortlerConfig, service: ServiceConfig): DevVolume[] {
  const volumes: DevVolume[] = [];
  for (const entry of service.docker?.volumes ?? []) {
    const rawName = managedVolumeName(entry);
    if (rawName === undefined) continue;
    const name = normalizeVolumeToken(rawName, `services.${service.name} volume name`);
    const parts = entry.split(':');
    volumes.push({
      pvcName: managedPvcName(config.volumeSet ? `${name}--${config.volumeSet}` : name),
      mountPath: path.posix.normalize(parts[1]!).replace(/(.)\/+$/, '$1'),
      readOnly: parts.slice(2).join(':').split(',').includes('ro'),
    });
  }
  return volumes;
}

/**
 * Throws when two services mount one managed volume (a ReadWriteOnce PVC belongs to one Deployment) or two claims share
 * a PVC name, and warns about volumes `up k8s` does not mount: bind mounts and plain Docker volume names.
 */
export function checkDevVolumes(config: PortlerConfig, serviceNames: readonly string[], names: ReadonlyMap<string, string>): string[] {
  const owners = new Map<string, string>();
  const warnings: string[] = [];
  for (const serviceName of Object.keys(config.services)) {
    const service = config.services[serviceName]!;
    const managed = managedVolumes(config, service);
    const claims = managed.map((volume) => volume.pvcName);
    if (managed.length === 0 && service.k8s?.volume) claims.push(`${names.get(serviceName) ?? k8sName(serviceName)}-data`);
    for (const claim of new Set(claims)) {
      const owner = owners.get(claim);
      if (owner !== undefined) {
        throw new Error(`services "${owner}" and "${serviceName}" both use PVC "${claim}"; a ReadWriteOnce PVC belongs to one Deployment, so give each its own volume`);
      }
      owners.set(claim, serviceName);
    }
    if (!serviceNames.includes(serviceName)) continue;
    const legacyPath = managed.length === 0 && service.k8s?.volume ? volumeMountPath(service) : undefined;
    for (const entry of service.docker?.volumes ?? []) {
      if (managedVolumeName(entry) !== undefined) continue;
      const target = entry.includes(':') ? entry.split(':')[1] : entry;
      if (target === legacyPath) continue;
      warnings.push(`service "${serviceName}": volume "${entry}" is not mounted in Kubernetes mode; use an "@name" volume or k8s.volume for data that must persist`);
    }
  }
  return warnings;
}

// `mount_path`, else the container path of the first Docker volume, else /data.
function volumeMountPath(service: ServiceConfig): string {
  const explicit = service.k8s?.volume?.mountPath;
  if (explicit) return explicit;

  for (const volume of service.docker?.volumes ?? []) {
    const parts = volume.split(':');
    if (parts.length >= 2 && parts[1]!.startsWith('/')) return parts[1]!;
  }

  return '/data';
}

function namespacedMetadata(config: PortlerConfig, name: string, appName: string, runId?: string): UnknownMap {
  return {
    name,
    namespace: config.k8sNamespace,
    labels: { ...projectLabels(config), app: appName, ...(runId !== undefined ? { [RUN_LABEL]: runId } : {}) },
  };
}

export function namespaceManifest(config: PortlerConfig): K8sManifest {
  return {
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: {
      name: config.k8sNamespace,
      labels: projectLabels(config),
    },
  };
}

function pvcManifest(config: PortlerConfig, claimName: string, appName: string, size: string): K8sManifest {
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: namespacedMetadata(config, claimName, appName),
    spec: {
      accessModes: ['ReadWriteOnce'],
      resources: {
        requests: { storage: size },
      },
    },
  };
}

function deploymentManifest(
  config: PortlerConfig,
  service: ServiceConfig,
  name: string,
  env: Array<{ name: string; value: string }>,
  runId: string | undefined,
): K8sManifest {
  const docker = service.docker;
  if (!docker) throw new Error(`service "${service.name}" has no container config for Kubernetes`);

  const volume = service.k8s?.volume;
  const container: UnknownMap = {
    name,
    image: docker.image,
    // Local images are loaded into the cluster, so the kubelet must not pull them from a registry.
    imagePullPolicy: 'IfNotPresent',
  };

  // `args` replaces CMD and keeps the image's ENTRYPOINT, as `docker run <image> sh -lc ...` does in Docker mode.
  if (docker.command) container.args = ['sh', '-lc', escapeK8sExpansion(docker.command)];
  if (service.port !== undefined) {
    const protocols = transportProtocols(serviceTransport(service));
    // TCP is Kubernetes' default, so a TCP-only port needs no name or protocol.
    container.ports = protocols.map((protocol) =>
      protocol === 'tcp' && protocols.length === 1
        ? { containerPort: service.port }
        : { name: protocol, containerPort: service.port, protocol: protocol.toUpperCase() },
    );
  }
  if (env.length > 0) container.env = env;

  const podSpec: UnknownMap = { containers: [container] };
  const managed = managedVolumes(config, service);
  if (managed.length > 0) {
    const claims = [...new Set(managed.map((entry) => entry.pvcName))];
    // `subPath` keeps ext4's lost+found at the PVC root out of the mount, which Postgres 17 and older refuse to init in.
    container.volumeMounts = managed.map((entry) => ({
      name: `data-${claims.indexOf(entry.pvcName)}`,
      mountPath: entry.mountPath,
      subPath: entry.pvcName,
      ...(entry.readOnly ? { readOnly: true } : {}),
    }));
    podSpec.volumes = claims.map((claimName, index) => ({ name: `data-${index}`, persistentVolumeClaim: { claimName } }));
  } else if (volume) {
    container.volumeMounts = [{ name: 'data', mountPath: volumeMountPath(service) }];
    podSpec.volumes = [{ name: 'data', persistentVolumeClaim: { claimName: `${name}-data` } }];
  }

  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: namespacedMetadata(config, name, name, runId),
    spec: {
      replicas: service.k8s?.replicas ?? 1,
      // A ReadWriteOnce PVC cannot follow a rolling update to another node.
      ...(podSpec.volumes ? { strategy: { type: 'Recreate' } } : {}),
      selector: { matchLabels: { app: name } },
      template: {
        metadata: { labels: { ...projectLabels(config), app: name } },
        spec: podSpec,
      },
    },
  };
}

// One port per protocol; Kubernetes requires a name on each when there are several.
function servicePorts(service: ServiceConfig): UnknownMap[] {
  const protocols = transportProtocols(serviceTransport(service));
  if (protocols.length === 1 && protocols[0] === 'tcp') return [{ port: service.port, targetPort: service.port }];
  return protocols.map((protocol) => ({ name: protocol, port: service.port, targetPort: service.port, protocol: protocol.toUpperCase() }));
}

function serviceManifest(config: PortlerConfig, service: ServiceConfig, name: string, runId: string | undefined): K8sManifest {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: namespacedMetadata(config, name, name, runId),
    spec: {
      selector: { app: name },
      // The declared port, so in-cluster DNS (postgres:5432) works like a Docker network alias.
      ports: servicePorts(service),
    },
  };
}

/** A PVC per `@name` volume (else for `k8s.volume`), the Deployment, and a Service when it has a port. */
export function serviceManifests(
  config: PortlerConfig,
  service: ServiceConfig,
  name: string,
  env: Array<{ name: string; value: string }>,
  runId?: string,
): K8sManifest[] {
  const manifests: K8sManifest[] = [];

  const managed = managedVolumes(config, service);
  if (managed.length > 0) {
    // As in `k8s render --prod`: `k8s.volume.size` sizes the only managed volume.
    const size = managed.length === 1 && service.k8s?.volume ? service.k8s.volume.size : DEFAULT_DEV_PVC_SIZE;
    for (const claimName of new Set(managed.map((entry) => entry.pvcName))) manifests.push(pvcManifest(config, claimName, name, size));
  } else if (service.k8s?.volume) {
    manifests.push(pvcManifest(config, `${name}-data`, name, service.k8s.volume.size));
  }
  manifests.push(deploymentManifest(config, service, name, env, runId));
  if (service.port !== undefined) manifests.push(serviceManifest(config, service, name, runId));

  return manifests;
}
