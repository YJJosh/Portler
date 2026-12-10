import { IMAGE_UID } from '../constants.ts';
import type { ServiceConfig, UnknownMap } from '../types/index.ts';

/** `k8s.restricted`, by default on for an image Portler builds from `runtime:`, which runs as IMAGE_UID. */
export function isRestricted(service: ServiceConfig): boolean {
  return service.k8s?.restricted ?? service.docker?.fromRuntime === true;
}

function runAsUser(service: ServiceConfig): number | undefined {
  return service.k8s?.runAsUser ?? (service.docker?.fromRuntime && isRestricted(service) ? IMAGE_UID : undefined);
}

/**
 * The pod's securityContext. Restricted follows the Kubernetes Pod Security "restricted" profile; fsGroup makes a
 * mounted volume writable for the user.
 */
export function podSecurityContext(service: ServiceConfig): UnknownMap | undefined {
  const user = runAsUser(service);
  // OnRootMismatch: without it kubelet changes the group of every file on the volume at each pod start.
  const ids = user === undefined ? {} : { runAsUser: user, runAsGroup: user, fsGroup: user, fsGroupChangePolicy: 'OnRootMismatch' };
  if (!isRestricted(service)) {
    if (user !== undefined) return ids;
    // An image built from runtime: still runs as IMAGE_UID by its own USER, so a volume stays writable for it.
    return service.docker?.fromRuntime ? { fsGroup: IMAGE_UID, fsGroupChangePolicy: 'OnRootMismatch' } : undefined;
  }
  return { runAsNonRoot: true, ...ids, seccompProfile: { type: 'RuntimeDefault' } };
}

export function containerSecurityContext(service: ServiceConfig): UnknownMap | undefined {
  if (!isRestricted(service)) return undefined;
  return { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } };
}

/** Sets `resources`, `securityContext` on the container and pod as `k8s:` asks. */
export function applyPodSettings(service: ServiceConfig, podSpec: UnknownMap, container: UnknownMap): void {
  const resources = service.k8s?.resources;
  if (resources && (resources.requests || resources.limits)) container.resources = resources;
  const containerContext = containerSecurityContext(service);
  if (containerContext) container.securityContext = containerContext;
  const podContext = podSecurityContext(service);
  if (podContext) podSpec.securityContext = podContext;
}
