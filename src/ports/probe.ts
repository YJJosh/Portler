import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import { transportProtocols } from './transport.ts';
import type { PortTransport } from '../types/index.ts';

// How a failed probe bind counts: 'strict' as taken; 'missing-ipv6' not when the machine has no IPv6; 'in-use' only
// for EADDRINUSE, as macOS refuses an unprivileged 127.0.0.1 bind below 1024 (EACCES) that it allows on 0.0.0.0.
type ProbeMode = 'strict' | 'missing-ipv6' | 'in-use';

// macOS (BSD sockets) lets 127.0.0.1:P bind while another socket holds 0.0.0.0:P, and the reverse, so an address
// is probed together with its family's wildcard or loopback. A process on the IPv6 wildcard also answers ::1, where
// `localhost` is tried first.
function checkHosts(host: string): Array<[string, ProbeMode]> {
  if (host === 'localhost') return [['127.0.0.1', 'strict'], ['0.0.0.0', 'in-use'], ['::1', 'missing-ipv6'], ['::', 'missing-ipv6']];
  if (host === '0.0.0.0') return [[host, 'strict'], ['127.0.0.1', 'in-use']];
  // A process on `::` usually also takes IPv4 (dual stack), which macOS lets another program share on 0.0.0.0.
  if (host === '::') return [[host, 'strict'], ['::1', 'in-use'], ['0.0.0.0', 'in-use'], ['127.0.0.1', 'in-use']];
  if (net.isIPv4(host)) return [[host, 'strict'], ['0.0.0.0', 'in-use']];
  if (net.isIPv6(host)) return [[host, 'strict'], ['::', 'in-use']];
  return [[host, 'strict']];
}

// The error code that makes a failed probe bind count as taken, or undefined when it does not.
function blockingCode(error: NodeJS.ErrnoException, mode: ProbeMode): string | undefined {
  const code = error.code ?? 'EUNKNOWN';
  if (mode === 'in-use') return code === 'EADDRINUSE' ? code : undefined;
  if (mode === 'missing-ipv6' && (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT')) return undefined;
  return code;
}

function tcpPortBlocker(port: number, host: string, mode: ProbeMode): Promise<string | undefined> {
  return new Promise((resolve) => {
    const server = net.createServer();

    server.unref();
    server.on('error', (error: NodeJS.ErrnoException) => resolve(blockingCode(error, mode)));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(undefined));
    });
  });
}

async function udpPortBlocker(port: number, host: string, mode: ProbeMode): Promise<string | undefined> {
  // The socket family comes from DNS: an IPv6-only hostname on a udp4 socket makes every port look busy.
  let resolved;
  try {
    resolved = await dns.lookup(host);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'ENOTFOUND';
  }
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: resolved.family === 6 ? 'udp6' : 'udp4' });

    socket.unref();
    socket.on('error', (error: NodeJS.ErrnoException) => {
      socket.close();
      resolve(blockingCode(error, mode));
    });
    socket.bind({ port, address: resolved.address, exclusive: true }, () => {
      socket.close(() => resolve(undefined));
    });
  });
}

/** Undefined when `port` is free on `host`, else the error code of the bind that failed (`EADDRINUSE`, `EACCES`, ...). */
export async function portBlocker(port: number, host = '127.0.0.1', transport: PortTransport = 'tcp'): Promise<string | undefined> {
  const hosts = checkHosts(host);
  for (const protocol of transportProtocols(transport)) {
    for (const [checkHost, mode] of hosts) {
      const code = protocol === 'tcp' ? await tcpPortBlocker(port, checkHost, mode) : await udpPortBlocker(port, checkHost, mode);
      if (code !== undefined) return code;
    }
  }
  return undefined;
}

export async function isPortFree(port: number, host = '127.0.0.1', transport: PortTransport = 'tcp'): Promise<boolean> {
  return (await portBlocker(port, host, transport)) === undefined;
}

/** What `hostProblem` returns when DNS did not answer: the name may be right. */
export const LOOKUP_FAILED = 'DNS did not answer';

/** Undefined when this machine can open a port on `host` (on each protocol of `transport`), else why not: an unknown
 * name or an address it lacks. Other bind errors (EACCES, EPERM) are left to the port probes, which name them per port. */
export async function hostProblem(host: string, transport: PortTransport = 'tcp'): Promise<string | undefined> {
  if (host.trim() === '' || host.trim() !== host) return 'it is empty or has spaces around it';
  // As the port probes do: `localhost` is probed on 127.0.0.1, without a DNS lookup.
  const [address] = checkHosts(host)[0]!;
  // Linux refuses it with EINVAL, macOS with EADDRNOTAVAIL.
  if (/^fe80:/i.test(address) && !address.includes('%')) return 'a link-local IPv6 address needs a zone, such as fe80::1%eth0';
  for (const protocol of transportProtocols(transport)) {
    let code: string | undefined;
    try {
      code = protocol === 'tcp' ? await tcpPortBlocker(0, address, 'strict') : await udpPortBlocker(0, address, 'strict');
    } catch {
      return 'it is not a valid address';
    }
    if (code === 'ENOTFOUND' || code === 'EAI_FAIL' || code === 'EAI_NONAME') return 'no such address or name';
    if (code === 'EAI_AGAIN') return LOOKUP_FAILED;
    if (code === 'EADDRNOTAVAIL') return 'no network interface of this machine has it';
    if (code === 'EAFNOSUPPORT') return 'this machine has no IPv6';
    if (code === 'EINVAL') return 'it is not a valid address';
  }
  return undefined;
}
