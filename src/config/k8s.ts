import { mergeEnvMaps, normalizeEnvSpecs } from './env-spec.ts';
import { withSuppliedNeighbours } from './projects.ts';
import { isObject, normalizeEnvObject, optionalString } from './scalars.ts';
import { generatedDockerConfig } from './runtime.ts';
import { assertKnownKeys } from './keys.ts';
import type { K8sConfig, K8sVolumeConfig, PortlerConfig, ServiceConfig, UnknownMap } from '../types/index.ts';

export const K8S_KEYS = ['env', 'environment', 'volume'];
export const K8S_VOLUME_KEYS = ['mountPath', 'mount_path', 'size'];

function normalizeK8sVolume(rawVolume: unknown, pathPrefix: string): K8sVolumeConfig | undefined {
  if (rawVolume === undefined || rawVolume === null) return undefined;

  if (typeof rawVolume === 'string') {
    return { size: rawVolume };
  }

  if (!isObject(rawVolume)) throw new Error(`${pathPrefix}.volume must be a string size or an object`);
  assertKnownKeys(rawVolume, K8S_VOLUME_KEYS, `${pathPrefix}.volume.`);

  const size = optionalString(rawVolume.size, `${pathPrefix}.volume.size`);
  if (!size) throw new Error(`${pathPrefix}.volume.size is required (e.g. 1Gi)`);

  return {
    size,
    mountPath:
      optionalString(rawVolume.mount_path, `${pathPrefix}.volume.mount_path`) ??
      optionalString(rawVolume.mountPath, `${pathPrefix}.volume.mountPath`),
  };
}

const DEPLOY_FLAGS: Record<string, string> = {
  resources: '--requests/--limits <service>=cpu=…,memory=…',
  restricted: '--restricted/--no-restricted <service>',
  run_as_user: '--run-as-user <service>=<uid>',
};

/** Refuses the settings of the cluster, not of the app, with where they go instead. `source`: the preset that has them. */
export function assertNoClusterKeys(rawK8s: UnknownMap, pathPrefix: string, source = ''): void {
  for (const [key, flag] of Object.entries(DEPLOY_FLAGS)) {
    if (Object.hasOwn(rawK8s, key)) {
      throw new Error(`${pathPrefix}.${key}${source} is not a portler.yml key: it depends on the cluster, so pass ${flag} to "portler k8s render --prod" instead`);
    }
  }
  if (Object.hasOwn(rawK8s, 'replicas')) {
    throw new Error(
      `${pathPrefix}.replicas${source} is not a portler.yml key anymore: the number of copies depends on where the app runs. Remove it, and set the number ` +
        `in the cluster ("kubectl scale deployment/<name> --replicas=2", a HorizontalPodAutoscaler or a kustomize patch) or in the tool that deploys`,
    );
  }
}

/** The service's `k8s:` key, used only by `up k8s`; undefined when absent. */
export function normalizeK8sConfig(rawService: UnknownMap, serviceName: string): K8sConfig | undefined {
  const rawK8s = rawService.k8s;
  if (rawK8s === undefined || rawK8s === null) return undefined;

  const pathPrefix = `services.${serviceName}.k8s`;

  if (rawK8s === true) {
    return { env: {} };
  }

  if (!isObject(rawK8s)) throw new Error(`${pathPrefix} must be true or an object`);
  assertNoClusterKeys(rawK8s, pathPrefix);
  assertKnownKeys(rawK8s, K8S_KEYS, `${pathPrefix}.`);

  const env = normalizeEnvObject(rawK8s.env ?? rawK8s.environment, `${pathPrefix}.env/environment`);

  return {
    env: normalizeEnvSpecs(env, `${pathPrefix}.env`),
    volume: normalizeK8sVolume(rawK8s.volume, pathPrefix),
  };
}

/** The config for `up k8s` and `k8s render`: container config as in Docker mode, with `k8s.env` on top. */
export function applyK8sMode(config: PortlerConfig): PortlerConfig {
  const services: Record<string, ServiceConfig> = {};

  for (const [serviceName, service] of Object.entries(config.services)) {
    const docker = service.dockerModeOverride ?? service.docker ?? generatedDockerConfig(config, service);
    const k8s: K8sConfig = service.k8s ?? { env: {} };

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

  // No pod can reach another project's process on this machine.
  return withSuppliedNeighbours({
    ...config,
    runMode: 'k8s',
    services,
  });
}
