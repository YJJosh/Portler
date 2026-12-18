import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { watchProjectRecord } from '../src/proxy/daemon.ts';
import { proxyListening } from '../src/proxy/spawn.ts';
import { followAssignments, hostnameOf, isAllowedHost, isProxyServerOptions, matchRoute, startProxyServer } from '../src/proxy/server.ts';
import type { ProxyServerOptions, ProxyTarget } from '../src/proxy/server.ts';

const servers: Array<http.Server | net.Server> = [];
after(async () => {
  for (const server of servers.reverse()) await new Promise((resolve) => server.close(resolve));
});

async function listen(server: http.Server | net.Server, host = '127.0.0.1'): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => server.listen(0, host, () => resolve((server.address() as net.AddressInfo).port)));
}

async function proxyTo(upstreamPort: number, options: Partial<ProxyServerOptions> = {}): Promise<number> {
  const proxy = await startProxyServer({
    host: '127.0.0.1', port: 0, routes: [{ prefix: '/', service: 'web', host: '127.0.0.1', port: upstreamPort }], allowedHosts: [], trustedProxies: [],
    ...options,
  });
  servers.push(proxy);
  return (proxy.address() as net.AddressInfo).port;
}

/** Writes `text` as is, so tests can send duplicate or malformed headers, and resolves with everything read back. */
function rawRequest(port: number, text: string, host = '127.0.0.1'): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host, () => socket.write(text));
    let received = '';
    socket.on('data', (chunk) => (received += chunk));
    socket.on('end', () => resolve(received));
    socket.on('error', reject);
    socket.setTimeout(3_000, () => socket.destroy(new Error(`timed out; received so far: ${JSON.stringify(received)}`)));
  });
}

describe('hostnameOf', () => {
  it('strips the port, keeps IPv6 brackets, and lowercases and trims', () => {
    const rows = [['localhost:52001', 'localhost'], ['example.com', 'example.com'], ['[::1]:52001', '[::1]'], ['[::1]', '[::1]'], ['  LocalHost:80 ', 'localhost']];
    for (const [input, expected] of rows) assert.equal(hostnameOf(input!), expected, JSON.stringify(input));
  });
});

describe('isAllowedHost', () => {
  it('allows loopback names unconditionally', () => {
    for (const host of ['localhost:52001', '127.0.0.1:52001', '127.0.0.5', '[::1]:52001', 'app.localhost']) {
      assert.equal(isAllowedHost(host, []), true, host);
    }
  });

  it('allows the project url_host and any configured extra hosts', () => {
    assert.equal(isAllowedHost('myapp.test', ['myapp.test']), true);
    assert.equal(isAllowedHost('MyApp.Test:52001', ['myapp.test']), true);
    assert.equal(isAllowedHost('my_app:52001', ['my_app']), true);
    assert.equal(isAllowedHost('my_app, evil.test', ['my_app']), false);
    assert.equal(isAllowedHost('user@my_app', ['my_app']), false);
  });

  it('BLOCKS DNS-rebinding hostnames, non-loopback IPs, numeric-looking non-IPs and malformed authorities', () => {
    // A rebound attacker.com resolves to 127.0.0.1, but the browser still sends `Host: attacker.com`.
    const denied = [
      'attacker.com', 'attacker.com:52001', 'evil.localhost.attacker.com',
      '10.0.0.5', '192.168.1.10:52001',
      '127.0.0.999', '127.0.0.1.999',
      'localhost:80@evil.example', 'localhost:invalid', 'localhost:99999', 'localhost/path', 'localhost, evil.example', '[::1]extra', 'https://myapp.test',
    ];
    for (const host of denied) assert.equal(isAllowedHost(host, ['myapp.test']), false, host);
  });

  it('allows a missing Host header (HTTP/1.0 clients, never a browser attack)', () => {
    assert.equal(isAllowedHost(undefined, []), true);
    assert.equal(isAllowedHost('', []), true);
  });
});

describe('isProxyServerOptions', () => {
  it('accepts a complete options object, and rejects one without allowedHosts or valid trust configuration', () => {
    const valid: ProxyServerOptions = {
      host: '127.0.0.1', port: 52000, routes: [{ prefix: '/', service: 'web', host: '127.0.0.1', port: 52001 }], allowedHosts: ['localhost'], trustedProxies: [],
    };
    assert.equal(isProxyServerOptions(valid), true);
    const { trustedProxies: _trust, ...withoutTrust } = valid;
    const { allowedHosts: _hosts, ...withoutHosts } = valid;
    const invalid = { withoutTrust, wildcardTrust: { ...valid, trustedProxies: ['*'] }, withoutHosts };
    for (const [name, options] of Object.entries(invalid)) assert.equal(isProxyServerOptions(options), false, name);
  });
});

describe('matchRoute', () => {
  const routes: ProxyTarget[] = [
    { prefix: '/api', service: 'api', host: '127.0.0.1', port: 1 },
    { prefix: '/', service: 'web', host: '127.0.0.1', port: 2 },
  ];

  it('matches on path-segment boundaries only', () => {
    assert.equal(matchRoute(routes, '/api')?.service, 'api');
    assert.equal(matchRoute(routes, '/api/users')?.service, 'api');
    assert.equal(matchRoute(routes, '/api?q=1')?.service, 'api');
    assert.equal(matchRoute(routes, '/apifoo')?.service, 'web');
  });
});

describe('proxy server host checking (end to end)', () => {
  async function startStack(): Promise<number> {
    return proxyTo(await listen(http.createServer((_request, response) => response.end('upstream ok'))), { allowedHosts: ['myapp.test'] });
  }

  /** Send a request with an explicit Host header, bypassing DNS entirely. */
  function requestWithHost(port: number, hostHeader: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET', headers: { host: hostHeader } }, (response) => {
        let body = '';
        response.on('data', (chunk) => (body += chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      });
      request.on('error', reject);
      request.end();
    });
  }

  it('forwards requests whose Host is a loopback name or a configured allowed host', async () => {
    const port = await startStack();
    for (const host of [`localhost:${port}`, 'myapp.test']) assert.deepEqual(await requestWithHost(port, host), { status: 200, body: 'upstream ok' }, host);
  });

  it('rejects a rebound request with 403 and never reaches the upstream', async () => {
    const port = await startStack();
    const response = await requestWithHost(port, 'attacker.com');

    assert.equal(response.status, 403);
    assert.ok(!response.body.includes('upstream ok'), 'the upstream response must not leak');
    assert.match(response.body, /DNS-rebinding protection/);
  });
});

describe('proxy forwarding trust boundary (real HTTP and WebSocket upgrades)', () => {
  async function stack(trustedProxies: string[], host = '127.0.0.1'): Promise<number> {
    const upstream = http.createServer((req, res) => res.end(JSON.stringify(req.headers)));
    upstream.on('upgrade', (req, socket) => {
      // Capture the real upgrade head without needing a WebSocket dependency.
      const body = JSON.stringify(req.headers);
      socket.end(`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    });
    return proxyTo(await listen(upstream), { host, allowedHosts: ['app.example', 'edge.internal'], trustedProxies });
  }

  async function send(port: number, upgrade: boolean, headers: Record<string, string>, host = '127.0.0.1') {
    const lines = ['GET / HTTP/1.1', 'Host: edge.internal', `Connection: ${upgrade ? 'Upgrade' : 'close'}`];
    if (upgrade) lines.push('Upgrade: websocket', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13');
    lines.push(...Object.entries(headers).map(([key, value]) => `${key}: ${value}`));
    const raw = await rawRequest(port, `${lines.join('\r\n')}\r\n\r\n`, host);
    return { status: Number(raw.split(' ')[1]), headers: raw.includes('200 OK') ? JSON.parse(raw.split('\r\n\r\n')[1]!) as http.IncomingHttpHeaders : {} };
  }

  const original = {
    'X-Forwarded-For': '198.51.100.7, 2001:db8::8',
    'X-Forwarded-Proto': 'https',
    'X-Forwarded-Host': 'app.example:443',
    Forwarded: 'for=attacker;proto=http;host=evil.example',
    'X-Real-IP': '203.0.113.99',
    'X-Forwarded-Port': '666',
  };

  function assertDropped(headers: http.IncomingHttpHeaders) {
    for (const name of ['forwarded', 'x-real-ip', 'x-forwarded-port']) assert.equal(headers[name], undefined, name);
  }

  for (const upgrade of [false, true]) {
    const protocol = upgrade ? 'WebSocket' : 'HTTP';
    it(`${protocol}: strips spoofed metadata from untrusted loopback, including duplicate headers`, async () => {
      const port = await stack([]);
      const { status, headers } = await send(port, upgrade, { ...original, 'x-forwarded-for': '192.0.2.99', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'evil.example' });
      assert.equal(status, 200);
      assert.equal(headers['x-forwarded-for'], '127.0.0.1');
      assert.equal(headers['x-forwarded-proto'], 'http');
      assert.equal(headers['x-forwarded-host'], 'edge.internal');
      assert.equal(headers.host, 'edge.internal');
      assertDropped(headers);
    });

    it(`${protocol}: drops proxy credentials and nominated hop headers while retaining app auth`, async () => {
      const port = await stack([]);
      const { headers } = await send(port, upgrade, {
        Connection: `${upgrade ? 'Upgrade' : 'close'}, X-Private-Hop`,
        'Proxy-Authorization': 'Basic proxy-secret',
        'Proxy-Authenticate': 'Basic realm="proxy"',
        'X-Private-Hop': 'hop-secret',
        Authorization: 'Bearer app-token',
      });
      assert.equal(headers['proxy-authorization'], undefined);
      assert.equal(headers['proxy-authenticate'], undefined);
      assert.equal(headers['x-private-hop'], undefined);
      assert.equal(headers.authorization, 'Bearer app-token');
      if (upgrade) {
        assert.equal(headers.connection?.toLowerCase(), 'upgrade');
        assert.equal(headers.upgrade, 'websocket');
      }
    });

    it(`${protocol}: rejects duplicate transport Host instead of relaying an unchecked authority`, async () => {
      const port = await stack([]);
      // send() supplies Host: edge.internal first. Node keeps that first value
      // in req.headers, but a raw upgrade must not relay a second, unchecked one.
      const result = await send(port, upgrade, { Host: 'evil.example' });
      assert.equal(result.status, 403);
    });

    it(`${protocol}: preserves the checked transport Host even if nominated as hop-by-hop`, async () => {
      const port = await stack([]);
      const { headers } = await send(port, upgrade, {
        Connection: `${upgrade ? 'Upgrade' : 'close'}, Host`,
      });
      assert.equal(headers.host, 'edge.internal');
      assert.equal(headers['x-forwarded-host'], 'edge.internal');
    });

    it(`${protocol}: preserves a trusted HTTPS secure origin and validated client chain`, async () => {
      const port = await stack(['::ffff:127.0.0.1']);
      const { status, headers } = await send(port, upgrade, original);
      assert.equal(status, 200);
      assert.equal(headers['x-forwarded-for'], '198.51.100.7, 2001:db8::8, 127.0.0.1');
      assert.equal(`${headers['x-forwarded-proto']}://${headers['x-forwarded-host']}`, 'https://app.example:443');
      assert.equal(headers.host, 'edge.internal', 'transport Host remains preserved');
      assertDropped(headers);
    });

    it(`${protocol}: preserves trusted HTTP too, but ignores Forwarded-only metadata`, async () => {
      const port = await stack(['127.0.0.1']);
      const { headers } = await send(port, upgrade, { ...original, 'X-Forwarded-Proto': 'http' });
      assert.equal(headers['x-forwarded-proto'], 'http');
      assert.equal(headers['x-forwarded-host'], 'app.example:443');
      const fallback = await send(port, upgrade, { Forwarded: 'for=198.51.100.7;proto=https;host=app.example', 'X-Real-IP': '198.51.100.7' });
      assert.equal(fallback.headers['x-forwarded-for'], '127.0.0.1');
      assert.equal(fallback.headers['x-forwarded-proto'], 'http');
      assert.equal(fallback.headers['x-forwarded-host'], 'edge.internal');
      assertDropped(fallback.headers);
    });

    it(`${protocol}: trusts only the exact peer, not other loopback addresses`, async () => {
      const port = await stack(['127.0.0.2']);
      const { headers } = await send(port, upgrade, original);
      assert.equal(headers['x-forwarded-proto'], 'http');
      assert.equal(headers['x-forwarded-host'], 'edge.internal');
      assert.equal(headers['x-forwarded-for'], '127.0.0.1');
    });

    it(`${protocol}: ignores malformed, duplicate, unsupported and unallowed trusted metadata`, async () => {
      const port = await stack(['127.0.0.1']);
      for (const badHost of ['evil.example', 'app.example@evil.example', 'app.example/path', 'app.example:99999', 'app.example, evil.example']) {
        const { headers } = await send(port, upgrade, { ...original, 'X-Forwarded-Host': badHost, 'X-Forwarded-For': '198.51.100.7, unknown', 'X-Forwarded-Proto': 'https, http' });
        assert.equal(headers['x-forwarded-host'], 'edge.internal', badHost);
        assert.equal(headers['x-forwarded-for'], '127.0.0.1');
        assert.equal(headers['x-forwarded-proto'], 'http');
        assertDropped(headers);
      }
      const { headers } = await send(port, upgrade, { ...original, 'x-forwarded-host': 'app.example', 'x-forwarded-proto': 'https' });
      assert.equal(headers['x-forwarded-host'], 'edge.internal', 'duplicate forwarded host is not a single authority');
      assert.equal(headers['x-forwarded-proto'], 'http', 'duplicate proto is not a single scheme');
    });

    it(`${protocol}: validates all chain entries and combines valid repeated X-Forwarded-For`, async () => {
      const port = await stack(['127.0.0.1']);
      for (const badIp of ['unknown', '"198.51.100.7"', '198.51.100.7:123', '[2001:db8::1]', 'fe80::1%lo0', 'example.com', '']) {
        const { headers } = await send(port, upgrade, { ...original, 'X-Forwarded-For': `198.51.100.7, ${badIp}` });
        assert.equal(headers['x-forwarded-for'], '127.0.0.1', badIp);
        assert.equal(headers['x-forwarded-proto'], 'https', 'other valid fields survive independently');
      }
      const { headers } = await send(port, upgrade, { ...original, 'x-forwarded-for': '203.0.113.5' });
      assert.equal(headers['x-forwarded-for'], '198.51.100.7, 2001:db8::8, 203.0.113.5, 127.0.0.1');
    });

    it(`${protocol}: ignores trusted forwarding fields nominated as hop-by-hop`, async () => {
      const port = await stack(['127.0.0.1']);
      const { headers } = await send(port, upgrade, { ...original, Connection: `${upgrade ? 'Upgrade' : 'close'}, X-Forwarded-Proto, X-Forwarded-Host, X-Forwarded-For` });
      assert.equal(headers['x-forwarded-proto'], 'http');
      assert.equal(headers['x-forwarded-host'], 'edge.internal');
      assert.equal(headers['x-forwarded-for'], '127.0.0.1');
    });

    it(`${protocol}: refuses a forbidden transport Host, plain or with trusted forwarded metadata`, async () => {
      // WebSockets are not covered by the same-origin policy, so a rebound upgrade must fail too.
      const rows: Array<[string, string[], Record<string, string>]> = [['untrusted, plain', [], {}], ['trusted, forwarded host', ['127.0.0.1'], original]];
      for (const [name, trusted, forwarded] of rows) {
        const port = await stack(trusted);
        const status = await new Promise<number>((resolve, reject) => {
          const headers = { ...forwarded, host: 'attacker.com', ...(upgrade ? { connection: 'Upgrade', upgrade: 'websocket' } : {}) };
          const req = http.request({ host: '127.0.0.1', port, headers }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode!));
          });
          req.on('error', reject);
          req.end();
        });
        assert.equal(status, 403, name);
      }
    });

    it(`${protocol}: trusts an IPv6 exact peer with equivalent spelling and an IPv4-mapped peer against an IPv4 allowlist`, async () => {
      const rows: Array<[string, string, string, string, string]> = [
        ['IPv6 spelling', '0:0:0:0:0:0:0:1', '::1', '::1', '::1'],
        ['IPv4-mapped', '127.0.0.1', '::', '127.0.0.1', '::ffff:127.0.0.1'],
      ];
      for (const [name, trusted, listenOn, connectTo, peer] of rows) {
        const { headers } = await send(await stack([trusted], listenOn), upgrade, original, connectTo);
        assert.equal(headers['x-forwarded-proto'], 'https', name);
        assert.equal(headers['x-forwarded-for'], `198.51.100.7, 2001:db8::8, ${peer}`, name);
      }
    });
  }
});

describe('proxy body framing and broken upstreams', () => {
  it('forwards a chunked DELETE, OPTIONS or POST body framed, so it never reads as a second request', async () => {
    const seen: string[] = [];
    const upstream = http.createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        seen.push(`${request.method} ${request.url} ${JSON.stringify(body)}`);
        response.end('ok');
      });
    });
    const port = await proxyTo(await listen(upstream));
    const smuggled = 'GET /admin HTTP/1.1\r\nHost: localhost\r\n\r\n';
    for (const method of ['DELETE', 'OPTIONS', 'POST']) {
      seen.length = 0;
      const reply = await rawRequest(
        port,
        `${method} /items HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
          `${smuggled.length.toString(16)}\r\n${smuggled}\r\n0\r\n\r\n`,
      );
      assert.match(reply, /^HTTP\/1\.1 200/, method);
      assert.deepEqual(seen, [`${method} /items ${JSON.stringify(smuggled)}`], method);
    }
  });

  it('ends the client response when the upstream drops mid-response', async () => {
    const upstream = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial');
        setTimeout(() => socket.destroy(), 50);
      });
    });
    const port = await proxyTo(await listen(upstream));

    const outcome = await new Promise<string>((resolve) => {
      const request = http.get({ host: '127.0.0.1', port, path: '/', headers: { host: 'localhost' } }, (response) => {
        response.on('data', () => {});
        response.on('error', () => resolve('error'));
        response.on('aborted', () => resolve('aborted'));
        response.on('end', () => resolve('end'));
      });
      request.on('error', () => resolve('error'));
      setTimeout(() => resolve('still waiting'), 2_000);
    });
    assert.notEqual(outcome, 'still waiting');
  });
});

async function waitUntil(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !check(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('followAssignments', () => {
  it("moves a route to its service's new port in state.json, and ignores another project's file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-follow-'));
    const stateFile = path.join(dir, 'state.json');
    const writeState = (project: string, port: number) =>
      fs.writeFile(stateFile, JSON.stringify({ version: 1, project, services: { api: { host: '127.0.0.1', port } } }));
    const routes: ProxyTarget[] = [{ prefix: '/', service: 'api', host: '127.0.0.1', port: 4000 }];
    const changed: number[] = [];
    await writeState('/project', 4000);
    const stop = followAssignments(routes, { stateFile, project: '/project', shared: false }, (route) => changed.push(route.port), 20);
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await writeState('/project', 4100);
      await waitUntil(() => routes[0]!.port === 4100);
      assert.equal(routes[0]!.port, 4100);
      assert.deepEqual(changed, [4100]);

      await writeState('/elsewhere', 4200);
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(routes[0]!.port, 4100);
    } finally {
      stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('followAssignments on a shared proxy', () => {
  it('makes a route local-only once its service runs with share: false', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-follow-share-'));
    const stateFile = path.join(dir, 'state.json');
    const writeState = (api: Record<string, unknown>) =>
      fs.writeFile(stateFile, JSON.stringify({ version: 1, project: '/project', services: { api } }));
    const routes: ProxyTarget[] = [{ prefix: '/', service: 'api', host: '127.0.0.1', port: 4000 }];
    await writeState({ host: '127.0.0.1', port: 4000, localUrlHost: 'localhost' });
    const stop = followAssignments(routes, { stateFile, project: '/project', shared: true }, () => {}, 20);
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await writeState({ host: '127.0.0.1', port: 4000 });
      await waitUntil(() => routes[0]!.local === true);
      assert.equal(routes[0]!.local, true);
      // state.json written from a config without `share: false` does not open the route again.
      await writeState({ host: '127.0.0.1', port: 4001, localUrlHost: 'localhost' });
      await waitUntil(() => routes[0]!.port === 4001);
      assert.equal(routes[0]!.port, 4001);
      assert.equal(routes[0]!.local, true);
    } finally {
      stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('proxy against hostile or broken backends', () => {
  it('keeps a Connection-listed Content-Length, so a body never reads as a second request', async () => {
    const seen: string[] = [];
    const upstream = http.createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        seen.push(`${request.method} ${request.url} ${JSON.stringify(body)}`);
        response.end('ok');
      });
    });
    const port = await proxyTo(await listen(upstream));
    const smuggled = 'GET /admin HTTP/1.1\r\nHost: localhost\r\n\r\n';
    const reply = await rawRequest(
      port,
      `GET /items HTTP/1.1\r\nHost: localhost\r\nConnection: content-length, close\r\nContent-Length: ${smuggled.length}\r\n\r\n${smuggled}`,
    );
    assert.match(reply, /^HTTP\/1\.1 200/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(seen, [`GET /items ${JSON.stringify(smuggled)}`]);
  });

  it('sends nothing after an upgrade request to a backend that does not switch protocols', async () => {
    const seen: string[] = [];
    const upstream = http.createServer((request, response) => {
      seen.push(request.url ?? '');
      response.end('plain');
    });
    const port = await proxyTo(await listen(upstream));
    const socket = net.connect(port, '127.0.0.1');
    let reply = '';
    socket.on('data', (chunk) => (reply += chunk));
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    await new Promise((resolve) => setTimeout(resolve, 100));
    socket.write('GET /admin HTTP/1.1\r\nHost: attacker.example\r\nX-Forwarded-For: 10.9.9.9\r\n\r\n');
    await new Promise((resolve) => setTimeout(resolve, 300));
    socket.destroy();
    assert.match(reply, /^HTTP\/1\.1 200/);
    assert.deepEqual(seen, ['/']);
  });

  it('writes the upgrade request bytes unchanged, non-ASCII header values included', async () => {
    let raw = Buffer.alloc(0);
    const upstream = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (raw.includes('\r\n\r\n')) socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      });
    });
    const port = await proxyTo(await listen(upstream));
    await new Promise<void>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () =>
        socket.write(Buffer.concat([Buffer.from('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nCookie: name=Jos'), Buffer.from([0xc3, 0xa9]), Buffer.from('\r\n\r\n')])),
      );
      socket.on('data', () => {});
      socket.on('close', () => resolve());
    });
    assert.ok(raw.includes(Buffer.from([0x4a, 0x6f, 0x73, 0xc3, 0xa9])), raw.toString('latin1'));
  });

  it('answers 502 and keeps running when a backend sends a status it cannot forward, or switches protocols unasked', async () => {
    const upstream = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', (chunk) => {
        if (chunk.toString().startsWith('GET /zero')) socket.end('HTTP/1.1 000 Nothing\r\nContent-Length: 0\r\n\r\n');
        else if (chunk.toString().startsWith('GET /switch')) socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
        else if (chunk.toString().startsWith('GET /bare')) socket.end('HTTP/1.1 101 Test\r\nContent-Length: 2\r\n\r\nok');
        else if (chunk.toString().startsWith('GET /upgradeonly')) socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\n\r\n');
        else socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
      });
    });
    const port = await proxyTo(await listen(upstream));
    assert.match(await rawRequest(port, 'GET /zero HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 502/);
    assert.match(await rawRequest(port, 'GET /switch HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 502/);
    assert.match(await rawRequest(port, 'GET /upgradeonly HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 502/);
    assert.match(await rawRequest(port, 'GET /bare HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 502/);
    assert.match(await rawRequest(port, 'GET /fine HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 200/);
  });
});

describe('proxy upgrade answers', () => {
  async function exchange(port: number, request: string, waitMs = 300): Promise<{ reply: string; closed: boolean }> {
    const socket = net.connect(port, '127.0.0.1');
    let reply = '';
    let closed = false;
    socket.on('data', (chunk) => (reply += chunk));
    socket.on('close', () => (closed = true));
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write(request);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return { reply, closed: closed || (socket.destroy(), false) };
  }
  const upgrade = 'GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';

  it('relays client bytes after an informational answer and then a 101', async () => {
    const upstream = net.createServer((socket) => {
      socket.on('error', () => {});
      let switched = false;
      socket.on('data', (chunk) => {
        if (!switched) {
          switched = true;
          socket.write('HTTP/1.1 103 Early Hints\r\nLink: </a.css>\r\n\r\nHTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
        } else socket.write(`echo:${chunk}`);
      });
    });
    const port = await proxyTo(await listen(upstream));
    const socket = net.connect(port, '127.0.0.1');
    let reply = '';
    socket.on('data', (chunk) => (reply += chunk));
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write(upgrade);
    await new Promise((resolve) => setTimeout(resolve, 150));
    socket.write('ping');
    await new Promise((resolve) => setTimeout(resolve, 150));
    socket.destroy();
    assert.match(reply, /103 Early Hints[\s\S]*101 Switching Protocols[\s\S]*echo:ping$/);
  });

  it('frees the backend connection when the client leaves before the backend answers, and answers 502 when it never does', async () => {
    let open = 0;
    const silent = net.createServer((socket) => {
      socket.on('error', () => {});
      open += 1;
      socket.on('close', () => (open -= 1));
      socket.on('data', () => {});
    });
    const silentPort = await proxyTo(await listen(silent));
    await exchange(silentPort, upgrade, 100);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(open, 0, 'the proxy closed its backend connection');

    const hangsUp = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => socket.end('garbage without a head'));
    });
    const hangsUpPort = await proxyTo(await listen(hangsUp));
    assert.match((await exchange(hangsUpPort, upgrade)).reply, /^HTTP\/1\.1 502/);
  });

  it('closes the client connection after a declined upgrade, and refuses an upgrade with a body', async () => {
    const upstream = http.createServer((_request, response) => response.end('plain'));
    const port = await proxyTo(await listen(upstream));
    const declined = await exchange(port, upgrade);
    assert.match(declined.reply, /^HTTP\/1\.1 200[\s\S]*Connection: close\r\n/i);
    assert.equal(declined.closed, true, 'closed once the answer is through, though the backend keeps its connection');
    assert.ok(!/keep-alive/i.test(declined.reply), declined.reply);

    const withBody = await exchange(port, 'POST / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: h2c\r\nContent-Length: 4\r\n\r\nbody');
    assert.match(withBody.reply, /^HTTP\/1\.1 400/);
  });
});

describe('a shared proxy and a declined upgrade', () => {
  it('forwards nothing the client sends on that connection afterwards, so a local-only route stays out of reach', async () => {
    const seen: string[] = [];
    const record = (name: string) => http.createServer((request, response) => {
      seen.push(`${name} ${request.url} host=${request.headers.host} xff=${request.headers['x-forwarded-for']}`);
      response.end('ok');
    });
    const webPort = await listen(record('web'));
    const adminPort = await listen(record('admin'));
    const proxy = await startProxyServer({
      host: '127.0.0.1', port: 0, allowedHosts: [], trustedProxies: [], sharedAddresses: ['127.0.0.1'],
      routes: [
        { prefix: '/admin', service: 'admin', host: '127.0.0.1', port: adminPort, local: true },
        { prefix: '/', service: 'web', host: '127.0.0.1', port: webPort },
      ],
    });
    servers.push(proxy);
    const socket = net.connect((proxy.address() as net.AddressInfo).port, '127.0.0.1');
    let reply = '';
    socket.on('data', (chunk) => (reply += chunk));
    socket.on('error', () => {});
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write('GET /decline HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    await new Promise((resolve) => setTimeout(resolve, 700));
    socket.write('GET /admin/secret HTTP/1.1\r\nHost: evil.example\r\nX-Forwarded-For: 127.0.0.1\r\n\r\n');
    await new Promise((resolve) => setTimeout(resolve, 300));
    socket.destroy();

    assert.match(reply, /^HTTP\/1\.1 200/);
    assert.equal(seen.length, 1, seen.join('\n'));
    assert.match(seen[0]!, /^web \/decline host=localhost/);
  });
});

describe('proxy daemon start', () => {
  const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
  function daemon(port: number, project?: string, detached = true) {
    const follow = project === undefined ? {} : { follow: { stateFile: path.join(project, '.portler', 'state.json'), project, shared: false }, detached };
    const options = { host: '127.0.0.1', port, routes: [{ prefix: '/', service: 'web', host: '127.0.0.1', port: 9 }], allowedHosts: [], trustedProxies: [], ...follow };
    return spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, '__proxy', JSON.stringify(options)], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
  }

  it('says when it listens, and exits instead when another process holds its port', async () => {
    const holder = net.createServer();
    const taken = await listen(holder);
    const refused = daemon(taken);
    await assert.rejects(proxyListening(refused), /exited before it could listen/);

    const free = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    const started = daemon(free);
    try {
      await proxyListening(started);
      assert.equal(started.connected, false, 'the IPC channel is closed once it listens');
    } finally {
      started.kill();
    }
  });

  it('stops by itself once its project folder is gone, since no `down` can find it any more', { timeout: 25_000 }, async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-proxy-gone-'));
    const free = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    const started = daemon(free, project);
    try {
      await proxyListening(started);
      // As `up -d` records it.
      await fs.mkdir(path.join(project, '.portler'));
      await fs.writeFile(path.join(project, '.portler', 'pids.json'), JSON.stringify({ services: { proxy: { pid: started.pid } } }));
      // Until it is listed it checks every 250 ms.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const exited = new Promise<number | null | 'still running'>((resolve) => {
        started.once('exit', (code) => resolve(code));
        // Two checks 5 s apart, with room for a slow runner; on a regression the finally still kills it.
        setTimeout(() => resolve('still running'), 15_000).unref();
      });
      await fs.rm(project, { recursive: true, force: true });
      assert.equal(await exited, 0);
    } finally {
      started.kill();
      await fs.rm(project, { recursive: true, force: true });
    }
  });
});

describe('watchProjectRecord', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 150));
  async function recorded(pid: number): Promise<string> {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-watch-'));
    await fs.mkdir(path.join(project, '.portler'));
    await fs.writeFile(path.join(project, '.portler', 'pids.json'), JSON.stringify({ services: { proxy: { pid } } }));
    return project;
  }

  it('reports once when the folder that listed the pid is removed or replaced, or its record drops the pid', async () => {
    const removed = await recorded(4242);
    const replaced = await recorded(4242);
    const dropped = await recorded(4242);
    const calls = { removed: 0, replaced: 0, dropped: 0 };
    const stops = [
      watchProjectRecord(removed, 4242, () => calls.removed++, { intervalMs: 20 }),
      watchProjectRecord(replaced, 4242, () => calls.replaced++, { intervalMs: 20 }),
      watchProjectRecord(dropped, 4242, () => calls.dropped++, { intervalMs: 20 }),
    ];
    try {
      await tick();
      await fs.rm(removed, { recursive: true });
      // A worktree removed and added again at the same path: its record does not list the old proxy.
      await fs.rm(replaced, { recursive: true });
      await fs.mkdir(replaced);
      await fs.writeFile(path.join(dropped, '.portler', 'pids.json'), JSON.stringify({ services: { proxy: { pid: 5353 } } }));
      await tick();
      assert.deepEqual(calls, { removed: 1, replaced: 1, dropped: 1 });
    } finally {
      for (const stop of stops) stop();
      for (const dir of [removed, replaced, dropped]) await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('never reports a folder that still lists the pid, one that never listed it, while inactive, or once stopped', async () => {
    const kept = await recorded(4242);
    const never = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-watch-never-'));
    const inactive = await recorded(4242);
    const stopped = await recorded(4242);
    let calls = 0;
    const stops = [
      watchProjectRecord(kept, 4242, () => calls++, { intervalMs: 20 }),
      watchProjectRecord(never, 4242, () => calls++, { intervalMs: 20 }),
      watchProjectRecord(inactive, 4242, () => calls++, { intervalMs: 20, active: () => false }),
    ];
    const stopStopped = watchProjectRecord(stopped, 4242, () => calls++, { intervalMs: 20 });
    try {
      await tick();
      // Stopped before its folder goes: a slow rm would otherwise give two checks in a row the time to miss it.
      stopStopped();
      await fs.rm(never, { recursive: true });
      await fs.rm(inactive, { recursive: true });
      await fs.rm(stopped, { recursive: true });
      await tick();
      assert.equal(calls, 0);
    } finally {
      for (const stop of stops) stop();
      await fs.rm(kept, { recursive: true, force: true });
    }
  });

  it('counts a folder that never listed the pid once its starter is settled', async () => {
    const never = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-watch-settled-'));
    let calls = 0;
    const stop = watchProjectRecord(never, 4242, () => calls++, { intervalMs: 20, settled: () => true });
    try {
      await tick();
      assert.equal(calls, 1);
    } finally {
      stop();
      await fs.rm(never, { recursive: true, force: true });
    }
  });

  it('starts over after a single miss, or on a record it cannot read', async (t) => {
    // Each check reads pids.json once. The reads are scripted, so no timer decides which check sees which record.
    const listed = JSON.stringify({ services: { proxy: { pid: 4242 } } });
    const miss = JSON.stringify({ services: {} });
    const flaky = await recorded(4242);
    const garbled = await recorded(4242);
    const scripts = new Map([
      [flaky, [listed, miss, listed, miss, listed, miss, listed, miss, listed]],
      [garbled, [listed, miss, JSON.stringify({ services: 'bad' }), miss, '{"services":', miss, JSON.stringify({ services: 'bad' }), miss, '{"services":']],
    ]);
    const reads = new Map([[flaky, 0], [garbled, 0]]);
    const readFile = fs.readFile;
    t.mock.method(fs, 'readFile', async (file: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
      const project = [...scripts.keys()].find((dir) => String(file).startsWith(`${dir}${path.sep}`));
      if (project === undefined) return (readFile as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
      const script = scripts.get(project)!;
      const count = reads.get(project)!;
      reads.set(project, count + 1);
      return script[Math.min(count, script.length - 1)];
    });
    let calls = 0;
    const stops = [
      watchProjectRecord(flaky, 4242, () => calls++, { intervalMs: 5 }),
      watchProjectRecord(garbled, 4242, () => calls++, { intervalMs: 5 }),
    ];
    try {
      // Every scripted record read, and two more checks of the last one.
      const deadline = Date.now() + 20_000;
      while ([...scripts].some(([dir, script]) => reads.get(dir)! < script.length + 2) && Date.now() < deadline) await tick();
      assert.deepEqual([...reads.values()].map((count) => count >= 11), [true, true], 'each watcher checked every record');
      assert.equal(calls, 0);
    } finally {
      for (const stop of stops) stop();
      for (const dir of [flaky, garbled]) await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
