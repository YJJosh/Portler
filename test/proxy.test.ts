import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { followAssignments, hostnameOf, isAllowedHost, isProxyServerOptions, matchRoute, startProxyServer } from '../src/proxy/server.ts';
import type { ProxyServerOptions, ProxyTarget } from '../src/proxy/server.ts';

describe('hostnameOf', () => {
  it('strips the port', () => {
    assert.equal(hostnameOf('localhost:52001'), 'localhost');
    assert.equal(hostnameOf('example.com'), 'example.com');
  });

  it('handles bracketed IPv6 literals', () => {
    assert.equal(hostnameOf('[::1]:52001'), '[::1]');
    assert.equal(hostnameOf('[::1]'), '[::1]');
  });

  it('lowercases and trims', () => {
    assert.equal(hostnameOf('  LocalHost:80 '), 'localhost');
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

  it('BLOCKS a DNS-rebinding request carrying an attacker hostname', () => {
    // A rebound attacker.com resolves to 127.0.0.1, but the browser still sends `Host: attacker.com`.
    assert.equal(isAllowedHost('attacker.com', []), false);
    assert.equal(isAllowedHost('attacker.com:52001', ['myapp.test']), false);
    assert.equal(isAllowedHost('evil.localhost.attacker.com', []), false);
  });

  it('does not treat a non-loopback IP as safe', () => {
    assert.equal(isAllowedHost('10.0.0.5', []), false);
    assert.equal(isAllowedHost('192.168.1.10:52001', []), false);
  });

  it('requires a valid 127/8 IP literal rather than a numeric-looking hostname', () => {
    assert.equal(isAllowedHost('127.0.0.999', []), false);
    assert.equal(isAllowedHost('127.0.0.1.999', []), false);
  });

  it('rejects malformed authorities even with an otherwise allowed hostname', () => {
    for (const host of ['localhost:80@evil.example', 'localhost:invalid', 'localhost:99999', 'localhost/path', 'localhost, evil.example', '[::1]extra', 'https://myapp.test']) {
      assert.equal(isAllowedHost(host, ['myapp.test']), false, host);
    }
  });

  it('allows a missing Host header (HTTP/1.0 clients, never a browser attack)', () => {
    assert.equal(isAllowedHost(undefined, []), true);
    assert.equal(isAllowedHost('', []), true);
  });
});

describe('isProxyServerOptions', () => {
  const valid: ProxyServerOptions = {
    host: '127.0.0.1',
    port: 52000,
    routes: [{ prefix: '/', service: 'web', host: '127.0.0.1', port: 52001 }],
    allowedHosts: ['localhost'],
    trustedProxies: [],
  };

  it('accepts a complete options object', () => {
    assert.equal(isProxyServerOptions(valid), true);
  });

  it('rejects missing or invalid trust configuration', () => {
    const { trustedProxies: _dropped, ...withoutTrust } = valid;
    assert.equal(isProxyServerOptions(withoutTrust), false);
    assert.equal(isProxyServerOptions({ ...valid, trustedProxies: ['*'] }), false);
  });

  it('rejects options without allowedHosts, so the daemon cannot start unguarded', () => {
    const { allowedHosts: _dropped, ...withoutHosts } = valid;
    assert.equal(isProxyServerOptions(withoutHosts), false);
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
  const servers: Array<http.Server | net.Server> = [];

  after(async () => {
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
  });

  async function startStack(): Promise<number> {
    const upstream = http.createServer((_request, response) => {
      response.statusCode = 200;
      response.end('upstream ok');
    });
    servers.push(upstream);
    const upstreamPort = await new Promise<number>((resolve) => {
      upstream.listen(0, '127.0.0.1', () => resolve((upstream.address() as net.AddressInfo).port));
    });

    const proxy = await startProxyServer({
      host: '127.0.0.1',
      port: 0,
      routes: [{ prefix: '/', service: 'web', host: '127.0.0.1', port: upstreamPort }],
      allowedHosts: ['myapp.test'],
      trustedProxies: [],
    });
    servers.push(proxy);

    return (proxy.address() as net.AddressInfo).port;
  }

  /** Send a request with an explicit Host header, bypassing DNS entirely. */
  function requestWithHost(port: number, hostHeader: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path: '/', method: 'GET', headers: { host: hostHeader } },
        (response) => {
          let body = '';
          response.on('data', (chunk) => {
            body += chunk;
          });
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
        },
      );
      request.on('error', reject);
      request.end();
    });
  }

  it('forwards requests whose Host is a loopback name', async () => {
    const port = await startStack();
    const response = await requestWithHost(port, `localhost:${port}`);

    assert.equal(response.status, 200);
    assert.equal(response.body, 'upstream ok');
  });

  it('forwards requests whose Host is a configured allowed host', async () => {
    const port = await startStack();
    const response = await requestWithHost(port, 'myapp.test');

    assert.equal(response.status, 200);
  });

  it('rejects a rebound request with 403 and never reaches the upstream', async () => {
    const port = await startStack();
    const response = await requestWithHost(port, 'attacker.com');

    assert.equal(response.status, 403);
    assert.ok(!response.body.includes('upstream ok'), 'the upstream response must not leak');
    assert.match(response.body, /DNS-rebinding protection/);
  });

  it('rejects a rebound WebSocket upgrade too', async () => {
    // WebSockets are not covered by the same-origin policy.
    const port = await startStack();

    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          'GET / HTTP/1.1\r\nHost: attacker.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString();
      });
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
      setTimeout(() => socket.destroy(), 1_000);
    });

    assert.match(raw, /^HTTP\/1\.1 403 Forbidden/);
  });
});

describe('proxy forwarding trust boundary (real HTTP and WebSocket upgrades)', () => {
  const servers: http.Server[] = [];
  after(async () => {
    for (const server of servers.reverse()) await new Promise((resolve) => server.close(resolve));
  });

  async function stack(trustedProxies: string[], host = '127.0.0.1'): Promise<number> {
    const upstream = http.createServer((req, res) => res.end(JSON.stringify(req.headers)));
    upstream.on('upgrade', (req, socket) => {
      // Capture the real upgrade head without needing a WebSocket dependency.
      const body = JSON.stringify(req.headers);
      socket.end(`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    });
    servers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const proxy = await startProxyServer({
      host,
      port: 0,
      routes: [{ prefix: '/', service: 'web', host: '127.0.0.1', port: (upstream.address() as net.AddressInfo).port }],
      allowedHosts: ['app.example', 'edge.internal'],
      trustedProxies,
    });
    servers.push(proxy);
    return (proxy.address() as net.AddressInfo).port;
  }

  async function send(port: number, upgrade: boolean, headers: Record<string, string>, host = '127.0.0.1') {
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, host, () => {
        const lines = ['GET / HTTP/1.1', 'Host: edge.internal', `Connection: ${upgrade ? 'Upgrade' : 'close'}`];
        if (upgrade) lines.push('Upgrade: websocket', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13');
        lines.push(...Object.entries(headers).map(([key, value]) => `${key}: ${value}`));
        socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      });
      let data = '';
      socket.setTimeout(3000, () => socket.destroy(new Error('proxy request timed out')));
      socket.on('data', (chunk) => { data += chunk.toString(); });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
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

    it(`${protocol}: a trusted forwarded host cannot bypass a forbidden transport Host`, async () => {
      const port = await stack(['127.0.0.1']);
      const result = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, headers: { ...original, host: 'evil.example', ...(upgrade ? { connection: 'Upgrade', upgrade: 'websocket' } : {}) } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode!));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(result, 403);
    });

    it(`${protocol}: supports an IPv6 exact peer with equivalent spelling`, async () => {
      const port = await stack(['0:0:0:0:0:0:0:1'], '::1');
      const { headers } = await send(port, upgrade, original, '::1');
      assert.equal(headers['x-forwarded-proto'], 'https');
      assert.equal(headers['x-forwarded-for'], '198.51.100.7, 2001:db8::8, ::1');
    });

    it(`${protocol}: recognizes an IPv4-mapped socket peer against an IPv4 allowlist`, async () => {
      const port = await stack(['127.0.0.1'], '::');
      const { headers } = await send(port, upgrade, original);
      assert.equal(headers['x-forwarded-proto'], 'https');
      assert.equal(headers['x-forwarded-for'], '198.51.100.7, 2001:db8::8, ::ffff:127.0.0.1');
    });
  }
});

describe('proxy body framing and broken upstreams', () => {
  const servers: Array<http.Server | net.Server> = [];

  after(async () => {
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
  });

  async function listen(server: http.Server | net.Server): Promise<number> {
    servers.push(server);
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
  }

  async function proxyTo(upstreamPort: number): Promise<number> {
    const proxy = await startProxyServer({
      host: '127.0.0.1',
      port: 0,
      routes: [{ prefix: '/', service: 'web', host: '127.0.0.1', port: upstreamPort }],
      allowedHosts: [],
      trustedProxies: [],
    });
    servers.push(proxy);
    return (proxy.address() as net.AddressInfo).port;
  }

  function raw(port: number, text: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
      let received = '';
      socket.on('data', (chunk) => {
        received += chunk;
      });
      socket.on('end', () => resolve(received));
      socket.on('error', reject);
      socket.setTimeout(3_000, () => socket.destroy(new Error(`timed out; received so far: ${JSON.stringify(received)}`)));
    });
  }

  for (const method of ['DELETE', 'OPTIONS', 'POST']) {
    it(`forwards a chunked ${method} body framed, so it never reads as a second request`, async () => {
      const seen: string[] = [];
      const upstream = http.createServer((request, response) => {
        let body = '';
        request.on('data', (chunk) => {
          body += chunk;
        });
        request.on('end', () => {
          seen.push(`${request.method} ${request.url} ${JSON.stringify(body)}`);
          response.end('ok');
        });
      });
      const port = await proxyTo(await listen(upstream));
      const smuggled = 'GET /admin HTTP/1.1\r\nHost: localhost\r\n\r\n';
      const chunk = smuggled.length.toString(16);
      const reply = await raw(
        port,
        `${method} /items HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
          `${chunk}\r\n${smuggled}\r\n0\r\n\r\n`,
      );

      assert.match(reply, /^HTTP\/1\.1 200/);
      assert.deepEqual(seen, [`${method} /items ${JSON.stringify(smuggled)}`]);
    });
  }

  it('ends the client response when the upstream drops mid-response', async () => {
    const upstream = net.createServer((socket) => {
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
    const waitFor = async (check: () => boolean) => {
      for (let tries = 0; tries < 200 && !check(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    };
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      await writeState('/project', 4100);
      await waitFor(() => routes[0]!.port === 4100);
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
      for (let tries = 0; tries < 200 && routes[0]!.local !== true; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(routes[0]!.local, true);
      // state.json written from a config without `share: false` does not open the route again.
      await writeState({ host: '127.0.0.1', port: 4001, localUrlHost: 'localhost' });
      for (let tries = 0; tries < 200 && routes[0]!.port !== 4001; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(routes[0]!.port, 4001);
      assert.equal(routes[0]!.local, true);
    } finally {
      stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
