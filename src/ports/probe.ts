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

function freeAfter(error: NodeJS.ErrnoException, mode: ProbeMode): boolean {
  if (mode === 'in-use') return error.code !== 'EADDRINUSE';
  return mode === 'missing-ipv6' && (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT');
}

function isTcpPortFree(port: number, host: string, mode: ProbeMode): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();

    server.unref();
    server.on('error', (error: NodeJS.ErrnoException) => resolve(freeAfter(error, mode)));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

async function isUdpPortFree(port: number, host: string, mode: ProbeMode): Promise<boolean> {
  // The socket family comes from DNS: an IPv6-only hostname on a udp4 socket makes every port look busy.
  let resolved;
  try {
    resolved = await dns.lookup(host);
  } catch {
    return false;
  }
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: resolved.family === 6 ? 'udp6' : 'udp4' });

    socket.unref();
    socket.on('error', (error: NodeJS.ErrnoException) => {
      socket.close();
      resolve(freeAfter(error, mode));
    });
    socket.bind({ port, address: resolved.address, exclusive: true }, () => {
      socket.close(() => resolve(true));
    });
  });
}

export async function isPortFree(port: number, host = '127.0.0.1', transport: PortTransport = 'tcp'): Promise<boolean> {
  const hosts = checkHosts(host);
  for (const protocol of transportProtocols(transport)) {
    for (const [checkHost, mode] of hosts) {
      const free = protocol === 'tcp' ? await isTcpPortFree(port, checkHost, mode) : await isUdpPortFree(port, checkHost, mode);
      if (!free) return false;
    }
  }
  return true;
}
