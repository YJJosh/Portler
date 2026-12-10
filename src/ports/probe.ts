import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import { transportProtocols } from './transport.ts';
import type { PortTransport } from '../types/index.ts';

// A process on the IPv6 wildcard also answers ::1, where `localhost` is tried first.
function checkHosts(host: string): string[] {
  if (host === 'localhost') return ['127.0.0.1', '::1', '::'];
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
      const ignoreMissingIpv6 = host === 'localhost' && checkHost !== '127.0.0.1';
      const free =
        protocol === 'tcp'
          ? await isTcpPortFree(port, checkHost, ignoreMissingIpv6)
          : await isUdpPortFree(port, checkHost, ignoreMissingIpv6);
      if (!free) return false;
    }
  }
  return true;
}
