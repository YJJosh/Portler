import { IMAGE_UID } from '../constants.ts';
import type { ServiceConfig, UnknownMap } from '../types/index.ts';

/** Kubernetes quantities, as written: cpu such as `500m` or `1`, memory such as `256Mi`. */
export interface ResourceAmounts {
  cpu?: string;
  memory?: string;
}

/**
 * What the deployer chose for one service on the `k8s render` command line. These are flags, not `portler.yml` keys:
 * the project file describes how the app runs, and the same file serves a laptop and every cluster.
 */
export interface PodSettings {
  requests?: ResourceAmounts;
  limits?: ResourceAmounts;
  /** The Pod Security "restricted" settings; unset means on for an image built from `runtime:`, off otherwise. */
  restricted?: boolean;
  /** runAsUser, runAsGroup and fsGroup of the pod. */
  runAsUser?: number;
}

// Not zero: a zero request or limit is refused by Kubernetes (limit) or means nothing (request).
const CPU_QUANTITY = /^(?=[\d.]*[1-9])(?:\d+(?:\.\d+)?|\.\d+)m?$/;
// "m" is milli, so 256m of memory is a quarter of a byte.
const MEMORY_QUANTITY = /^(?=[\d.]*[1-9])(?:\d+(?:\.\d+)?|\.\d+)(?:[kMGTPE]|[KMGTPE]i)?$/;

/** `cpu=250m,memory=256Mi`, as `kubectl set resources` takes it. */
export function parseResourceAmounts(text: string, flag: string): ResourceAmounts {
  const amounts: ResourceAmounts = {};
  for (const part of text.split(',')) {
    const separator = part.indexOf('=');
    const key = part.slice(0, separator);
    const value = part.slice(separator + 1);
    if (separator < 0 || (key !== 'cpu' && key !== 'memory')) throw new Error(`${flag} expects cpu=<amount>,memory=<amount>, got "${text}"`);
    if (amounts[key] !== undefined) throw new Error(`${flag} names ${key} twice in "${text}"`);
    if (!(key === 'cpu' ? CPU_QUANTITY : MEMORY_QUANTITY).test(value)) {
      throw new Error(key === 'cpu'
        ? `${flag}: cpu must be a Kubernetes CPU amount such as 500m or 1, got "${value}"`
        : `${flag}: memory must be a Kubernetes memory amount such as 256Mi or 1Gi, got "${value}"`);
    }
    amounts[key] = value;
  }
  return amounts;
}

/** A user id for runAsUser; 0 is root, which runAsNonRoot refuses. */
export function parseRunAsUser(text: string, flag: string): number {
  const user = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!(user >= 1 && user <= 2_147_483_647)) throw new Error(`${flag} must be a user id from 1 to 2147483647, got "${text}"`);
  return user;
}

/** Restricted, by default on for an image Portler builds from `runtime:`, which runs as IMAGE_UID. */
export function isRestricted(service: ServiceConfig, settings: PodSettings = {}): boolean {
  return settings.restricted ?? service.docker?.fromRuntime === true;
}

function runAsUser(service: ServiceConfig, settings: PodSettings): number | undefined {
  return settings.runAsUser ?? (service.docker?.fromRuntime && isRestricted(service, settings) ? IMAGE_UID : undefined);
}

/**
 * The pod's securityContext. Restricted follows the Kubernetes Pod Security "restricted" profile; fsGroup makes a
 * mounted volume writable for the user.
 */
export function podSecurityContext(service: ServiceConfig, settings: PodSettings = {}): UnknownMap | undefined {
  const user = runAsUser(service, settings);
  // OnRootMismatch: without it kubelet changes the group of every file on the volume at each pod start.
  const ids = user === undefined ? {} : { runAsUser: user, runAsGroup: user, fsGroup: user, fsGroupChangePolicy: 'OnRootMismatch' };
  if (!isRestricted(service, settings)) {
    if (user !== undefined) return ids;
    // An image built from runtime: still runs as IMAGE_UID by its own USER, so a volume stays writable for it.
    return service.docker?.fromRuntime ? { fsGroup: IMAGE_UID, fsGroupChangePolicy: 'OnRootMismatch' } : undefined;
  }
  return { runAsNonRoot: true, ...ids, seccompProfile: { type: 'RuntimeDefault' } };
}

export function containerSecurityContext(service: ServiceConfig, settings: PodSettings = {}): UnknownMap | undefined {
  if (!isRestricted(service, settings)) return undefined;
  return { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } };
}

/** Sets `resources` and the container and pod `securityContext`. */
export function applyPodSettings(service: ServiceConfig, podSpec: UnknownMap, container: UnknownMap, settings: PodSettings = {}): void {
  if (settings.requests || settings.limits) {
    container.resources = { ...(settings.requests ? { requests: settings.requests } : {}), ...(settings.limits ? { limits: settings.limits } : {}) };
  }
  const containerContext = containerSecurityContext(service, settings);
  if (containerContext) container.securityContext = containerContext;
  const podContext = podSecurityContext(service, settings);
  if (podContext) podSpec.securityContext = podContext;
}
