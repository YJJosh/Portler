import { mergeEnvMaps, normalizeEnvSpecs } from './env-spec.ts';
import { isObject, normalizeEnvObject, optionalNumber, optionalString } from './scalars.ts';
import { generatedDockerConfig } from './runtime.ts';
import type { K8sConfig, K8sResourceAmounts, K8sVolumeConfig, PortlerConfig, ServiceConfig, UnknownMap } from '../types/index.ts';

function normalizeK8sVolume(rawVolume: unknown, pathPrefix: string): K8sVolumeConfig | undefined {
  if (rawVolume === undefined || rawVolume === null) return undefined;

  if (typeof rawVolume === 'string') {
    return { size: rawVolume };
  }

  if (!isObject(rawVolume)) throw new Error(`${pathPrefix}.volume must be a string size or an object`);

  const size = optionalString(rawVolume.size, `${pathPrefix}.volume.size`);
  if (!size) throw new Error(`${pathPrefix}.volume.size is required (e.g. 1Gi)`);

  return {
    size,
    mountPath:
      optionalString(rawVolume.mount_path, `${pathPrefix}.volume.mount_path`) ??
      optionalString(rawVolume.mountPath, `${pathPrefix}.volume.mountPath`),
  };
}

// Not zero: a zero request or limit is refused by Kubernetes (limit) or means nothing (request).
const CPU_QUANTITY = /^(?=[\d.]*[1-9])(?:\d+(?:\.\d+)?|\.\d+)m?$/;
// "m" is milli, so 256m of memory is a quarter of a byte.
const MEMORY_QUANTITY = /^(?=[\d.]*[1-9])(?:\d+(?:\.\d+)?|\.\d+)(?:[kMGTPE]|[KMGTPE]i)?$/;

function normalizeResourceAmounts(raw: unknown, pathPrefix: string): K8sResourceAmounts | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new Error(`${pathPrefix} must be an object with cpu and/or memory`);
  const amounts: K8sResourceAmounts = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'cpu' && key !== 'memory') throw new Error(`${pathPrefix}.${key} is not a known key (cpu, memory)`);
    const text = typeof value === 'number' && value > 0 ? String(value) : value;
    if (typeof text !== 'string' || !(key === 'cpu' ? CPU_QUANTITY : MEMORY_QUANTITY).test(text)) {
      throw new Error(key === 'cpu'
        ? `${pathPrefix}.cpu must be a Kubernetes CPU amount such as 500m or 1, got ${JSON.stringify(value)}`
        : `${pathPrefix}.memory must be a Kubernetes memory amount such as 256Mi or 1Gi, got ${JSON.stringify(value)}`);
    }
    amounts[key] = text;
  }
  return Object.keys(amounts).length > 0 ? amounts : undefined;
}

function normalizeResources(raw: unknown, pathPrefix: string): K8sConfig['resources'] {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new Error(`${pathPrefix} must be an object with requests and/or limits`);
  for (const key of Object.keys(raw)) {
    if (key !== 'requests' && key !== 'limits') throw new Error(`${pathPrefix}.${key} is not a known key (requests, limits)`);
  }
  const requests = normalizeResourceAmounts(raw.requests, `${pathPrefix}.requests`);
  const limits = normalizeResourceAmounts(raw.limits, `${pathPrefix}.limits`);
  return requests || limits ? { ...(requests ? { requests } : {}), ...(limits ? { limits } : {}) } : undefined;
}

/** The service's `k8s:` key, used only by `up k8s`; undefined when absent. */
export function normalizeK8sConfig(rawService: UnknownMap, serviceName: string): K8sConfig | undefined {
  const rawK8s = rawService.k8s;
  if (rawK8s === undefined || rawK8s === null) return undefined;

  const pathPrefix = `services.${serviceName}.k8s`;

  if (rawK8s === true) {
    return { replicas: 1, env: {} };
  }

  if (!isObject(rawK8s)) throw new Error(`${pathPrefix} must be true or an object`);

  const replicas = optionalNumber(rawK8s.replicas, `${pathPrefix}.replicas`) ?? 1;
  // `up k8s` waits for a stable pod and port-forwards to it, which replicas: 0 never gives.
  if (replicas < 1) throw new Error(`${pathPrefix}.replicas must be at least 1`);

  const env = normalizeEnvObject(rawK8s.env ?? rawK8s.environment, `${pathPrefix}.env/environment`);

  if (rawK8s.restricted !== undefined && rawK8s.restricted !== null && typeof rawK8s.restricted !== 'boolean') {
    throw new Error(`${pathPrefix}.restricted must be true or false`);
  }
  const runAsUser = optionalNumber(rawK8s.run_as_user, `${pathPrefix}.run_as_user`);
  // 0 is root, which runAsNonRoot refuses.
  if (runAsUser !== undefined && (runAsUser < 1 || runAsUser > 2_147_483_647)) {
    throw new Error(`${pathPrefix}.run_as_user must be a user id from 1 to 2147483647, got ${runAsUser}`);
  }
  const resources = normalizeResources(rawK8s.resources, `${pathPrefix}.resources`);

  return {
    replicas,
    env: normalizeEnvSpecs(env, `${pathPrefix}.env`),
    volume: normalizeK8sVolume(rawK8s.volume, pathPrefix),
    ...(resources ? { resources } : {}),
    ...(typeof rawK8s.restricted === 'boolean' ? { restricted: rawK8s.restricted } : {}),
    ...(runAsUser === undefined ? {} : { runAsUser }),
  };
}

/** The config for `up k8s` and `k8s render`: container config as in Docker mode, with `k8s.env` on top. */
export function applyK8sMode(config: PortlerConfig): PortlerConfig {
  const services: Record<string, ServiceConfig> = {};

  for (const [serviceName, service] of Object.entries(config.services)) {
    const docker = service.dockerModeOverride ?? service.docker ?? generatedDockerConfig(config, service);
    const k8s: K8sConfig = service.k8s ?? { replicas: 1, env: {} };

    services[serviceName] = {
      ...service,
      docker,
      k8s,
      env: mergeEnvMaps(mergeEnvMaps(service.env, docker?.env), k8s.env),
      // A `command` healthcheck usually shells into a Docker container, which k8s mode does
      // not have; the default TCP check goes through the port-forward.
      healthcheck: service.healthcheck?.type === 'command' ? undefined : service.healthcheck,
    };
  }

  return {
    ...config,
    runMode: 'k8s',
    services,
  };
}
