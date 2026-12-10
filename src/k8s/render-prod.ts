// Pure, deterministic Kubernetes manifest renderer for `portler k8s render --prod` / `--release`.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { compareCodePoint, unwrapDockerExec } from '../compose/render.ts';
import { releaseProjectName } from '../compose/release.ts';
import { envEntrySecret, envEntrySource, isEnvSpec, mergeEnvMaps } from '../config/env-spec.ts';
import { k8sName, slug } from '../config/naming.ts';
import { managedVolumeName, normalizePvcSizeKey, normalizeVolumeToken } from '../config/volumes.ts';
import { isSecretEnvKey, PORTLER_INTERNAL_ENV_KEYS, requiredEnvKeys, resolveEnvValue, type ResolveOptions } from '../env/index.ts';
import { formatYamlDocuments } from '../parse/yaml-format.ts';
import { serviceTransport, transportProtocols } from '../ports/transport.ts';
import { urlCredentials } from '../util/url-credentials.ts';
import { escapeK8sExpansion, k8sServiceNames, type K8sManifest } from './manifests.ts';
import { applyPodSettings, type PodSettings } from './security.ts';
import type { Assignments, PortlerConfig, ServiceConfig, UnknownMap } from '../types/index.ts';

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const K8S_DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const K8S_RFC1035_LABEL = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const K8S_SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV4_LITERAL = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const K8S_STORAGE_QUANTITY = /^(?:[1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*)(?:Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$/;
const K8S_MILLI_QUANTITY = /^(?:[1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*)m$/;

const MIN_PROBE_PERIOD_SECONDS = 5;
const MAX_PROBE_TIMEOUT_SECONDS = 5;
const READINESS_FAILURE_THRESHOLD = 3;

export interface RenderK8sProdOptions {
  /** Fallback project name from `deploy.json`, used for instance/Ingress naming when `portler.yml` sets no `name:`. */
  releaseName?: string;
  /** Explicit Kubernetes namespace; omitted leaves `metadata.namespace` unset so kubectl/kustomize chooses. */
  namespace?: string;
  /** Existing same-namespace Secret referenced via `secretKeyRef` for secrets and deployment-required env vars. */
  secretName?: string;
  /** Storage sizes for `@name` managed volumes (`<volume>=<size>`, e.g. `{ website: '1Gi' }`). */
  pvcSizes?: Readonly<Record<string, string>>;
  /** Hostnames for rendering a `networking.k8s.io/v1` Ingress from `proxy.routes`. */
  ingressHosts?: readonly string[];
  /** Optional `spec.ingressClassName` on the generated Ingress. */
  ingressClass?: string;
  /** Optional TLS Secret name for the generated Ingress (`spec.tls`). */
  tlsSecret?: string;
  /** Existing same-namespace image pull Secret names (`spec.imagePullSecrets`). */
  imagePullSecrets?: readonly string[];
  /** A NetworkPolicy per service that lets in only this instance's pods, and anyone to a service the Ingress routes to. */
  networkPolicy?: boolean;
  /** Resources and security settings by service, from the command line. */
  podSettings?: Readonly<Record<string, PodSettings>>;
}

export interface RenderedK8sProd {
  yaml: string;
  documents: K8sManifest[];
  warnings: string[];
  /** Code-point-sorted Secret keys referenced by `secretKeyRef` across all rendered Deployments. */
  secretKeys: string[];
}

export function assertValidK8sLabel(value: string, flag: string): string {
  if (!K8S_DNS_LABEL.test(value)) {
    throw new Error(`${flag} "${value}" must be a valid Kubernetes name (1-63 lowercase letters, digits, and "-")`);
  }
  return value;
}

export function assertValidK8sSubdomain(value: string, flag: string): string {
  if (value === '' || value.length > 253 || !K8S_SUBDOMAIN.test(value)) {
    throw new Error(`${flag} "${value}" must be a valid Kubernetes resource name (lowercase letters, digits, "-" and ".")`);
  }
  return value;
}

export function assertValidIngressHost(value: string, flag = '--ingress-host'): string {
  if (value === '' || value.length > 253) {
    throw new Error(`${flag} "${value}" must be a lowercase DNS hostname (optionally prefixed with "*.")`);
  }
  const wildcard = value.startsWith('*.');
  const host = wildcard ? value.slice(2) : value;
  if (!K8S_SUBDOMAIN.test(host) || IPV4_LITERAL.test(host) || (wildcard && !host.includes('.'))) {
    throw new Error(
      wildcard
        ? `${flag} "${value}" must be a valid wildcard DNS hostname with at least two labels after "*." (e.g. *.example.com)`
        : `${flag} "${value}" must be a lowercase DNS hostname (not an IP address)`,
    );
  }
  return value;
}

function assertValidIngressPath(prefix: string, serviceName: string): void {
  if (
    !prefix.startsWith('/') ||
    prefix.includes('//') ||
    /[?#\s\x00-\x1f\x7f]/.test(prefix) ||
    prefix.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error(
      `cannot render Ingress: proxy route "${prefix}" for service "${serviceName}" is not a valid Kubernetes Prefix path (must start with "/" and contain no "//", ".", "..", query, or fragment)`,
    );
  }
}

export function assertValidK8sQuantity(value: string, source = '--pvc-size'): string {
  if (K8S_MILLI_QUANTITY.test(value)) {
    throw new Error(
      `${source}: invalid Kubernetes storage size "${value}" ("m" means millibytes in Kubernetes; use "Mi" or "M" for megabytes)`,
    );
  }
  if (!K8S_STORAGE_QUANTITY.test(value)) {
    throw new Error(`${source}: invalid Kubernetes storage size "${value}" (expected e.g. 500Mi, 1Gi, 10Gi)`);
  }
  return value;
}

function containsK8sUrlPassword(value: string): boolean {
  return urlCredentials(value).length > 0;
}

function resolveInstanceName(config: PortlerConfig, options: RenderK8sProdOptions, warnings: string[]): string {
  if (config.name !== undefined) return k8sName(config.name);
  if (options.releaseName !== undefined) return k8sName(releaseProjectName(options.releaseName));
  const fallback = k8sName(slug(path.basename(config.projectDir)));
  warnings.push(
    `no top-level "name" in portler.yml; using directory name "${fallback}" for immutable Deployment selectors and Ingress naming. Set "name:" in portler.yml to keep them stable across checkouts.`,
  );
  return fallback;
}

function clusterAssignments(
  config: PortlerConfig,
  selectedNames: readonly string[],
  names: ReadonlyMap<string, string>,
  selfLoopback?: string,
): Assignments {
  const assignments = Object.create(null) as Assignments;
  for (const serviceName of selectedNames) {
    const service = config.services[serviceName];
    if (!service || service.port === undefined) continue;
    const dnsName = names.get(serviceName)!;
    const host = selfLoopback === serviceName ? '127.0.0.1' : dnsName;
    assignments[serviceName] = {
      name: serviceName,
      port: service.port,
      desiredPort: service.port,
      host,
      urlHost: host,
      protocol: service.protocol,
      url: `${service.protocol}://${host}:${service.port}`,
      ...(service.docker ? { containerName: dnsName, image: service.docker.image } : {}),
      transport: serviceTransport(service),
    };
  }
  return assignments;
}

type K8sEnvOutcome =
  | { kind: 'literal'; value: string }
  | { kind: 'secret'; optional: boolean };

function classifyEnvKey(
  config: PortlerConfig,
  service: ServiceConfig,
  key: string,
  assignments: Assignments,
  allowExports: boolean,
): K8sEnvOutcome | undefined {
  if (!ENV_KEY.test(key)) {
    throw new Error(`invalid env key "${key}" (keys must start with a letter or "_" and contain only letters, digits, and "_")`);
  }
  if (PORTLER_INTERNAL_ENV_KEYS.has(key)) return undefined;

  if (service.port !== undefined && service.portEnv.includes(key)) {
    return { kind: 'literal', value: String(service.port) };
  }

  const entries = mergeEnvMaps(config.env, service.env);
  const requiredProd = new Set(config.production ? requiredEnvKeys(config, service) : []);
  if (!Object.hasOwn(entries, key) && !requiredProd.has(key)) return undefined;

  const entry = entries[key];
  const explicitSecret = envEntrySecret(entry);
  const secretByPolicy = isSecretEnvKey(key, entry);
  const mustSupply = requiredProd.has(key);
  const requiredFinal = isEnvSpec(entry) && entry.required === true;

  if (mustSupply) return { kind: 'secret', optional: false };

  if (secretByPolicy) {
    const hasHiddenValue =
      entry !== null &&
      (!isEnvSpec(entry) ||
        entry.generate === true ||
        entry.value !== undefined ||
        entry.default !== undefined);
    return { kind: 'secret', optional: !(requiredFinal || hasHiddenValue) };
  }

  if (entry === null) return { kind: 'secret', optional: !requiredFinal };

  const source = envEntrySource(entry);
  if (source === undefined) return { kind: 'secret', optional: !requiredFinal };

  const rawValue = source === 'default'
    ? (isEnvSpec(entry) ? entry.default : entry)
    : (isEnvSpec(entry) ? entry.value : entry);
  if (rawValue === null || rawValue === undefined) {
    return { kind: 'secret', optional: !requiredFinal };
  }

  let readSecret = false;
  const resolveOptions: ResolveOptions = {
    config,
    viewer: 'cluster',
    self: service.name,
    exports: allowExports,
    onSecret: () => {
      readSecret = true;
    },
    exportEnv: allowExports
      ? (exporterName, exportKey) => {
          const exporter = config.services[exporterName];
          if (!exporter) return undefined;
          const outcome = classifyEnvKey(config, exporter, exportKey, assignments, false);
          if (outcome === undefined) return undefined;
          if (outcome.kind === 'secret') return { value: '', secret: true };
          return { value: outcome.value, secret: false };
        }
      : undefined,
  };

  const resolved = resolveEnvValue(rawValue, assignments, resolveOptions);
  if (readSecret) return { kind: 'secret', optional: false };
  if (explicitSecret !== false && containsK8sUrlPassword(resolved)) {
    return { kind: 'secret', optional: false };
  }
  if (requiredFinal && resolved === '') return { kind: 'secret', optional: false };
  return { kind: 'literal', value: resolved };
}

function renderServiceEnv(
  config: PortlerConfig,
  service: ServiceConfig,
  assignments: Assignments,
  secretName: string | undefined,
  neededSecretKeys: Set<string>,
): UnknownMap[] {
  const entries = mergeEnvMaps(config.env, service.env);
  const requiredProd = config.production ? requiredEnvKeys(config, service) : [];
  const keys = new Set<string>([
    ...Object.keys(entries),
    ...requiredProd,
    ...(service.port !== undefined ? service.portEnv : []),
  ]);

  const output: UnknownMap[] = [];
  for (const key of [...keys].sort(compareCodePoint)) {
    const outcome = classifyEnvKey(config, service, key, assignments, true);
    if (outcome === undefined) continue;
    if (outcome.kind === 'literal') {
      output.push({ name: key, value: escapeK8sExpansion(outcome.value) });
    } else {
      neededSecretKeys.add(key);
      output.push({
        name: key,
        valueFrom: {
          secretKeyRef: {
            name: secretName ?? '',
            key,
            ...(outcome.optional ? { optional: true } : {}),
          },
        },
      });
    }
  }
  return output;
}

function normalizeMountPath(rawPath: string): string {
  return path.posix.normalize(rawPath).replace(/(.)\/+$/, '$1');
}

function parseMountTarget(entry: string, serviceName: string): { mountPath: string; readOnly: boolean } {
  const parts = entry.split(':');
  const mountPath = parts[1];
  if (!mountPath || !mountPath.startsWith('/')) {
    throw new Error(`service "${serviceName}": volume "${entry}" must specify an absolute container mount path`);
  }
  const opts = parts.slice(2).join(':').split(',').map((opt) => opt.trim());
  return { mountPath: normalizeMountPath(mountPath), readOnly: opts.includes('ro') };
}

function firstDockerVolumeMountPath(dockerVolumes: readonly string[]): string | undefined {
  for (const volume of dockerVolumes) {
    const colonIndex = volume.indexOf(':');
    if (colonIndex === -1) {
      if (volume.startsWith('/')) return normalizeMountPath(volume);
      continue;
    }
    const mountPath = volume.split(':')[1];
    if (mountPath && mountPath.startsWith('/')) return normalizeMountPath(mountPath);
  }
  return undefined;
}

function isBindMountSource(source: string): boolean {
  return (
    source.startsWith('.') ||
    source.startsWith('/') ||
    source.startsWith('~') ||
    source.includes('/') ||
    source.includes('\\')
  );
}

function managedPvcName(logicalKey: string): string {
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

function legacyPvcName(serviceK8sName: string): string {
  return managedPvcName(`${serviceK8sName}-data`);
}

function normalizePvcSizesMap(raw: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const normalized = Object.create(null) as Record<string, string>;
  if (!raw) return normalized;
  for (const [key, size] of Object.entries(raw)) {
    const normKey = normalizePvcSizeKey(key);
    if (Object.hasOwn(normalized, normKey)) {
      throw new Error(`--pvc-size given twice for volume "${normKey}"`);
    }
    normalized[normKey] = size;
  }
  return normalized;
}

interface PvcRegistration {
  label: string;
  service: string;
}

// Register all managed `@name` and legacy `k8s.volume` claims across the whole config so
// ReadWriteOnce ownership and PVC name collisions fail closed even on partial renders.
function collectAppPvcRegistry(
  config: PortlerConfig,
  allNames: ReadonlyMap<string, string>,
): Map<string, PvcRegistration> {
  const managedOwners = new Map<string, string>();
  const pvcRegistry = new Map<string, PvcRegistration>();

  for (const [serviceName, service] of Object.entries(config.services)) {
    const serviceK8sName = allNames.get(serviceName)!;
    const dockerVolumes = service.docker?.volumes ?? [];
    let hasManaged = false;

    for (const entry of dockerVolumes) {
      const rawManaged = managedVolumeName(entry);
      if (rawManaged === undefined) continue;
      hasManaged = true;
      const normalized = normalizeVolumeToken(rawManaged, `services.${serviceName} volume name`);
      const priorOwner = managedOwners.get(normalized);
      if (priorOwner !== undefined && priorOwner !== serviceName) {
        throw new Error(
          `managed volume "@${rawManaged}" is mounted by both "${priorOwner}" and "${serviceName}"; ReadWriteOnce PVCs cannot be safely shared across Deployments`,
        );
      }
      managedOwners.set(normalized, serviceName);

      const logicalKey = config.volumeSet ? `${normalized}--${config.volumeSet}` : normalized;
      const pvcName = managedPvcName(logicalKey);
      const label = `managed volume "${logicalKey}"`;
      const prior = pvcRegistry.get(pvcName);
      if (prior !== undefined && !(prior.label === label && prior.service === serviceName)) {
        throw new Error(
          `${prior.label} (service "${prior.service}") and ${label} (service "${serviceName}") both map to PVC name "${pvcName}"; rename one`,
        );
      }
      pvcRegistry.set(pvcName, { label, service: serviceName });
    }

    if (!hasManaged && service.k8s?.volume) {
      const pvcName = legacyPvcName(serviceK8sName);
      const label = `k8s.volume on service "${serviceName}"`;
      const prior = pvcRegistry.get(pvcName);
      if (prior !== undefined) {
        throw new Error(
          `${prior.label} (service "${prior.service}") and ${label} both map to PVC name "${pvcName}"; rename one`,
        );
      }
      pvcRegistry.set(pvcName, { label, service: serviceName });
    }
  }

  return pvcRegistry;
}

interface ServiceStoragePlan {
  pvcs: K8sManifest[];
  volumes: UnknownMap[];
  volumeMounts: UnknownMap[];
  hasPvc: boolean;
}

function planServiceStorage(
  config: PortlerConfig,
  service: ServiceConfig,
  serviceK8sName: string,
  instanceName: string,
  options: RenderK8sProdOptions,
  pvcSizes: Readonly<Record<string, string>>,
  pvcRegistry: ReadonlyMap<string, PvcRegistration>,
  externalClaims: Set<string>,
  usedPvcSizeKeys: Set<string>,
  warnings: string[],
): ServiceStoragePlan {
  const pvcs: K8sManifest[] = [];
  const volumes: UnknownMap[] = [];
  const volumeMounts: UnknownMap[] = [];

  const dockerVolumes = service.docker?.volumes ?? [];
  const uniqueManagedNames = new Set<string>();
  for (const entry of dockerVolumes) {
    const rawManaged = managedVolumeName(entry);
    if (rawManaged !== undefined) {
      uniqueManagedNames.add(normalizeVolumeToken(rawManaged, `services.${service.name} volume name`));
    }
  }

  if (uniqueManagedNames.size > 0 && service.k8s?.volume?.mountPath !== undefined) {
    warnings.push(
      `service "${service.name}": k8s.volume.mount_path is ignored because the service declares @name volumes with their own mount paths.`,
    );
  }

  const legacyVolumeMountPath =
    uniqueManagedNames.size === 0 && service.k8s?.volume
      ? (service.k8s.volume.mountPath ? normalizeMountPath(service.k8s.volume.mountPath) : (firstDockerVolumeMountPath(dockerVolumes) ?? '/data'))
      : undefined;
  let replacedByLegacy = false;
  let legacyReadOnly = false;

  const podVolumeByKey = new Map<string, string>();
  const usedPodVolumeNames = new Set<string>();
  const mountedPaths = new Map<string, string>();
  let hasPvc = false;

  const recordMount = (mountPath: string, sourceDesc: string): void => {
    const prior = mountedPaths.get(mountPath);
    if (prior !== undefined) {
      throw new Error(
        `service "${service.name}": both ${prior} and ${sourceDesc} mount at "${mountPath}"; container mount paths must be unique`,
      );
    }
    mountedPaths.set(mountPath, sourceDesc);
  };

  const allocPodVolumeName = (preferred: string): string => {
    const candidate = k8sName(preferred);
    if (!usedPodVolumeNames.has(candidate)) {
      usedPodVolumeNames.add(candidate);
      return candidate;
    }
    for (let suffix = 2; ; suffix += 1) {
      const next = k8sName(`${candidate.slice(0, 58)}-${suffix}`);
      if (!usedPodVolumeNames.has(next)) {
        usedPodVolumeNames.add(next);
        return next;
      }
    }
  };

  const baseLabels = {
    'app.kubernetes.io/instance': instanceName,
    'app.kubernetes.io/part-of': instanceName,
  };

  for (const entry of dockerVolumes) {
    const rawManaged = managedVolumeName(entry);
    if (rawManaged !== undefined) {
      const normalized = normalizeVolumeToken(rawManaged, `services.${service.name} volume name`);
      const logicalKey = config.volumeSet ? `${normalized}--${config.volumeSet}` : normalized;
      const pvcName = managedPvcName(logicalKey);

      let size: string | undefined;
      let sizeSource = `--pvc-size ${normalized}`;
      if (Object.hasOwn(pvcSizes, logicalKey)) {
        size = pvcSizes[logicalKey];
        sizeSource = `--pvc-size ${logicalKey}`;
        usedPvcSizeKeys.add(logicalKey);
      } else if (Object.hasOwn(pvcSizes, normalized)) {
        size = pvcSizes[normalized];
        sizeSource = `--pvc-size ${normalized}`;
        usedPvcSizeKeys.add(normalized);
      } else if (uniqueManagedNames.size === 1 && service.k8s?.volume?.size !== undefined) {
        size = service.k8s.volume.size;
        sizeSource = `services.${service.name}.k8s.volume.size`;
      }

      if (size === undefined) {
        throw new Error(
          `managed volume "@${rawManaged}" on service "${service.name}" needs a PVC size; pass --pvc-size ${normalized}=<size> (for example --pvc-size ${normalized}=1Gi)`,
        );
      }
      assertValidK8sQuantity(size, sizeSource);

      const { mountPath, readOnly } = parseMountTarget(entry, service.name);
      recordMount(mountPath, `volume "@${rawManaged}"`);
      const claimKey = `managed:${pvcName}`;
      let podVolumeName = podVolumeByKey.get(claimKey);
      if (podVolumeName === undefined) {
        podVolumeName = allocPodVolumeName(pvcName);
        podVolumeByKey.set(claimKey, podVolumeName);
        pvcs.push({
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          metadata: {
            name: pvcName,
            ...(options.namespace ? { namespace: options.namespace } : {}),
            labels: baseLabels,
          },
          spec: {
            accessModes: ['ReadWriteOnce'],
            resources: { requests: { storage: size } },
          },
        });
        volumes.push({ name: podVolumeName, persistentVolumeClaim: { claimName: pvcName } });
      }

      // `subPath` isolates the mount from ext4 `lost+found` at the PVC root (required by Postgres <=17 initdb).
      volumeMounts.push({
        name: podVolumeName,
        mountPath,
        subPath: pvcName,
        ...(readOnly ? { readOnly: true } : {}),
      });
      hasPvc = true;
      warnings.push(
        `service "${service.name}": managed volume "@${rawManaged}" mounts an empty PVC in Kubernetes (unlike Docker, files baked into the image at "${mountPath}" are not copied into a new PVC).`,
      );
      continue;
    }

    const colonIndex = entry.indexOf(':');
    if (colonIndex === -1) {
      if (!entry.startsWith('/')) {
        throw new Error(`service "${service.name}": anonymous volume "${entry}" must be an absolute path`);
      }
      const mountPath = normalizeMountPath(entry);
      if (!replacedByLegacy && legacyVolumeMountPath !== undefined && mountPath === legacyVolumeMountPath) {
        replacedByLegacy = true;
        continue;
      }
      recordMount(mountPath, `anonymous volume "${entry}"`);
      const volName = allocPodVolumeName(`empty-${volumeMounts.length + 1}`);
      volumes.push({ name: volName, emptyDir: {} });
      volumeMounts.push({ name: volName, mountPath });
      continue;
    }

    const source = entry.slice(0, colonIndex);
    if (isBindMountSource(source)) {
      throw new Error(
        `service "${service.name}": bind mount "${entry}" cannot be rendered to Kubernetes (hostPath mounts are unsafe and non-portable)`,
      );
    }

    const { mountPath, readOnly } = parseMountTarget(entry, service.name);
    if (!replacedByLegacy && legacyVolumeMountPath !== undefined && mountPath === legacyVolumeMountPath) {
      replacedByLegacy = true;
      legacyReadOnly = readOnly;
      continue;
    }

    const claimName = assertValidK8sSubdomain(source, `services.${service.name} external PVC name`);
    const conflictingPvc = pvcRegistry.get(claimName);
    if (conflictingPvc !== undefined) {
      throw new Error(
        `service "${service.name}": plain volume "${claimName}" collides with ${conflictingPvc.label} (PVC "${claimName}"); rename one or mount the managed volume from one service only`,
      );
    }
    recordMount(mountPath, `volume "${claimName}"`);
    externalClaims.add(claimName);

    const claimKey = `plain:${claimName}`;
    let podVolumeName = podVolumeByKey.get(claimKey);
    if (podVolumeName === undefined) {
      podVolumeName = allocPodVolumeName(`ext-${claimName}`);
      podVolumeByKey.set(claimKey, podVolumeName);
      volumes.push({ name: podVolumeName, persistentVolumeClaim: { claimName } });
    }
    volumeMounts.push({
      name: podVolumeName,
      mountPath,
      ...(readOnly ? { readOnly: true } : {}),
    });
    hasPvc = true;
  }

  // Legacy `k8s.volume` when the service declares no `@name` volumes.
  if (legacyVolumeMountPath !== undefined && service.k8s?.volume) {
    const size = assertValidK8sQuantity(service.k8s.volume.size, `services.${service.name}.k8s.volume.size`);
    const pvcName = legacyPvcName(serviceK8sName);
    recordMount(legacyVolumeMountPath, 'k8s.volume');
    const podVolumeName = allocPodVolumeName('data');
    pvcs.push({
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: pvcName,
        ...(options.namespace ? { namespace: options.namespace } : {}),
        labels: baseLabels,
      },
      spec: {
        accessModes: ['ReadWriteOnce'],
        resources: { requests: { storage: size } },
      },
    });
    volumes.push({ name: podVolumeName, persistentVolumeClaim: { claimName: pvcName } });
    volumeMounts.push({
      name: podVolumeName,
      mountPath: legacyVolumeMountPath,
      subPath: 'data',
      ...(legacyReadOnly ? { readOnly: true } : {}),
    });
    hasPvc = true;
  }

  return { pvcs, volumes, volumeMounts, hasPvc };
}

function resolveProbeTemplate(
  template: string,
  config: PortlerConfig,
  service: ServiceConfig,
  selfAssignments: Assignments,
): { value: string; readSecret: boolean } {
  let readSecret = false;
  // `viewer: 'host'` reads host/urlHost from `selfAssignments`, which maps `self` to 127.0.0.1
  // (preventing readiness probes from deadlocking on an unready Service) and other services to cluster DNS.
  const value = resolveEnvValue(template, selfAssignments, {
    config,
    viewer: 'host',
    self: service.name,
    onSecret: () => {
      readSecret = true;
    },
    exportEnv: (exporterName, exportKey) => {
      const exporter = config.services[exporterName];
      if (!exporter) return undefined;
      const outcome = classifyEnvKey(config, exporter, exportKey, selfAssignments, false);
      if (outcome === undefined) return undefined;
      if (outcome.kind === 'secret') return { value: '', secret: true };
      return { value: outcome.value, secret: false };
    },
  });
  return { value, readSecret };
}

function renderReadinessProbe(
  config: PortlerConfig,
  service: ServiceConfig,
  selectedNames: readonly string[],
  names: ReadonlyMap<string, string>,
  warnings: string[],
): UnknownMap | undefined {
  const healthcheck = service.healthcheck;
  if (!healthcheck || healthcheck.type === 'none') return undefined;

  const periodSeconds = Math.max(MIN_PROBE_PERIOD_SECONDS, Math.ceil(healthcheck.intervalMs / 1_000));
  const timeoutSeconds = Math.min(MAX_PROBE_TIMEOUT_SECONDS, Math.max(1, Math.ceil(healthcheck.timeoutMs / 1_000)));
  const timing = { periodSeconds, timeoutSeconds, failureThreshold: READINESS_FAILURE_THRESHOLD };

  if (healthcheck.type === 'tcp') {
    if (service.port === undefined) return undefined;
    return { tcpSocket: { port: service.port }, ...timing };
  }

  if (healthcheck.type === 'http') {
    if (healthcheck.accept && healthcheck.accept.length > 0) {
      const hasNonStandard = healthcheck.accept.some((status) => status < 200 || status >= 400);
      if (hasNonStandard) {
        warnings.push(
          `service "${service.name}": http healthcheck accepts non-2xx/3xx status (${healthcheck.accept.join(', ')}), which Kubernetes httpGet probes treat as failure; readinessProbe omitted.`,
        );
        return undefined;
      }
      warnings.push(
        `service "${service.name}": Kubernetes httpGet accepts any 2xx/3xx status, not only [${healthcheck.accept.join(', ')}].`,
      );
    }

    if (healthcheck.url) {
      const selfAssignments = clusterAssignments(config, selectedNames, names, service.name);
      const { value: resolvedUrl, readSecret } = resolveProbeTemplate(healthcheck.url, config, service, selfAssignments);
      if (readSecret || containsK8sUrlPassword(resolvedUrl)) {
        warnings.push(
          `service "${service.name}": healthcheck.url contains secret credentials and cannot be written into a readinessProbe; omitted.`,
        );
        return undefined;
      }
      let parsed: URL;
      try {
        parsed = new URL(resolvedUrl);
      } catch {
        warnings.push(`service "${service.name}": healthcheck.url "${resolvedUrl}" could not be parsed; readinessProbe omitted.`);
        return undefined;
      }
      const serviceDns = names.get(service.name)!;
      const isPodLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === serviceDns;
      if (!isPodLocal || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        warnings.push(
          `service "${service.name}": healthcheck.url "${resolvedUrl}" is not a pod-local HTTP(S) URL; readinessProbe omitted.`,
        );
        return undefined;
      }
      const scheme = parsed.protocol === 'https:' ? 'HTTPS' : undefined;
      const port = parsed.port ? Number(parsed.port) : (scheme === 'HTTPS' ? 443 : 80);
      return {
        httpGet: {
          path: `${parsed.pathname}${parsed.search}`,
          port,
          ...(scheme ? { scheme } : {}),
        },
        ...timing,
      };
    }

    if (service.port === undefined) return undefined;
    const scheme = service.protocol === 'https' ? 'HTTPS' : undefined;
    return {
      httpGet: {
        path: '/',
        port: service.port,
        ...(scheme ? { scheme } : {}),
      },
      ...timing,
    };
  }

  // `command` healthcheck.
  const unwrapped = unwrapDockerExec(healthcheck.command ?? '', service);
  if (unwrapped.kind === 'host-only') {
    warnings.push(
      `service "${service.name}": healthcheck.command runs "docker exec" against another target or unsupported flags and cannot run inside the container; readinessProbe omitted.`,
    );
    return undefined;
  }

  const selfAssignments = clusterAssignments(config, selectedNames, names, service.name);
  const { value: resolvedCommand, readSecret } = resolveProbeTemplate(
    unwrapped.kind === 'unwrapped' ? unwrapped.inner : healthcheck.command!,
    config,
    service,
    selfAssignments,
  );
  if (readSecret || containsK8sUrlPassword(resolvedCommand)) {
    warnings.push(
      `service "${service.name}": healthcheck.command references a secret and cannot be written into a readinessProbe; omitted.`,
    );
    return undefined;
  }
  if (unwrapped.kind === 'plain') {
    warnings.push(
      `service "${service.name}": healthcheck.command runs inside the container as a Kubernetes exec readinessProbe; verify it works without host tools.`,
    );
  }
  return {
    exec: { command: ['sh', '-c', escapeK8sExpansion(resolvedCommand)] },
    ...timing,
  };
}

function servicePorts(service: ServiceConfig): UnknownMap[] {
  const protocols = transportProtocols(serviceTransport(service));
  if (protocols.length === 1 && protocols[0] === 'tcp') return [{ port: service.port, targetPort: service.port }];
  return protocols.map((protocol) => ({
    name: protocol,
    port: service.port,
    targetPort: service.port,
    protocol: protocol.toUpperCase(),
  }));
}

function renderIngress(
  config: PortlerConfig,
  selectedNames: readonly string[],
  names: ReadonlyMap<string, string>,
  instanceName: string,
  options: RenderK8sProdOptions,
  warnings: string[],
): K8sManifest | undefined {
  const hosts = options.ingressHosts ?? [];
  if (hosts.length === 0) {
    if (config.proxy) {
      warnings.push('proxy.routes were not rendered into an Ingress; pass --ingress-host <fqdn> to generate one.');
    }
    return undefined;
  }

  if (!config.proxy) {
    throw new Error('--ingress-host requires a proxy: block with routes in portler.yml');
  }

  const selectedSet = new Set(selectedNames);
  const missingTargets = [...new Set(config.proxy.routes.map((route) => route.service).filter((svc) => !selectedSet.has(svc)))];
  if (missingTargets.length > 0) {
    throw new Error(
      `cannot render Ingress: proxy.routes targets service(s) ${missingTargets.join(', ')} omitted from this render (omitted prefixes could fall through to "/"). Render all routed services together.`,
    );
  }

  if (config.proxy.trustedProxies.length > 0) {
    warnings.push('proxy.trusted_proxies cannot be enforced by a generic Kubernetes Ingress; configure forwarded-header trust on your ingress controller.');
  }
  if (config.proxy.allowedHosts.length > 0) {
    const allowed = new Set(config.proxy.allowedHosts.map((host) => host.toLowerCase()));
    const unlisted = hosts.filter((host) => !allowed.has(host.toLowerCase()));
    if (unlisted.length > 0) {
      warnings.push(`--ingress-host ${unlisted.join(', ')} is not listed in proxy.allowed_hosts (${config.proxy.allowedHosts.join(', ')}).`);
    }
  }

  const paths = config.proxy.routes.map((route) => {
    assertValidIngressPath(route.prefix, route.service);
    const target = config.services[route.service]!;
    const protocols = transportProtocols(serviceTransport(target));
    const backendPort = protocols.length > 1 ? { name: 'tcp' } : { number: target.port };
    return {
      path: route.prefix,
      pathType: 'Prefix',
      backend: {
        service: {
          name: names.get(route.service)!,
          port: backendPort,
        },
      },
    };
  });

  const spec: UnknownMap = {
    ...(options.ingressClass ? { ingressClassName: options.ingressClass } : {}),
    ...(options.tlsSecret ? { tls: [{ hosts: [...hosts], secretName: options.tlsSecret }] } : {}),
    rules: hosts.map((host) => ({
      host,
      http: { paths },
    })),
  };

  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: {
      name: instanceName,
      ...(options.namespace ? { namespace: options.namespace } : {}),
      labels: {
        'app.kubernetes.io/instance': instanceName,
        'app.kubernetes.io/part-of': instanceName,
      },
    },
    spec,
  };
}

/**
 * Ingress only: from this instance's pods to the service's port, from anywhere when the Ingress routes to it (the
 * controller's pods have no common label), and none without a port. Egress stays open.
 */
function networkPolicyManifest(
  service: ServiceConfig,
  name: string,
  instanceName: string,
  options: RenderK8sProdOptions,
  routed: boolean,
): K8sManifest {
  const ports = service.port === undefined
    ? []
    : transportProtocols(serviceTransport(service)).map((protocol) => ({ protocol: protocol.toUpperCase(), port: service.port }));
  // The Ingress forwards HTTP, so only the TCP port is open to everyone.
  const open = routed ? ports.filter((port) => port.protocol === 'TCP') : [];
  const instanceOnly = ports.filter((port) => !open.includes(port));
  const from = [{ podSelector: { matchLabels: { 'app.kubernetes.io/instance': instanceName } } }];
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name,
      ...(options.namespace ? { namespace: options.namespace } : {}),
      labels: { app: name, 'app.kubernetes.io/name': name, 'app.kubernetes.io/instance': instanceName, 'app.kubernetes.io/part-of': instanceName },
    },
    spec: {
      podSelector: { matchLabels: { app: name, 'app.kubernetes.io/instance': instanceName } },
      policyTypes: ['Ingress'],
      ingress: [...(open.length > 0 ? [{ ports: open }] : []), ...(instanceOnly.length > 0 ? [{ from, ports: instanceOnly }] : [])],
    },
  };
}

/**
 * Renders a production/release `PortlerConfig` into a plain, deterministic multi-document Kubernetes YAML stream.
 * Reads no host env, `.env` files, or `~/.portler/secrets/`, writes no `.portler/` state, and emits no Namespace or Secret objects.
 */
export function renderK8sProd(
  config: PortlerConfig,
  selectedNames: readonly string[],
  options: RenderK8sProdOptions = {},
): RenderedK8sProd {
  if (options.namespace !== undefined) assertValidK8sLabel(options.namespace, '--namespace');
  if (options.secretName !== undefined) assertValidK8sSubdomain(options.secretName, '--secret');
  if (options.ingressClass !== undefined) assertValidK8sSubdomain(options.ingressClass, '--ingress-class');
  if (options.tlsSecret !== undefined) assertValidK8sSubdomain(options.tlsSecret, '--tls-secret');
  for (const host of options.ingressHosts ?? []) assertValidIngressHost(host);
  for (const pullSecret of options.imagePullSecrets ?? []) assertValidK8sSubdomain(pullSecret, '--image-pull-secret');

  if ((options.ingressClass !== undefined || options.tlsSecret !== undefined) && (options.ingressHosts?.length ?? 0) === 0) {
    throw new Error('--ingress-class and --tls-secret require --ingress-host');
  }

  const pvcSizes = normalizePvcSizesMap(options.pvcSizes);
  for (const serviceName of Object.keys(options.podSettings ?? {})) {
    if (!selectedNames.includes(serviceName)) {
      throw new Error(`--requests, --limits, --run-as-user, --restricted and --no-restricted name service "${serviceName}", which this render has no Deployment for`);
    }
  }

  // Validate sanitized names across the whole project so a later partial render cannot collide.
  const allNames = k8sServiceNames(Object.keys(config.services));
  const names = new Map(selectedNames.map((name) => [name, allNames.get(name)!]));
  for (const serviceName of selectedNames) {
    const service = config.services[serviceName];
    const k8sServiceName = names.get(serviceName)!;
    if (service?.port !== undefined && !K8S_RFC1035_LABEL.test(k8sServiceName)) {
      throw new Error(
        `service "${serviceName}" maps to Kubernetes Service name "${k8sServiceName}", which must start with a lowercase letter (RFC 1035 label); rename the service`,
      );
    }
  }

  const pvcRegistry = collectAppPvcRegistry(config, allNames);
  const warnings: string[] = [];
  const instanceName = resolveInstanceName(config, options, warnings);

  if ((config.setup?.length ?? 0) > 0) {
    const count = config.setup!.length;
    warnings.push(
      `top-level setup has ${count} ${count === 1 ? 'step' : 'steps'} that Kubernetes manifests cannot run; omitted (bake build steps into the image or run migrations as a Job).`,
    );
  }

  const assignments = clusterAssignments(config, selectedNames, names);
  const selectedSet = new Set(selectedNames);
  const externalClaims = new Set<string>();
  const usedPvcSizeKeys = new Set<string>();
  const neededSecretKeys = new Set<string>();
  const documents: K8sManifest[] = [];
  let hasDependsOn = false;

  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    const docker = service.docker;
    if (!docker) {
      throw new Error(`service "${serviceName}" has no container config for Kubernetes`);
    }

    if ((service.setup?.length ?? 0) > 0) {
      const count = service.setup!.length;
      warnings.push(
        `service "${serviceName}" has ${count} setup ${count === 1 ? 'step' : 'steps'} that Kubernetes manifests cannot run; omitted (bake build steps into the image or run migrations as a Job).`,
      );
    }

    if (service.dependsOn.some((dep) => selectedSet.has(dep.service))) hasDependsOn = true;

    const serviceK8sName = names.get(serviceName)!;
    const storage = planServiceStorage(
      config,
      service,
      serviceK8sName,
      instanceName,
      options,
      pvcSizes,
      pvcRegistry,
      externalClaims,
      usedPvcSizeKeys,
      warnings,
    );

    const replicas = service.k8s?.replicas ?? 1;
    if (storage.hasPvc && replicas > 1) {
      throw new Error(
        `service "${serviceName}" mounts a ReadWriteOnce PVC and cannot run with replicas=${replicas}; set services.${serviceName}.k8s.replicas to 1`,
      );
    }

    const env = renderServiceEnv(config, service, assignments, options.secretName, neededSecretKeys);
    const readinessProbe = renderReadinessProbe(config, service, selectedNames, names, warnings);

    const container: UnknownMap = {
      name: serviceK8sName,
      image: docker.image,
    };
    if (docker.command !== undefined) {
      // `args` replaces CMD while preserving the image's ENTRYPOINT (matching `docker run` and Compose `command:`).
      container.args = ['sh', '-lc', escapeK8sExpansion(docker.command)];
    }
    if (service.port !== undefined) {
      const protocols = transportProtocols(serviceTransport(service));
      container.ports = protocols.map((protocol) =>
        protocol === 'tcp' && protocols.length === 1
          ? { containerPort: service.port }
          : { name: protocol, containerPort: service.port, protocol: protocol.toUpperCase() },
      );
    }
    if (env.length > 0) container.env = env;
    if (readinessProbe) container.readinessProbe = readinessProbe;
    if (storage.volumeMounts.length > 0) container.volumeMounts = storage.volumeMounts;

    const podSpec: UnknownMap = {
      enableServiceLinks: false,
      automountServiceAccountToken: false,
      ...(options.imagePullSecrets?.length ? { imagePullSecrets: options.imagePullSecrets.map((name) => ({ name })) } : {}),
      containers: [container],
      ...(storage.volumes.length > 0 ? { volumes: storage.volumes } : {}),
    };
    applyPodSettings(service, podSpec, container, options.podSettings?.[serviceName]);

    const labels = {
      app: serviceK8sName,
      'app.kubernetes.io/name': serviceK8sName,
      'app.kubernetes.io/instance': instanceName,
      'app.kubernetes.io/part-of': instanceName,
    };
    const selectorLabels = {
      app: serviceK8sName,
      'app.kubernetes.io/instance': instanceName,
    };

    documents.push(...storage.pvcs);
    documents.push({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        name: serviceK8sName,
        ...(options.namespace ? { namespace: options.namespace } : {}),
        labels,
      },
      spec: {
        replicas,
        ...(storage.hasPvc ? { strategy: { type: 'Recreate' } } : {}),
        selector: { matchLabels: selectorLabels },
        template: {
          metadata: { labels },
          spec: podSpec,
        },
      },
    });

    if (service.port !== undefined) {
      documents.push({
        apiVersion: 'v1',
        kind: 'Service',
        metadata: {
          name: serviceK8sName,
          ...(options.namespace ? { namespace: options.namespace } : {}),
          labels,
        },
        spec: {
          selector: selectorLabels,
          ports: servicePorts(service),
        },
      });
    }
  }

  for (const key of Object.keys(pvcSizes)) {
    if (!usedPvcSizeKeys.has(key)) {
      throw new Error(`--pvc-size: "${key}" does not match any @name volume of the rendered services`);
    }
  }

  for (const claimName of [...externalClaims].sort(compareCodePoint)) {
    warnings.push(
      `plain volume "${claimName}" references an existing PersistentVolumeClaim (not created by Portler); ensure PVC "${claimName}" exists in the target namespace.`,
    );
  }

  const secretKeys = [...neededSecretKeys].sort(compareCodePoint);
  if (secretKeys.length > 0 && options.secretName === undefined) {
    throw new Error(
      `these environment keys must come from a Kubernetes Secret (${secretKeys.join(', ')}); pass --secret <name> naming an existing Secret in the target namespace`,
    );
  }

  if (hasDependsOn) {
    warnings.push('depends_on has no Kubernetes equivalent; pods start concurrently and should retry until dependencies are ready.');
  }

  const ingress = renderIngress(config, selectedNames, names, instanceName, options, warnings);
  if (ingress) documents.push(ingress);
  if (options.networkPolicy) {
    const routed = new Set(ingress ? config.proxy!.routes.map((route) => route.service) : []);
    for (const serviceName of selectedNames) {
      documents.push(networkPolicyManifest(config.services[serviceName]!, names.get(serviceName)!, instanceName, options, routed.has(serviceName)));
    }
  }

  return {
    yaml: formatYamlDocuments(documents),
    documents,
    warnings,
    secretKeys,
  };
}
