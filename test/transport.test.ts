import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { k8sForwardConfig, validateK8sForwards } from '../src/cli/commands/up-k8s.ts';
import { ensureAssignments } from '../src/cli/commands/env.ts';
import { loadConfig } from '../src/config/loader.ts';
import { serviceManifests } from '../src/k8s/manifests.ts';
import { allocateAssignments } from '../src/ports/allocate.ts';
import { isPortFree } from '../src/ports/probe.ts';
import { pruneRegistry, readRegistry } from '../src/ports/registry.ts';
import { dockerShellCommand } from '../src/process/docker.ts';
import { waitForServiceReady } from '../src/readiness/index.ts';
import type { Assignments, PortlerConfig, ServiceConfig, StateFile } from '../src/types/index.ts';

const tempDirs: string[] = [];
let previousGlobalDir: string | undefined;

beforeEach(async () => {
  previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-registry-'));
  tempDirs.push(dir);
  process.env.PORTLER_GLOBAL_DIR = dir;
});

afterEach(async () => {
  if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeProject(yaml: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-project-'));
  tempDirs.push(dir);
  await fs.writeFile(path.join(dir, 'portler.yml'), yaml, 'utf8');
  return dir;
}

function makeService(overrides: Partial<ServiceConfig>): ServiceConfig {
  return {
    name: 'game',
    cwd: '.',
    portEnv: [],
    env: {},
    host: '127.0.0.1',
    urlHost: 'localhost',
    protocol: 'http',
    preferDeclaredPort: false,
    dependsOn: [],
    ...overrides,
  };
}

function makeConfig(projectDir: string, services: ServiceConfig[]): PortlerConfig {
  return {
    filePath: path.join(projectDir, 'portler.yml'),
    projectDir,
    useEnv: [],
    env: {},
    host: '127.0.0.1',
    urlHost: 'localhost',
    protocol: 'http',
    portRange: { start: 25000, end: 25699 },
    preferDeclaredPort: false,
    dockerNetwork: 'portler-net',
    volumeRoot: projectDir,
    volumes: [],
    k8sNamespace: 'portler-test',
    services: Object.fromEntries(services.map((service) => [service.name, service])),
  };
}

function bindUdp(port: number, host: string): Promise<dgram.Socket | null> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    socket.on('error', (error: NodeJS.ErrnoException) => {
      socket.close();
      if (error.code === 'EADDRINUSE') resolve(null);
      else reject(error);
    });
    socket.bind(port, host, () => resolve(socket));
  });
}

// Busy on UDP, free on TCP. Picks below the Linux (32768+) and macOS (49152+) ephemeral
// ranges, where parallel test files hold TCP sockets, and checks TCP too.
async function occupyUdpPort(host = '127.0.0.1'): Promise<{ port: number; close: () => Promise<void> }> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = 20000 + Math.floor(Math.random() * 10000);
    const socket = await bindUdp(port, host);
    if (!socket) continue;
    const close = () => new Promise<void>((done) => socket.close(() => done()));
    if (await isPortFree(port, host, 'tcp')) return { port, close };
    await close();
  }
  throw new Error('no port in the test range is free');
}

function cachedState(project: string, port: number): StateFile {
  return {
    version: 1,
    project,
    updatedAt: new Date().toISOString(),
    services: { game: { name: 'game', port, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: `http://localhost:${port}` } },
  };
}

describe('transport in portler.yml', () => {
  it('reads udp and tcp+udp, and rejects unknown or portless transports and TCP checks or proxy routes on a UDP-only port', async () => {
    const config = await loadConfig(await makeProject(`services:
  bedrock: {image: itzg/minecraft-bedrock-server, port: 19132, transport: udp}
  satisfactory: {image: wolveix/satisfactory-server, port: 7777, transport: tcp+udp}
  web: {command: node server.js, port: 3000}
  checked: {command: run, port: 1, transport: udp, healthcheck: {command: "true"}}
`));
    assert.equal(config.services.bedrock!.transport, 'udp');
    assert.equal(config.services.satisfactory!.transport, 'tcp+udp');
    assert.equal(config.services.web!.transport, undefined);
    assert.equal(config.services.checked!.healthcheck?.type, 'command', 'a command check is allowed on a UDP-only port');

    for (const [yaml, error] of [
      ['services: {game: {command: run, port: 1, transport: sctp}}', /services\.game\.transport must be one of: tcp, udp, tcp\+udp/],
      ['services: {game: {command: run, transport: udp}}', /services\.game\.transport requires services\.game\.port/],
      ['services: {game: {command: run, port: 1, transport: udp, healthcheck: tcp}}', /checks the port over TCP/],
      ['proxy: {routes: {/: game}}\nservices: {game: {command: run, port: 1, transport: udp}}', /UDP only; the proxy forwards HTTP over TCP/],
    ] as const) {
      await assert.rejects(loadConfig(await makeProject(yaml)), error, yaml);
    }
  });
});

describe('isPortFree with transports', () => {
  it('probes IPv6-only hostnames using an IPv6 socket', async (t) => {
    let bound;
    try {
      bound = await occupyUdpPort('::1');
    } catch (error) {
      if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        t.skip('IPv6 loopback is unavailable');
        return;
      }
      throw error;
    }
    const lookup = dns.lookup;
    t.mock.method(dns, 'lookup', async (host: string) =>
      host === 'ipv6-service.test' ? { address: '::1', family: 6 } : lookup(host),
    );
    const { port, close } = bound;
    try {
      assert.equal(await isPortFree(port, '::1', 'udp'), false);
      assert.equal(await isPortFree(port, 'localhost', 'udp'), false);
      assert.equal(await isPortFree(port, 'ipv6-service.test', 'udp'), false);
    } finally {
      await close();
    }
    assert.equal(await isPortFree(port, '::1', 'udp'), true);
    assert.equal(await isPortFree(port, 'ipv6-service.test', 'udp'), true);
    assert.equal(await isPortFree(port, '::1', 'tcp+udp'), true);
  });

  it('detects wildcard UDP listeners and treats lookup failures as unavailable', async () => {
    const { port, close } = await occupyUdpPort('0.0.0.0');
    try {
      assert.equal(await isPortFree(port, '127.0.0.1', 'udp'), false);
      assert.equal(await isPortFree(port, '0.0.0.0', 'udp'), false);
      assert.equal(await isPortFree(port, 'localhost', 'udp'), false);
    } finally {
      await close();
    }
    assert.equal(await isPortFree(port, 'does-not-exist.invalid', 'udp'), false);
  });

  it('checks UDP separately from TCP, and tcp+udp needs both', async () => {
    const { port, close } = await occupyUdpPort();
    try {
      assert.equal(await isPortFree(port, '127.0.0.1', 'udp'), false);
      assert.equal(await isPortFree(port, '127.0.0.1', 'tcp+udp'), false);
      assert.equal(await isPortFree(port, '127.0.0.1', 'tcp'), true);
    } finally {
      await close();
    }
    assert.equal(await isPortFree(port, '127.0.0.1', 'udp'), true);
  });
});

describe('UDP readiness', () => {
  it('waits for nothing by default on a UDP-only port', async () => {
    const service = makeService({ port: 19132, transport: 'udp' });
    const config = makeConfig('/project', [service]);
    const assignment = { name: 'game', port: 1, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: 'http://localhost:1', transport: 'udp' as const };
    // Port 1 accepts no TCP connection, so a TCP check would time out instead of returning.
    await waitForServiceReady(config, service, {}, { game: assignment }, assignment, () => false);
  });
});

describe('allocateAssignments with UDP', () => {
  it('records no transport for TCP, then moves a cached service that changes to UDP off its UDP-busy port', async () => {
    const yaml = 'services:\n  game:\n    command: run\n    port: 19132\n';
    let dir = '';
    let port = 0;
    let socket: dgram.Socket | null = null;
    // Another test process may hold UDP on the port TCP got; another project gets another port.
    for (let attempt = 0; !socket; attempt += 1) {
      assert.ok(attempt < 10, 'a TCP port whose UDP side this test can hold');
      dir = await makeProject(yaml);
      const before = await ensureAssignments(await loadConfig(dir));
      port = before.assignments.game!.port;
      assert.equal('transport' in before.assignments.game!, false, 'TCP assignment has no transport');
      assert.equal('transport' in (await readRegistry()).ports[String(port)]!, false, 'TCP registry entry has no transport');
      socket = await bindUdp(port, '127.0.0.1');
    }
    try {
      await fs.writeFile(path.join(dir, 'portler.yml'), `${yaml}    transport: udp\n`);
      const after = await ensureAssignments(await loadConfig(dir));
      assert.notEqual(after.assignments.game!.port, port);
      assert.equal(after.assignments.game!.transport, 'udp');
      assert.equal((await readRegistry()).ports[String(after.assignments.game!.port)]?.transport, 'udp');
    } finally {
      await new Promise<void>((resolve) => socket.close(() => resolve()));
    }
  });

  it('up k8s keeps a tcp+udp service on its port when only the UDP side is busy here', async () => {
    const { port: busy, close } = await occupyUdpPort();
    try {
      // The OS picks the busy port, so the range takes in every port it may pick.
      const config = { ...makeConfig('/project-k8s', [makeService({ port: 7777, transport: 'tcp+udp' })]), portRange: { start: 1024, end: 65_535 } };
      assert.doesNotThrow(() => validateK8sForwards(config, ['game']));
      const forwarded = k8sForwardConfig(config);
      assert.equal(config.services.game!.transport, 'tcp+udp');
      const assignments = await allocateAssignments(forwarded, cachedState('/project-k8s', busy), ['game'], new Set());
      assert.equal(assignments.game!.port, busy);
      assert.equal('transport' in assignments.game!, false);
    } finally {
      await close();
    }
  });
});

describe('registry pruning with UDP', () => {
  it('keeps old active UDP reservations, while legacy entries still mean TCP', async () => {
    const { port, close } = await occupyUdpPort();
    const entry = { project: '/project', service: 'game', port, host: '127.0.0.1', assignedAt: new Date(0).toISOString() };
    const registry = { version: 1 as const, ports: { [String(port)]: { ...entry, transport: 'udp' as const } } };
    try {
      await pruneRegistry(registry);
      assert.ok(registry.ports[String(port)]);
      const legacy = { version: 1 as const, ports: { [String(port)]: entry } };
      await pruneRegistry(legacy);
      assert.deepEqual(legacy.ports, {});
    } finally {
      await close();
    }
    await pruneRegistry(registry);
    assert.deepEqual(registry.ports, {});
  });
});

describe('k8s with UDP', () => {
  it('up k8s and env k8s refuse UDP-only services and dependencies before allocating any ports', async () => {
    const udp = makeService({ port: 19132, docker: { image: 'game:1', containerName: 'game-container', volumes: [], env: {} }, transport: 'udp' });
    assert.throws(() => validateK8sForwards(makeConfig('/project', [udp]), ['game']), /kubectl port-forward, which only carries TCP/);

    const dir = await makeProject(
      'services:\n  game:\n    image: alpine:3.22\n    port: 19132\n    transport: udp\n  web:\n    image: alpine:3.22\n    depends_on: [game]\n',
    );
    const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
    for (const selected of [[], ['game'], ['web']]) {
      const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, 'env', 'k8s', ...selected], {
        cwd: dir, env: process.env, encoding: 'utf8',
      });
      assert.equal(result.status, 1, `env k8s ${selected.join(' ')}: ${result.stderr}`);
      assert.match(result.stderr, /kubectl port-forward, which only carries TCP/);
      assert.equal(result.stdout, '');
    }
    assert.deepEqual((await readRegistry()).ports, {});
    await assert.rejects(fs.access(path.join(dir, '.portler', 'state.json')), { code: 'ENOENT' });
  });
});

describe('docker run with UDP', () => {
  const assignments: Assignments = {
    game: { name: 'game', port: 52001, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: 'http://localhost:52001' },
  };
  const docker = { image: 'game:1', containerName: 'game-container', volumes: [], env: {} };

  it('publishes /udp for udp, and both protocols for tcp+udp', () => {
    for (const [transport, expected] of [
      ['udp', '-p 127.0.0.1:52001:19132/udp game:1'],
      ['tcp+udp', '-p 127.0.0.1:52001:19132 -p 127.0.0.1:52001:19132/udp game:1'],
      [undefined, '-p 127.0.0.1:52001:19132 game:1'],
    ] as const) {
      const service = makeService({ port: 19132, docker, ...(transport ? { transport } : {}) });
      const command = dockerShellCommand(makeConfig('/project', [service]), service, {}, new Set(), assignments.game, {});
      assert.ok(command.endsWith(expected), `${transport}: ${command}`);
    }
  });
});

describe('Kubernetes with UDP', () => {
  const docker = { image: 'game:1', containerName: 'game-container', volumes: [], env: {} };

  function ports(transport: ServiceConfig['transport']) {
    const service = makeService({ port: 7777, docker, ...(transport ? { transport } : {}) });
    const manifests = serviceManifests(makeConfig('/project', [service]), service, 'game', []);
    const deployment = manifests.find((manifest) => manifest.kind === 'Deployment') as any;
    const k8sService = manifests.find((manifest) => manifest.kind === 'Service') as any;
    return { container: deployment.spec.template.spec.containers[0].ports, service: k8sService.spec.ports };
  }

  it('renders no protocol for TCP, the protocol for UDP, and named ports for tcp+udp', () => {
    const tcp = { name: 'tcp', protocol: 'TCP' };
    const udp = { name: 'udp', protocol: 'UDP' };
    for (const [transport, expected] of [
      [undefined, { container: [{ containerPort: 7777 }], service: [{ port: 7777, targetPort: 7777 }] }],
      ['udp', { container: [{ ...udp, containerPort: 7777 }], service: [{ ...udp, port: 7777, targetPort: 7777 }] }],
      ['tcp+udp', {
        container: [{ ...tcp, containerPort: 7777 }, { ...udp, containerPort: 7777 }],
        service: [{ ...tcp, port: 7777, targetPort: 7777 }, { ...udp, port: 7777, targetPort: 7777 }],
      }],
    ] as const) {
      assert.deepEqual(ports(transport), expected, `transport ${transport}`);
    }
  });
});
