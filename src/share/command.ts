import { selfCommand } from '../process/self.ts';
import { sharesPort } from './settings.ts';
import { normalizeIpAddress } from '../util/ip.ts';
import { isWildcardHost } from './tailnet.ts';
import type { EnvMap, PortlerConfig, ServiceAssignment, ServiceConfig } from '../types/index.ts';
import type { ShareForwardSpec } from './forwarder.ts';

/** Undefined when the run is not shared, the service keeps its port local, or it already binds every interface. */
export function shareForwardSpec(
  config: PortlerConfig,
  service: ServiceConfig,
  assignment: ServiceAssignment | undefined,
): ShareForwardSpec | undefined {
  const share = config.share;
  if (!share || !assignment || !sharesPort(service) || isWildcardHost(assignment.host)) return undefined;
  // A service bound to a shared address itself needs no forwarder there.
  const host = normalizeIpAddress(assignment.host.replace(/^\[|\]$/g, ''));
  const addresses = share.addresses.filter((address) => address !== host);
  if (addresses.length === 0) return undefined;
  return { service: service.name, port: assignment.port, upstream: assignment.host, addresses, tailnetOnly: share.tailnetOnly };
}

/** The wrapper's env variable for the service's NODE_OPTIONS, which must not apply to the wrapper's own Node. */
export const SHARE_NODE_OPTIONS_ENV = 'PORTLER_SHARE_NODE_OPTIONS';

/** How to start a shared service: a Portler wrapper that leads the process group, runs `command` in a shell as its
 * child and listens on the shared addresses until the shell exits. Whatever stops the service stops the forwarder. */
export function shareWrapperSpawn(spec: ShareForwardSpec, command: string, env: EnvMap): { file: string; args: string[]; env: EnvMap } {
  const { NODE_OPTIONS: nodeOptions, [SHARE_NODE_OPTIONS_ENV]: _, ...wrapperEnv } = env;
  if (nodeOptions !== undefined) wrapperEnv[SHARE_NODE_OPTIONS_ENV] = nodeOptions;
  return { ...selfCommand('__share', [JSON.stringify(spec), command]), env: wrapperEnv };
}
