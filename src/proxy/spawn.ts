import { spawn } from 'node:child_process';
import type { ChildProcess, StdioOptions } from 'node:child_process';
import { closeSync } from 'node:fs';
import { PROXY_SERVICE_NAME } from '../constants.ts';
import { startIdentity } from '../process/identity.ts';
import { limitServiceLog, openServiceLog, prefixStream } from '../process/logs.ts';
import { selfCommand } from '../process/self.ts';
import type { Assignments, PidServiceInfo, PortlerConfig, ProxyConfig, ServiceAssignment, ShareSettings } from '../types/index.ts';
import { isWildcardHost } from '../share/tailnet.ts';
import { normalizeIpAddress } from '../util/ip.ts';
import { PROXY_LISTENING, type FollowedState, type ProxyServerOptions } from './server.ts';

// A proxy host that is a shared address, or every address, already listens there: a second bind would fail.
function shareListeners(share: ShareSettings, host: string): Pick<ProxyServerOptions, 'shareAddresses' | 'sharedAddresses' | 'tailnetOnly'> {
  const normalized = normalizeIpAddress(host.replace(/^\[|\]$/g, ''));
  return {
    shareAddresses: isWildcardHost(host) ? [] : share.addresses.filter((address) => address !== normalized),
    sharedAddresses: share.addresses,
    tailnetOnly: share.tailnetOnly,
  };
}

export function buildProxyServerOptions(
  proxy: ProxyConfig,
  assignments: Assignments,
  share?: ShareSettings,
  follow?: FollowedState,
): ProxyServerOptions {
  const assignment = assignments[PROXY_SERVICE_NAME];
  if (!assignment) throw new Error('proxy has no assigned port');

  return {
    host: assignment.host,
    port: assignment.port,
    routes: proxy.routes.map((route) => {
      const target = assignments[route.service];
      if (!target) throw new Error(`proxy route "${route.prefix}" targets service "${route.service}" with no assigned port`);
      const local = share !== undefined && target.localUrlHost === undefined;
      return { prefix: route.prefix, service: route.service, host: target.host, port: target.port, ...(local ? { local: true as const } : {}) };
    }),
    // url_host is the name Portler prints; other non-loopback names need proxy.allowed_hosts.
    allowedHosts: [assignment.urlHost, ...(assignment.localUrlHost ? [assignment.localUrlHost] : []), ...(share?.hostNames ?? []), ...proxy.allowedHosts],
    trustedProxies: proxy.trustedProxies,
    ...(share ? shareListeners(share, assignment.host) : {}),
    ...(follow ? { follow } : {}),
  };
}

/** Streams prefixed logs (`attachLogs`) or writes `logFilePath`, as spawnService does. */
export function spawnProxy(
  proxy: ProxyConfig,
  assignments: Assignments,
  attachLogs: boolean,
  share?: ShareSettings,
  follow?: FollowedState,
  logFilePath?: string,
): ChildProcess {
  const options = { ...buildProxyServerOptions(proxy, assignments, share, follow), ...(attachLogs ? {} : { detached: true }) };
  const self = selfCommand('__proxy', [JSON.stringify(options)]);
  const logFd = !attachLogs && logFilePath ? openServiceLog(logFilePath) : undefined;
  // The IPC channel carries one message, PROXY_LISTENING; see proxyListening.
  const stdio: StdioOptions = attachLogs ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', logFd ?? 'ignore', logFd ?? 'ignore', 'ipc'];
  // Its own process group, so stopServices can signal -pid, in foreground mode too (see spawnService).
  const child = spawn(self.file, self.args, { detached: true, stdio });
  if (logFd !== undefined) {
    if (child.pid !== undefined) limitServiceLog(child.pid, logFilePath!, logFd);
    closeSync(logFd);
  }

  if (attachLogs) {
    if (child.stdout) prefixStream(PROXY_SERVICE_NAME, child.stdout, process.stdout);
    if (child.stderr) prefixStream(PROXY_SERVICE_NAME, child.stderr, process.stderr);
  }

  child.on('error', (error) => {
    process.stderr.write(`[${PROXY_SERVICE_NAME}] failed to start: ${error.message}\n`);
  });

  process.stdout.write(`[portler] ${PROXY_SERVICE_NAME}: ${assignments[PROXY_SERVICE_NAME]!.url} (pid ${child.pid ?? 'unknown'})\n`);

  return child;
}

const PROXY_LISTEN_TIMEOUT_MS = 30_000;

/**
 * Resolves once the proxy has bound every listener, then closes the IPC channel. A TCP probe alone would pass on
 * another process that took the port first. Call it right after the spawn. Rejects when the proxy exits first, after
 * 30 s without the message, or with `signal`'s reason.
 */
export function proxyListening(child: ChildProcess, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown): void => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onExit);
      child.off('disconnect', onExit);
      signal?.removeEventListener('abort', onAbort);
      if (child.connected) child.disconnect();
      if (error === undefined) resolve();
      else reject(error);
    };
    const onMessage = (message: unknown): void => {
      if (message === PROXY_LISTENING) finish();
    };
    const onExit = (): void =>
      finish(new Error('the proxy exited before it could listen; another process may have taken its port meanwhile, so run the command again'));
    const onAbort = (): void => finish(signal!.reason);
    // Referenced: under --detach the child is unref'd, and this keeps `up` alive until the answer or the exit.
    const timer = setTimeout(() => finish(new Error(`the proxy did not start listening within ${PROXY_LISTEN_TIMEOUT_MS / 1000} s`)), PROXY_LISTEN_TIMEOUT_MS);
    child.on('message', onMessage);
    child.once('exit', onExit);
    // A failed spawn, or a channel closed without the message.
    child.once('error', onExit);
    child.once('disconnect', onExit);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export async function proxyPidInfoFor(
  config: PortlerConfig,
  child: ChildProcess,
  assignment: ServiceAssignment,
): Promise<PidServiceInfo> {
  if (child.pid === undefined) throw new Error('proxy did not start with a process id');

  return {
    pid: child.pid,
    command: 'portler proxy',
    cwd: config.projectDir,
    port: assignment.port,
    url: assignment.url,
    ...(config.share ? { share: config.share } : {}),
    ...(await startIdentity(child.pid)),
    startedAt: new Date().toISOString(),
  };
}
