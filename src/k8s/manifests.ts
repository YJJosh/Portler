import { createHash, createHmac } from 'node:crypto';
import path from 'node:path';
import { k8sName } from '../config/index.ts';
import { managedVolumeName, normalizeVolumeToken } from '../config/volumes.ts';
import { PORTLER_INTERNAL_ENV_KEYS } from '../env/index.ts';
import { serviceTransport, transportProtocols } from '../ports/transport.ts';
import { projectHash } from '../util/hash.ts';
import { applyPodSettings } from './security.ts';
import type { EnvMap, PortlerConfig, ServiceConfig, UnknownMap } from '../types/index.ts';
import { containerShellCommand } from '../util/container-command.ts';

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

/** A container env entry; `secret` ones go into the service's Secret and are read through secretKeyRef. */
export interface ContainerEnvEntry {
  name: string;
  value: string;
  secret?: true;
}

// The keys a Secret's data may have. Another env name, and one that starts with `x-`, is stored as `x-` and its hex
// form, so two names never share a key.
const SECRET_KEY = /^[-._a-zA-Z0-9]+$/;

function secretKey(name: string): string {
  return SECRET_KEY.test(name) && !name.startsWith('x-') ? name : `x-${Buffer.from(name, 'utf8').toString('hex')}`;
}

/**
 * As in Docker mode, only keys Portler composed are forwarded, never the inherited host env or PORTLER_INTERNAL_ENV_KEYS.
 * `isSecret` marks the keys whose values belong in a Secret.
 */
export function containerEnvEntries(
  env: EnvMap,
  explicitEnvKeys: ReadonlySet<string>,
  isSecret: (key: string) => boolean = () => false,
): ContainerEnvEntry[] {
  const entries: ContainerEnvEntry[] = [];

  for (const [key, value] of Object.entries(env)) {
    if (PORTLER_INTERNAL_ENV_KEYS.has(key)) continue;

    // Not by PORTLER_ prefix: inherited PORTLER_* controls and secrets must not reach a manifest.
    if (!explicitEnvKeys.has(key)) continue;
    entries.push(value !== '' && isSecret(key) ? { name: key, value, secret: true } : { name: key, value });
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

/** Size of an `@name` volume's PVC in `up k8s`. */
export const DEFAULT_DEV_PVC_SIZE = '1Gi';

interface DevVolume {
  /** The Docker volume it stands for: its name, with the volume set. */
  key: string;
  pvcName: string;
  mountPath: string;
  readOnly: boolean;
}

function normalMountPath(mountPath: string): string {
  return path.posix.normalize(mountPath).replace(/(.)\/+$/, '$1');
}

function isAtOrUnder(mountPath: string, parent: string): boolean {
  return mountPath === parent || mountPath.startsWith(parent === '/' ? '/' : `${parent}/`);
}

/** The service's `@name` volumes as PVCs, named like their Docker volumes (`up k8s` loads the config without a volume set). */
function namedVolumes(config: PortlerConfig, service: ServiceConfig): DevVolume[] {
  const volumes: DevVolume[] = [];
  for (const entry of service.docker?.volumes ?? []) {
    const rawName = managedVolumeName(entry);
    if (rawName === undefined) continue;
    const name = normalizeVolumeToken(rawName, `services.${service.name} volume name`);
    const key = config.volumeSet ? `${name}--${config.volumeSet}` : name;
    const parts = entry.split(':');
    volumes.push({
      key,
      pvcName: managedPvcName(key),
      mountPath: normalMountPath(parts[1]!),
      readOnly: parts.slice(2).join(':').split(',').includes('ro'),
    });
  }
  return volumes;
}

// `k8s.volume` keeps its `<service>-data` PVC, mounted whole at its path, so data an earlier run wrote stays in place.
function legacyMountPath(service: ServiceConfig): string | undefined {
  return service.k8s?.volume ? normalMountPath(volumeMountPath(service)) : undefined;
}

// A PVC's `app` label names one service, and `down k8s <service> --volumes` deletes by it: a PVC that two services,
// two volume names, or an `@name` volume and a `k8s.volume` would use stays unmounted, as before `up k8s` mounted any.
function unmountedClaims(config: PortlerConfig): Set<string> {
  const users = new Map<string, Set<string>>();
  const use = (claim: string, user: string): void => {
    users.set(claim, (users.get(claim) ?? new Set()).add(user));
  };
  for (const [serviceName, service] of Object.entries(config.services)) {
    if (service.k8s?.volume) use(`${k8sName(serviceName)}-data`, `${serviceName}:k8s.volume`);
    // Also a volume this service keeps in its k8s.volume PVC: another service mounting it would not share its data.
    for (const volume of namedVolumes(config, service)) use(volume.pvcName, `${serviceName}:${volume.key}`);
  }
  return new Set([...users].filter(([, claimUsers]) => claimUsers.size > 1).map(([claim]) => claim));
}

// The `@name` volumes that get their own PVC: not those at or under the `k8s.volume` path, which stay in its PVC as
// before, and none with several replicas, which would all mount the same PVC.
function managedVolumes(config: PortlerConfig, service: ServiceConfig): DevVolume[] {
  if ((service.k8s?.replicas ?? 1) > 1) return [];
  const legacy = legacyMountPath(service);
  const unmounted = unmountedClaims(config);
  return namedVolumes(config, service).filter((volume) => !unmounted.has(volume.pvcName) && !(legacy !== undefined && isAtOrUnder(volume.mountPath, legacy)));
}

/** Throws when two volumes of a service share a mount path; warns about each volume `up k8s` does not mount, and that a new PVC starts empty. */
export function checkDevVolumes(config: PortlerConfig, serviceNames: readonly string[]): string[] {
  const warnings: string[] = [];
  for (const serviceName of serviceNames) {
    const service = config.services[serviceName]!;
    const managed = managedVolumes(config, service);
    const legacyPath = legacyMountPath(service);
    const mountPaths = [...managed.map((volume) => volume.mountPath), ...(legacyPath !== undefined ? [legacyPath] : [])];
    const repeated = mountPaths.find((mountPath, index) => mountPaths.indexOf(mountPath) !== index);
    if (repeated !== undefined) throw new Error(`service "${serviceName}": two volumes are mounted at ${repeated}`);
    const replicas = service.k8s?.replicas ?? 1;
    for (const entry of service.docker?.volumes ?? []) {
      const target = entry.includes(':') ? normalMountPath(entry.split(':')[1]!) : entry;
      if (target === legacyPath) continue;
      const prefix = `service "${serviceName}": volume "${entry}"`;
      if (managedVolumeName(entry) === undefined) {
        warnings.push(`${prefix} is not mounted in Kubernetes mode; use an "@name" volume or k8s.volume for data that must persist`);
      } else if (legacyPath !== undefined && isAtOrUnder(target, legacyPath)) {
        if (namedVolumes(config, service).some((volume) => volume.mountPath === target && volume.readOnly)) {
          warnings.push(`${prefix} stays in the k8s.volume PVC at ${legacyPath}, where it is writable`);
        }
      } else if (managed.some((volume) => volume.mountPath === target)) {
        warnings.push(`${prefix} mounts a PVC that starts empty: unlike Docker, files the image has at ${target} are not copied in`);
      } else if (replicas > 1) {
        warnings.push(`${prefix} is not mounted in Kubernetes mode: with replicas: ${replicas}, every replica would mount the same PVC`);
      } else {
        warnings.push(`${prefix} is not mounted in Kubernetes mode: another service or volume name would use its PVC too`);
      }
    }
  }
  return warnings;
}

function secretName(name: string): string {
  return `${name}-env`;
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

function secretData(env: readonly ContainerEnvEntry[]): Record<string, string> {
  return Object.fromEntries(env.filter((entry) => entry.secret).map((entry) => [secretKey(entry.name), entry.value]));
}

// Keyed: whoever may read Deployments but not Secrets (the built-in `view` role) cannot test guesses of the values
// against a plain hash of them. Per name, so two services with the same values do not show it.
function envChecksum(name: string, env: readonly ContainerEnvEntry[], key: string | undefined): string {
  if (!key) throw new Error('a Deployment with secret env values needs an env checksum key');
  return createHmac('sha256', key).update(JSON.stringify([name, secretData(env)])).digest('hex');
}

function secretManifest(config: PortlerConfig, name: string, env: readonly ContainerEnvEntry[], runId: string | undefined): K8sManifest {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: namespacedMetadata(config, secretName(name), name, runId),
    type: 'Opaque',
    stringData: secretData(env),
  };
}

function deploymentManifest(
  config: PortlerConfig,
  service: ServiceConfig,
  name: string,
  env: readonly ContainerEnvEntry[],
  runId: string | undefined,
  envChecksumKey: string | undefined,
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
  if (docker.command) container.args = ['sh', '-lc', escapeK8sExpansion(containerShellCommand(docker.command))];
  if (service.port !== undefined) {
    const protocols = transportProtocols(serviceTransport(service));
    // TCP is Kubernetes' default, so a TCP-only port needs no name or protocol.
    container.ports = protocols.map((protocol) =>
      protocol === 'tcp' && protocols.length === 1
        ? { containerPort: service.port }
        : { name: protocol, containerPort: service.port, protocol: protocol.toUpperCase() },
    );
  }
  // Kubelet does not expand `$(VAR)` in a secretKeyRef value, so only inline values are escaped.
  if (env.length > 0) {
    container.env = env.map((entry) => entry.secret
      ? { name: entry.name, valueFrom: { secretKeyRef: { name: secretName(name), key: secretKey(entry.name) } } }
      : { name: entry.name, value: escapeK8sExpansion(entry.value) });
  }

  // Service links would add <NAME>_PORT style variables that Docker mode does not have, and that can replace a
  // service's own (a service named "postgres" sets POSTGRES_PORT).
  const podSpec: UnknownMap = { enableServiceLinks: false, automountServiceAccountToken: false, containers: [container] };
  const mounts: UnknownMap[] = [];
  const volumes: UnknownMap[] = [];
  if (volume) {
    const legacy = legacyMountPath(service);
    const readOnly = namedVolumes(config, service).some((entry) => entry.mountPath === legacy && entry.readOnly);
    mounts.push({ name: 'data', mountPath: volumeMountPath(service), ...(readOnly ? { readOnly: true } : {}) });
    volumes.push({ name: 'data', persistentVolumeClaim: { claimName: `${name}-data` } });
  }
  const managed = managedVolumes(config, service);
  const claims = [...new Set(managed.map((entry) => entry.pvcName))];
  // `subPath` keeps ext4's lost+found at the PVC root out of the mount, which Postgres 17 and older refuse to init in.
  for (const entry of managed) {
    mounts.push({ name: `data-${claims.indexOf(entry.pvcName)}`, mountPath: entry.mountPath, subPath: entry.pvcName, ...(entry.readOnly ? { readOnly: true } : {}) });
  }
  claims.forEach((claimName, index) => volumes.push({ name: `data-${index}`, persistentVolumeClaim: { claimName } }));
  if (mounts.length > 0) {
    container.volumeMounts = mounts;
    podSpec.volumes = volumes;
  }
  applyPodSettings(service, podSpec, container);

  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: namespacedMetadata(config, name, name, runId),
    spec: {
      replicas: service.k8s?.replicas ?? 1,
      // A ReadWriteOnce PVC cannot follow a rolling update to another node. A client-side `kubectl apply` keeps the
      // server's default rollingUpdate, which Recreate forbids, unless the manifest sets it to null.
      ...(podSpec.volumes ? { strategy: { type: 'Recreate', rollingUpdate: null } } : {}),
      selector: { matchLabels: { app: name } },
      template: {
        metadata: {
          labels: { ...projectLabels(config), app: name },
          // Pods read a Secret's values only when they start, so a change to them has to change the template.
          ...(env.some((entry) => entry.secret) ? { annotations: { 'portler.dev/env-checksum': envChecksum(name, env, envChecksumKey) } } : {}),
        },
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

/**
 * The `k8s.volume` PVC, a PVC per other unshared `@name` volume, a Secret when an env value is secret, the Deployment, and a Service when it has a port.
 * Throws when an env value is secret and `envChecksumKey` is missing: a secret only this deployer has, the same on every render.
 */
export function serviceManifests(
  config: PortlerConfig,
  service: ServiceConfig,
  name: string,
  env: readonly ContainerEnvEntry[],
  runId?: string,
  envChecksumKey?: string,
): K8sManifest[] {
  const manifests: K8sManifest[] = [];

  if (service.k8s?.volume) manifests.push(pvcManifest(config, `${name}-data`, name, service.k8s.volume.size));
  for (const claimName of new Set(managedVolumes(config, service).map((entry) => entry.pvcName))) {
    manifests.push(pvcManifest(config, claimName, name, DEFAULT_DEV_PVC_SIZE));
  }
  if (env.some((entry) => entry.secret)) manifests.push(secretManifest(config, name, env, runId));
  manifests.push(deploymentManifest(config, service, name, env, runId, envChecksumKey));
  if (service.port !== undefined) manifests.push(serviceManifest(config, service, name, runId));

  return manifests;
}
