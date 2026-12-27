/** The proxy forwards only to the service `up` recorded, with real processes and a fake docker. */
import './own-global-dir.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { recordedBackends } from '../src/proxy/backends.ts';
import { startProxyServer } from '../src/proxy/server.ts';
import { isPidAlive, readPids, updatePids, writePids } from '../src/process/pids.ts';
import { stopServices } from '../src/process/stop.ts';
import type { PidsFile } from '../src/types/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let project: string;
let bin: string;
let occupant: http.Server | undefined;
/** As `up` recorded them, before a test edits pids.json. */
let started: PidsFile | null;

function portler(...args: string[]): void {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', cli, ...args], {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);
}

beforeEach(async () => {
  started = null;
  project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-backend-')));
  bin = path.join(project, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(project, 'server.cjs'), `
    const server = require('node:http').createServer((req, res) => {
      if (req.url === '/exit') res.end('bye', () => process.exit(0));
      else res.end(process.env.PORTLER_SERVICE_NAME);
    });
    server.on('upgrade', (req, socket) => socket.end('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n'));
    server.listen(Number(process.env.PORT), '127.0.0.1');
  `);
  await fs.writeFile(path.join(project, 'portler.yml'), `
port_range: { start: 27900, end: 27999 }
services:
  api:
    command: exec "${process.execPath}" server.cjs
    port: 3000
    port_env: PORT
  web:
    command: exec "${process.execPath}" server.cjs
    port: 3001
    port_env: PORT
proxy:
  routes:
    /: web
    /api: api
`);
});

afterEach(async () => {
  if (occupant?.listening) await new Promise((resolve) => occupant!.close(resolve));
  occupant = undefined;
  if (started) await writePids(project, started);
  await stopServices(project, undefined, { force: true });
  await fs.rm(project, { recursive: true, force: true });
});

async function up(...args: string[]): Promise<PidsFile> {
  portler('up', '-d', ...args);
  started = (await readPids(project))!;
  return started;
}

async function start(): Promise<{ proxyPort: number; apiPort: number; apiPid: number }> {
  const { api, proxy } = (await up()).services;
  return { proxyPort: proxy!.port!, apiPort: api!.port!, apiPid: api!.pid };
}

async function get(port: number, url = '/api'): Promise<{ status: number; body: string }> {
  const response = await fetch(`http://127.0.0.1:${port}${url}`, { headers: { connection: 'close' } });
  return { status: response.status, body: await response.text() };
}

function upgradeStatus(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/api', headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
    request.on('response', (response) => resolve(response.resume().statusCode!));
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode!);
    });
    request.on('error', reject);
    request.setTimeout(3_000, () => request.destroy(new Error('upgrade timed out')));
  });
}

/** Another program that takes `port`; counts what reaches it. */
async function occupy(port: number): Promise<() => number> {
  let connections = 0;
  occupant = http.createServer((_, res) => res.end('another program'));
  occupant.on('connection', () => (connections += 1));
  // On Linux the last threads of a process that exited can hold its port a moment longer.
  for (let tries = 0; !occupant.listening; tries += 1) {
    occupant.listen(port, '127.0.0.1');
    await once(occupant, 'listening').catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EADDRINUSE' || tries === 200) throw error;
      await sleep(10);
    });
  }
  return () => connections;
}

async function fakeDocker(running: boolean, seconds = 0): Promise<void> {
  const answer = { id: 'abc', labels: { 'portler.project': project, 'portler.service': 'api' }, running };
  await fs.writeFile(path.join(bin, 'docker'), `#!/bin/sh\necho x >> "${project}/docker-calls"\nsleep ${seconds}\necho '${JSON.stringify(answer)}'\n`, { mode: 0o755 });
}

describe('proxy backends', () => {
  it('refuses a service that exited, also once another program listens on its port', { timeout: 30_000 }, async () => {
    const { proxyPort, apiPort, apiPid } = await start();
    assert.deepEqual(await get(proxyPort), { status: 200, body: 'api' });
    assert.equal(await upgradeStatus(proxyPort), 101);

    await get(apiPort, '/exit');
    for (let tries = 0; tries < 200 && isPidAlive(apiPid); tries += 1) await sleep(10);
    const connections = await occupy(apiPort);

    const refused = await get(proxyPort);
    assert.equal(refused.status, 502);
    assert.match(refused.body, /service "api" is not running/);
    assert.equal(await upgradeStatus(proxyPort), 502);
    assert.equal(connections(), 0);
    assert.deepEqual(await get(proxyPort, '/'), { status: 200, body: 'web' });
  });

  it('refuses a stopped service, and reaches it on its new port as soon as it runs again', { timeout: 45_000 }, async () => {
    const { proxyPort, apiPort } = await start();
    portler('down', 'api');
    const connections = await occupy(apiPort);
    assert.equal((await get(proxyPort)).status, 502);

    const { api } = (await up('api')).services;
    assert.deepEqual(await get(proxyPort), { status: 200, body: 'api' });
    assert.notEqual(api!.port, apiPort);
    assert.equal(connections(), 0);
  });

  it('refuses a pid another process took over, and keeps a container that outlived its docker run', { timeout: 30_000 }, async () => {
    await fakeDocker(true);
    const { proxyPort } = await start();
    await updatePids(project, ({ services }) => {
      const api = services.api!;
      if (api.startTime !== undefined) api.startTime = 'another process';
      else api.startToken = 'another process';
      api.startedAt = 'changed';
    });
    assert.equal((await get(proxyPort)).status, 502);

    await updatePids(project, ({ services }) => {
      services.api!.dockerContainer = 'api';
      services.api!.startedAt = 'container';
    });
    for (let count = 0; count < 5; count += 1) assert.equal((await get(proxyPort)).status, 200);
    const calls = (await fs.readFile(path.join(project, 'docker-calls'), 'utf8')).trim().split('\n').length;
    assert.ok(calls <= 2, `${calls} docker calls for 5 requests`);

    await fakeDocker(false);
    await sleep(1_100);
    assert.equal((await get(proxyPort)).status, 502);
  });

  it('keeps routing to running services when pids.json is deleted before the first request', { timeout: 30_000 }, async () => {
    const { proxyPort } = await start();
    await fs.rm(path.join(project, '.portler', 'pids.json'));
    assert.equal((await get(proxyPort)).status, 200);
  });

  it('asks a slow docker once at a time, and refuses an entry that is gone when it answers', { timeout: 30_000 }, async () => {
    const { proxyPort } = await start();
    await fakeDocker(true, 1.5);
    await updatePids(project, ({ services }) => {
      Object.assign(services.api!, { dockerContainer: 'api', pid: 2 ** 22 + 1, startedAt: 'container' });
    });
    const requests = [get(proxyPort), get(proxyPort)];
    await sleep(1_100);
    requests.push(get(proxyPort));
    await updatePids(project, ({ services }) => {
      delete services.api;
    });
    assert.deepEqual((await Promise.all(requests)).map(({ status }) => status), [502, 502, 502]);
    assert.equal((await fs.readFile(path.join(project, 'docker-calls'), 'utf8')).trim(), 'x');
  });

  it('closes a refused upgrade whose client sent more bytes', { timeout: 30_000 }, async () => {
    const { proxyPort } = await start();
    portler('down', 'api');
    const socket = net.connect(proxyPort, '127.0.0.1');
    let answer = '';
    socket.on('data', (chunk) => (answer += chunk));
    socket.write(`GET /api HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n${'x'.repeat(1_000)}`);
    await once(socket, 'end');
    assert.match(answer, /^HTTP\/1\.1 502 /);
  });

  it('stops a docker that hangs, and leaves no process of it', { timeout: 30_000 }, async () => {
    const { proxyPort } = await start();
    await fakeDocker(true, 60);
    await updatePids(project, ({ services }) => {
      Object.assign(services.api!, { dockerContainer: 'api', pid: 2 ** 22 + 1, startedAt: 'container' });
    });
    assert.equal((await get(proxyPort)).status, 502);
    const left = spawnSync('pgrep', ['-f', path.join(bin, 'docker')], { encoding: 'utf8' }).stdout;
    assert.equal(left, '');
  });

  it('ends a request or upgrade whose lookup fails', { timeout: 10_000 }, async () => {
    const options = { host: '127.0.0.1', port: 0, allowedHosts: [], trustedProxies: [], routes: [{ prefix: '/api', service: 'api', host: '127.0.0.1', port: 1 }] };
    const server = await startProxyServer(options, () => Promise.reject(new Error('no answer')));
    const { port } = server.address() as net.AddressInfo;
    await assert.rejects(get(port));
    await assert.rejects(upgradeStatus(port), /hang up|ECONNRESET/);
    server.close();
    await once(server, 'close');
  });

  it('takes the port and whether it is shared from the same entry', async () => {
    const share = { target: '100.64.0.1', addresses: ['100.64.0.1'], urlHost: '100.64.0.1', hostNames: ['100.64.0.1'], tailnetOnly: false };
    const entry = (url: string) => ({ pid: process.pid, command: 'x', cwd: project, startedAt: 'now', port: 27950, url, share });
    await fs.mkdir(path.join(project, '.portler'));
    await writePids(project, {
      version: 1, project, startedAt: 'now', services: {
        api: entry('http://100.64.0.1:27950'), web: entry('http://localhost:27950'), named: { ...entry('http://100.64.0.1:27950'), shared: false },
      },
    });
    try {
      const find = recordedBackends(project);
      assert.deepEqual(await find('api'), { port: 27950, local: undefined });
      assert.deepEqual(await find('web'), { port: 27950, local: true });
      assert.deepEqual(await find('named'), { port: 27950, local: true }, 'whatever its URL says');
    } finally {
      // Or the cleanup would stop this test's own process.
      await fs.rm(path.join(project, '.portler'), { recursive: true });
    }
  });
});
