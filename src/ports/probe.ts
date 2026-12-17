import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import { transportProtocols } from './transport.ts';
import type { PortTransport } from '../types/index.ts';

// macOS (BSD sockets) lets 127.0.0.1:P bind while another socket holds 0.0.0.0:P, and the reverse, so an address
// is probed together with its family's wildcard or loopback. A process on the IPv6 wildcard also answers ::1, where
// `localhost` is tried first.
function checkHosts(host: string): string[] {
  if (host === 'localhost') return ['127.0.0.1', '0.0.0.0', '::1', '::'];
  if (host === '0.0.0.0') return [host, '127.0.0.1'];
  // A process on `::` usually also takes IPv4 (dual stack), which macOS lets another program share on 0.0.0.0.
  if (host === '::') return [host, '::1', '0.0.0.0', '127.0.0.1'];
  if (net.isIPv4(host)) return [host, '0.0.0.0'];
  if (net.isIPv6(host)) return [host, '::'];
  return [host];
}

function isIpv6Unavailable(error: NodeJS.ErrnoException): boolean {
  return error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT';
}

function isTcpPortFree(port: number, host: string, ignoreMissingIpv6 = false): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();

    server.unref();
    server.on('error', (error: NodeJS.ErrnoException) => resolve(ignoreMissingIpv6 && isIpv6Unavailable(error)));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

async function isUdpPortFree(port: number, host: string, ignoreMissingIpv6 = false): Promise<boolean> {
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
      resolve(ignoreMissingIpv6 && isIpv6Unavailable(error));
    });
    socket.bind({ port, address: resolved.address, exclusive: true }, () => {
      socket.close(() => resolve(true));
    });
  });
}

export async function isPortFree(port: number, host = '127.0.0.1', transport: PortTransport = 'tcp'): Promise<boolean> {
  const hosts = checkHosts(host);
  for (const protocol of transportProtocols(transport)) {
    for (const checkHost of hosts) {
      const ignoreMissingIpv6 = checkHost !== host && net.isIPv6(checkHost);
      const free =
        protocol === 'tcp'
          ? await isTcpPortFree(port, checkHost, ignoreMissingIpv6)
          : await isUdpPortFree(port, checkHost, ignoreMissingIpv6);
      if (!free) return false;
    }
  }
  return true;
}
