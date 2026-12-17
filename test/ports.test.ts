import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { buildProxyServerOptions } from '../src/proxy/spawn.ts';
import { startProxyServer } from '../src/proxy/server.ts';
import { allocateAssignments, releasePorts } from '../src/ports/allocate.ts';
import { hostProblem, isPortFree } from '../src/ports/probe.ts';
import { globalPortlerDir, registryPath } from '../src/ports/locations.ts';
import { withRegistryLock } from '../src/ports/lock.ts';
import { pruneRegistry, readRegistry, reservationOwner, writeRegistry } from '../src/ports/registry.ts';
import { writePids } from '../src/process/pids.ts';
import type { PortlerConfig, RegistryFile, ServiceConfig, StateFile } from '../src/types/index.ts';

const NO_RUNNING = new Set<string>();

let previousGlobalDir: string | undefined;
let tempGlobalDir: string;

beforeEach(async () => {
  previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
  tempGlobalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-registry-'));
  process.env.PORTLER_GLOBAL_DIR = tempGlobalDir;
});

afterEach(async () => {
  if (previousGlobalDir === undefined) {
    delete process.env.PORTLER_GLOBAL_DIR;
  } else {
    process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
  }
  await fs.rm(tempGlobalDir, { recursive: true, force: true });
});

function makeService(name: string, overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    name,
    cwd: '.',
    port: 4000,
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
    portRange: { start: 23600, end: 24299 },
    preferDeclaredPort: false,
    dockerNetwork: 'portler-net',
    volumeRoot: projectDir,
    volumes: [],
    k8sNamespace: 'portler-test',
    services: Object.fromEntries(services.map((service) => [service.name, service])),
  };
}

function makeState(projectDir: string, ports: Record<string, number>): StateFile {
  return {
    version: 1,
    project: projectDir,
    updatedAt: new Date().toISOString(),
    services: Object.fromEntries(
      Object.entries(ports).map(([name, port]) => [
        name,
        {
          name,
          port,
          host: '127.0.0.1',
          urlHost: 'localhost',
          protocol: 'http',
          url: `http://localhost:${port}`,
        },
      ]),
    ),
  };
}

function occupyPort(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({
        port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

async function findFreePort(...taken: number[]): Promise<number> {
  for (;;) {
    const { port, close } = await occupyPort();
    await close();
    if (!taken.includes(port)) return port;
  }
}

function reservation(project: string, service: string, port: number, extra: Partial<RegistryFile['ports'][string]> = {}) {
  return { project, service, port, assignedAt: new Date().toISOString(), ...extra };
}

function registryOf(...entries: RegistryFile['ports'][string][]): RegistryFile {
  return { version: 1, ports: Object.fromEntries(entries.map((entry) => [String(entry.port), entry])) };
}

describe('allocateAssignments', () => {
  it('assigns ports in range, skips portless services and records reservations under PORTLER_GLOBAL_DIR', async () => {
    assert.equal(globalPortlerDir(), path.resolve(tempGlobalDir));
    assert.equal(registryPath(), path.join(path.resolve(tempGlobalDir), 'ports.json'));
    const config = makeConfig('/project-a', [makeService('api', { port: 4000 }), makeService('web', { port: 3000 }), makeService('worker', { port: undefined })]);
    const assignments = await allocateAssignments(config, null, ['api', 'web', 'worker'], NO_RUNNING);

    for (const name of ['api', 'web']) {
      const assignment = assignments[name]!;
      assert.ok(assignment.port >= 23600 && assignment.port <= 24299, `port ${assignment.port} out of range`);
      assert.equal(assignment.url, `http://localhost:${assignment.port}`);
    }
    assert.equal(assignments.worker, undefined, 'worker has no port');
    assert.equal(assignments.api!.desiredPort, 4000);
    assert.notEqual(assignments.api!.port, assignments.web!.port);

    const registry = JSON.parse(await fs.readFile(path.join(tempGlobalDir, 'ports.json'), 'utf8')) as RegistryFile;
    const entries = Object.values(registry.ports);
    assert.equal(entries.length, 2);
    assert.deepEqual(new Set(entries.map((entry) => entry.service)), new Set(['api', 'web']));
    assert.ok(entries.every((entry) => entry.project === '/project-a'));
  });

  it('takes the free state port, the own registry reservation, or the preferred declared port', async () => {
    const statePort = await findFreePort();
    const reservedPort = await findFreePort(statePort);
    const declaredPort = await findFreePort(statePort, reservedPort);
    await writeRegistry(registryOf(reservation('/project-a', 'web', reservedPort)));
    const config = {
      ...makeConfig('/project-a', [
        makeService('api'),
        makeService('web', { port: 3000 }),
        makeService('db', { port: declaredPort, preferDeclaredPort: true }),
      ]),
      portRange: { start: 1024, end: 65_535 },
    };

    const assignments = await allocateAssignments(config, makeState('/project-a', { api: statePort }), ['api', 'web', 'db'], NO_RUNNING);
    assert.equal(assignments.api!.port, statePort, 'api reuses its state port');
    assert.equal(assignments.web!.port, reservedPort, 'web reclaims its registry reservation');
    assert.equal(assignments.db!.port, declaredPort, 'db takes its declared port');
  });

  it('does not reuse a state port or a reservation outside a narrowed port_range, but keeps a preferred declared port', async () => {
    const statePort = await findFreePort();
    const reservedPort = await findFreePort(statePort);
    const declaredPort = await findFreePort(statePort, reservedPort);
    await writeRegistry(registryOf(reservation('/project-a', 'web', reservedPort)));
    const config = makeConfig('/project-a', [
      makeService('api'),
      makeService('web', { port: 3000 }),
      makeService('db', { port: declaredPort, preferDeclaredPort: true }),
    ]);

    const assignments = await allocateAssignments(config, makeState('/project-a', { api: statePort }), ['api', 'web', 'db'], NO_RUNNING);
    for (const name of ['api', 'web']) {
      const port = assignments[name]!.port;
      assert.ok(port >= 23600 && port <= 24299, `${name} got ${port}, outside 23600-24299`);
    }
    assert.equal(assignments.db!.port, declaredPort, 'a declared port is the user\'s own choice');
  });

  it('says the range is full instead of falling back to an old port outside it', async () => {
    const { port: busyPort, close } = await occupyPort();
    try {
      const statePort = await findFreePort(busyPort);
      const config = { ...makeConfig('/project-a', [makeService('api')]), portRange: { start: busyPort, end: busyPort } };
      await assert.rejects(
        allocateAssignments(config, makeState('/project-a', { api: statePort }), ['api'], NO_RUNNING),
        new RegExp(`no free ports available in range ${busyPort}-${busyPort} for api: 1 in use by another program on 127\\.0\\.0\\.1 \\(port ${busyPort}\\)\\. Free some, or make port_range ${busyPort}-${busyPort} larger`),
      );
    } finally {
      await close();
    }
  });

  it('fails at once for a host this machine does not have, before it takes the registry lock', async () => {
    // Held here: a check that waited for the lock would time out instead of naming the host.
    await withRegistryLock(async () => {
      for (const [host, message] of [
        // Without an answer from DNS the lookup fails with EAI_AGAIN instead of ENOTFOUND.
        ['example.invalid', '(host "example\\.invalid" \\(host in portler\\.yml\\) is not an address on this machine: no such address or name|could not look up host "example\\.invalid")'],
        ['999.1.1.1', '(host "999\\.1\\.1\\.1" \\(host in portler\\.yml\\) is not an address on this machine: no such address or name|could not look up host "999\\.1\\.1\\.1")'],
        ['192.0.2.1', 'host "192\\.0\\.2\\.1" \\(host in portler\\.yml\\) is not an address on this machine: no network interface of this machine has it\\. Use an address this machine has'],
        ['', 'host "" \\(host in portler\\.yml\\) is not an address on this machine: it is empty'],
      ]) {
        const config = { ...makeConfig('/project-a', [makeService('api', { host }), makeService('web', { host })]), host };
        const started = Date.now();
        await assert.rejects(allocateAssignments(config, null, ['api', 'web'], NO_RUNNING), new RegExp(`^Error: ${message}`), host);
        // No name lookup for a literal address, so no DNS wait either.
        if (host === '192.0.2.1') assert.ok(Date.now() - started < 2_000, `${host} took ${Date.now() - started} ms`);
      }
      const ownHost = makeConfig('/project-a', [makeService('api', { host: '192.0.2.1' })]);
      await assert.rejects(allocateAssignments(ownHost, null, ['api'], NO_RUNNING), /^Error: host "192\.0\.2\.1" \(services\.api\.host in portler\.yml\)/);
      const share = { target: 'tailscale', addresses: ['192.0.2.7'], urlHost: '192.0.2.7', hostNames: ['192.0.2.7'], tailnetOnly: false };
      const shared = { ...makeConfig('/project-a', [makeService('api', { localUrlHost: 'localhost' })]), share };
      await assert.rejects(allocateAssignments(shared, null, ['api'], NO_RUNNING), /^Error: host "192\.0\.2\.7" \(--share tailscale\) is not an address on this machine/);
      const both = { ...makeConfig('/project-a', [makeService('api', { host: '192.0.2.7', localUrlHost: 'localhost' })]), share };
      await assert.rejects(
        allocateAssignments(both, null, ['api'], NO_RUNNING),
        /^Error: host "192\.0\.2\.7" \(services\.api\.host in portler\.yml, --share tailscale\) is not an address on this machine: [^.]+\. Use an address/,
      );
    });
    assert.deepEqual((await readRegistry()).ports, {}, 'nothing reserved');
  });

  it('checks a host as the port probes use it, and skips a running service that keeps a known port', async () => {
    assert.equal(await hostProblem('localhost'), undefined, 'localhost is probed on 127.0.0.1');
    assert.equal(await hostProblem('127.0.0.1', 'udp'), undefined);
    assert.equal(await hostProblem('127.0.0.1', 'tcp+udp'), undefined);
    assert.match((await hostProblem('fe80::1'))!, /needs a zone/);
    const bad = makeService('api', { host: '192.0.2.1' });
    const running = new Set(['api']);
    const kept = await allocateAssignments(makeConfig('/project-a', [bad]), null, [], running, { recorded: { api: { port: 23999 } } });
    assert.equal(kept.api!.port, 23999, 'a running service with a recorded port keeps it, unchecked');
    const byState = await allocateAssignments(makeConfig('/project-a', [bad]), makeState('/project-a', { api: 23998 }), [], running);
    assert.equal(byState.api!.port, 23998, 'or one state.json records');
    await writeRegistry(registryOf(reservation('/project-a', 'api', 23997)));
    const byRegistry = await allocateAssignments(makeConfig('/project-a', [bad]), null, [], running);
    assert.equal(byRegistry.api!.port, 23997, 'or its own registry entry');
    await writeRegistry({ version: 1, ports: {} });
    const aborted = new AbortController();
    aborted.abort(new Error('stopped by Ctrl-C'));
    await assert.rejects(allocateAssignments(makeConfig('/project-a', [bad]), null, ['api'], NO_RUNNING, { signal: aborted.signal }), /stopped by Ctrl-C/);
    if (process.platform === 'linux' && (await hostProblem('::1')) === undefined) {
      // Linux binds a multicast address for UDP only.
      assert.equal(await hostProblem('ff02::1%lo', 'udp'), undefined);
      assert.ok(await hostProblem('ff02::1%lo', 'tcp'));
    }
    await assert.rejects(allocateAssignments(makeConfig('/project-a', [bad]), null, [], running), /^Error: host "192\.0\.2\.1"/, 'without a known port it is probed, so its host is checked');
    const share = { target: 'tailscale', addresses: ['192.0.2.7'], urlHost: '192.0.2.7', hostNames: ['192.0.2.7'], tailnetOnly: false };
    await assert.rejects(
      allocateAssignments({ ...makeConfig('/project-a', [makeService('web', { localUrlHost: 'localhost' })]), share }, null, ['web'], NO_RUNNING),
      /--share tailscale\) is not an address on this machine: no network interface of this machine has it\. Run "portler down", then start again with --share/,
    );
  });

  it('says a port_range is too small for the services, or below 1024 on Linux, instead of "no free ports"', async () => {
    const { port: freePort, close } = await occupyPort();
    await close();
    const tooSmall = { ...makeConfig('/project-a', [makeService('a'), makeService('b')]), portRange: { start: freePort, end: freePort } };
    await assert.rejects(
      allocateAssignments(tooSmall, null, ['a', 'b'], NO_RUNNING),
      new RegExp(`^Error: port_range ${freePort}-${freePort} has 1 port, but 2 services need one \\(a, b\\); make the range larger$`),
    );
    const unprivileged = await fs.readFile('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8').then(Number, () => 0);
    if (process.platform === 'linux' && process.getuid?.() !== 0 && unprivileged > 81) {
      const low = { ...makeConfig('/project-a', [makeService('a')]), portRange: { start: 80, end: 81 } };
      await assert.rejects(allocateAssignments(low, null, ['a'], NO_RUNNING), /port_range 80-81 lies below \d+, where on Linux only root may open a port/);
    }
  });

  it('moves to a new port when the previous state port is occupied', async () => {
    const { port: busyPort, close } = await occupyPort();
    try {
      const config = makeConfig('/project-a', [makeService('api')]);
      const assignments = await allocateAssignments(config, makeState('/project-a', { api: busyPort }), ['api'], NO_RUNNING);
      assert.notEqual(assignments.api!.port, busyPort);
      assert.ok(assignments.api!.port >= 23600 && assignments.api!.port <= 24299);
    } finally {
      await close();
    }
  });

  it('skips a port another process holds on ::1 when the URL says localhost', async (t) => {
    const port = await findFreePort();
    const squatter = net.createServer();
    const bound = await new Promise<boolean>((resolve) => {
      squatter.once('error', () => resolve(false));
      squatter.listen(port, '::1', () => resolve(true));
    });
    if (!bound) return t.skip('no IPv6 loopback on this machine');
    try {
      const config = makeConfig('/project-a', [makeService('web', { port, preferDeclaredPort: true })]);
      const assignments = await allocateAssignments(config, null, ['web'], NO_RUNNING);
      assert.notEqual(assignments.web!.port, port, 'curl and browsers would reach the ::1 listener at localhost');

      const wildcard = makeConfig('/project-c', [makeService('web', { port, preferDeclaredPort: true, host: '0.0.0.0' })]);
      assert.notEqual((await allocateAssignments(wildcard, null, ['web'], NO_RUNNING)).web!.port, port, 'also for host: 0.0.0.0');

      const ipv4Url = makeConfig('/project-b', [makeService('web', { port, preferDeclaredPort: true, urlHost: '127.0.0.1' })]);
      assert.equal((await allocateAssignments(ipv4Url, null, ['web'], NO_RUNNING)).web!.port, port);
    } finally {
      await new Promise((resolve) => squatter.close(resolve));
    }
  });

  it('skips a port another process holds on the IPv6 wildcard when the URL says localhost', async (t) => {
    const port = await findFreePort();
    const squatter = net.createServer();
    const bound = await new Promise<boolean>((resolve) => {
      squatter.once('error', () => resolve(false));
      squatter.listen({ port, host: '::', ipv6Only: true }, () => resolve(true));
    });
    if (!bound) return t.skip('no IPv6 on this machine');
    try {
      const config = makeConfig('/project-d', [makeService('web', { port, preferDeclaredPort: true })]);
      assert.notEqual((await allocateAssignments(config, null, ['web'], NO_RUNNING)).web!.port, port);
    } finally {
      await new Promise((resolve) => squatter.close(resolve));
    }
  });

  // macOS lets a socket bind 127.0.0.1:P while another holds 0.0.0.0:P (and the reverse), so each needs its own probe.
  it('skips a port another process holds on the IPv4 wildcard or loopback, whichever the service binds', async (t) => {
    const cases: { holder: string; ipv6Only?: boolean; service: Partial<ServiceConfig>; probeHost: string }[] = [
      { holder: '0.0.0.0', service: {}, probeHost: '127.0.0.1' },
      { holder: '0.0.0.0', service: { urlHost: '127.0.0.1' }, probeHost: '127.0.0.1' },
      { holder: '0.0.0.0', service: { host: '0.0.0.0', urlHost: '127.0.0.1' }, probeHost: '0.0.0.0' },
      { holder: '127.0.0.1', service: { host: '0.0.0.0', urlHost: '192.0.2.1' }, probeHost: '0.0.0.0' },
      { holder: '::', ipv6Only: false, service: { urlHost: '127.0.0.1' }, probeHost: '127.0.0.1' },
      { holder: '::', ipv6Only: true, service: { host: '::1', urlHost: '::1' }, probeHost: '::1' },
      { holder: '0.0.0.0', service: { host: '::' }, probeHost: '::' },
      { holder: '127.0.0.1', service: { host: '::' }, probeHost: '::' },
    ];
    for (const { holder, ipv6Only, service, probeHost } of cases) {
      const label = `held on ${holder}${ipv6Only ? ' (IPv6 only)' : ''}, service ${JSON.stringify(service)}`;
      const port = await findFreePort();
      const squatter = net.createServer();
      const bound = await new Promise<boolean>((resolve) => {
        squatter.once('error', () => resolve(false));
        squatter.listen({ port, host: holder, ...(ipv6Only === undefined ? {} : { ipv6Only }) }, () => resolve(true));
      });
      if (!bound) {
        t.diagnostic(`skipped ${label}: cannot bind ${holder} on this machine`);
        continue;
      }
      try {
        assert.equal(await isPortFree(port, probeHost), false, `isPortFree(${probeHost}): ${label}`);
        const config = makeConfig('/project-wildcard', [makeService('web', { port, preferDeclaredPort: true, ...service })]);
        assert.notEqual((await allocateAssignments(config, null, ['web'], NO_RUNNING)).web!.port, port, label);
      } finally {
        await new Promise((resolve) => squatter.close(resolve));
      }
    }
  });

  // macOS lets an unprivileged program bind 0.0.0.0:80 but not 127.0.0.1:80 (EACCES): the extra probes must not refuse it.
  it('calls a privileged port free exactly when the service itself could bind it', async (t) => {
    const bindCode = (port: number, host: string) => new Promise<string>((resolve) => {
      const server = net.createServer();
      server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
      server.listen({ port, host, exclusive: true }, () => server.close(() => resolve('ok')));
    });
    for (const host of ['0.0.0.0', '::']) {
      const code = await bindCode(81, host);
      if (code === 'EADDRINUSE' || code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') {
        t.diagnostic(`skipped ${host}: ${code}`);
        continue;
      }
      assert.equal(await isPortFree(81, host), code === 'ok', `${host} binds with ${code}`);
    }
  });

  it('avoids ports reserved by other projects even when they are free', async () => {
    const reservedPort = await findFreePort();
    await writeRegistry(registryOf(reservation('/other-project', 'their-api', reservedPort)));
    const config = makeConfig('/project-a', [makeService('api')]);

    const assignments = await allocateAssignments(config, makeState('/project-a', { api: reservedPort }), ['api'], NO_RUNNING);
    assert.notEqual(assignments.api!.port, reservedPort);
    assert.equal((await readRegistry()).ports[String(reservedPort)]?.project, '/other-project');
  });

  it('keeps a running service on its registry or pids.json port without probing, and moves it once stopped', async () => {
    const { port: busyPort, close } = await occupyPort();
    try {
      const config = makeConfig('/project-a', [makeService('api'), makeService('web', { port: 3000 })]);
      await writeRegistry(registryOf(reservation('/project-a', 'api', busyPort)));
      const fromRegistry = await allocateAssignments(config, null, ['web'], new Set(['api']));
      assert.equal(fromRegistry.api!.port, busyPort, 'registry: api keeps its port');
      assert.notEqual(fromRegistry.web!.port, busyPort, 'registry: web avoids it');

      await writeRegistry(registryOf());
      const recorded = { api: { port: busyPort } };
      const fromPids = await allocateAssignments(config, null, ['web'], new Set(['api']), { recorded });
      assert.equal(fromPids.api!.port, busyPort, 'pids.json: api keeps its port');
      assert.notEqual(fromPids.web!.port, busyPort, 'pids.json: web avoids it');

      const stopped = await allocateAssignments(config, null, ['api'], NO_RUNNING, { recorded });
      assert.notEqual(stopped.api!.port, busyPort, 'a stopped api moves off the busy port');
    } finally {
      await close();
    }
  });
});

describe('releasePorts', () => {
  it('removes only the given project\'s (and optionally services\') entries', async () => {
    await writeRegistry(registryOf(
      reservation('/project-a', 'api', 23610),
      reservation('/project-a', 'web', 23611),
      reservation('/other', 'api', 23612),
    ));

    await releasePorts('/project-a', ['api']);
    assert.deepEqual(Object.keys((await readRegistry()).ports).sort(), ['23611', '23612']);
    await releasePorts('/project-a');
    assert.deepEqual(Object.keys((await readRegistry()).ports), ['23612']);
  });
});

describe('pruneRegistry', () => {
  const staleTime = () => new Date(Date.now() - 10 * 60_000).toISOString();

  it('drops stale entries with free ports, keeps busy and fresh ones', async () => {
    const { port: busyPort, close } = await occupyPort();
    try {
      // Test files run in parallel, so another one can take the "free" port and the
      // entry is rightly kept. Retry on a new port; a broken prune fails every attempt.
      let dropped = false;
      for (let attempt = 0; attempt < 5 && !dropped; attempt += 1) {
        const freePort = await findFreePort();
        const registry = registryOf(
          reservation('/a', 'stale-free', freePort, { assignedAt: staleTime() }),
          reservation('/a', 'stale-busy', busyPort, { assignedAt: staleTime() }),
          reservation('/a', 'fresh', 23650),
        );
        await pruneRegistry(registry);
        assert.equal(registry.ports[String(busyPort)]?.service, 'stale-busy');
        assert.equal(registry.ports['23650']?.service, 'fresh');
        dropped = registry.ports[String(freePort)] === undefined;
      }
      assert.ok(dropped, 'a stale entry on a free port should be dropped');
    } finally {
      await close();
    }
  });

  it('keeps an old reservation on a free port while the Portler process that made it still runs', async () => {
    const port = await findFreePort();
    const other = await findFreePort(port);
    const exited = spawnSync(process.execPath, ['-e', '0']).pid!;
    const registry = registryOf(
      reservation('/a', 'building', port, { assignedAt: staleTime(), reservedBy: reservationOwner() }),
      reservation('/a', 'gone', other, { assignedAt: staleTime(), reservedBy: { pid: exited, host: os.hostname() } }),
    );

    await pruneRegistry(registry);

    assert.equal(registry.ports[String(port)]?.service, 'building', 'a slow build or setup must not lose its port');
    assert.equal(registry.ports[String(other)], undefined, 'an exited reserver does not keep it');
  });

  it("keeps an old reservation on a free port while its project's pids.json lists the service as running", async () => {
    const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-prune-')));
    try {
      const port = await findFreePort();
      const other = await findFreePort(port);
      const exited = spawnSync(process.execPath, ['-e', '0']).pid!;
      const startedAt = new Date().toISOString();
      const entry = { pid: process.pid, command: 'x', cwd: project, startedAt };
      await writePids(project, { version: 1, project, startedAt, services: { web: entry, gone: { ...entry, pid: exited } } });
      const reserver = { reservedBy: { pid: exited, host: os.hostname() }, assignedAt: staleTime() };
      const registry = registryOf(reservation(project, 'web', port, reserver), reservation(project, 'gone', other, reserver));

      await pruneRegistry(registry);

      assert.equal(registry.ports[String(port)]?.service, 'web', 'a dev server restarting must not lose its port to another project');
      assert.equal(registry.ports[String(other)], undefined, 'a service that exited does not keep it');

      // A pid now held by another program is not the service.
      await writePids(project, { version: 1, project, startedAt, services: { web: { ...entry, startToken: 'another start', startTime: 'another start' } } });
      const reused = registryOf(reservation(project, 'web', port, reserver));
      await pruneRegistry(reused);
      if (process.platform === 'darwin' || process.platform === 'linux') assert.equal(reused.ports[String(port)], undefined, 'a reused pid keeps no reservation');
      await writePids(project, { version: 1, project, startedAt, services: { web: entry, gone: { ...entry, pid: exited } } });

      // A damaged pids.json does not show the service stopped.
      const pidsFile = path.join(project, '.portler', 'pids.json');
      const intact = await fs.readFile(pidsFile, 'utf8');
      await fs.writeFile(pidsFile, '{ not json');
      const damaged = registryOf(reservation(project, 'web', port, reserver));
      await pruneRegistry(damaged);
      assert.equal(damaged.ports[String(port)]?.service, 'web', 'an unreadable pids.json keeps the reservation');
      await fs.writeFile(pidsFile, intact);

      // The same state behind a link is not the project's state.
      await fs.rename(path.join(project, '.portler'), path.join(project, 'elsewhere'));
      await fs.symlink(path.join(project, 'elsewhere'), path.join(project, '.portler'));
      const linked = registryOf(reservation(project, 'web', port, reserver));
      await pruneRegistry(linked);
      assert.equal(linked.ports[String(port)], undefined, 'a linked .portler/ keeps no reservation');
    } finally {
      await fs.rm(project, { recursive: true, force: true });
    }
  });

  it('probes the recorded bind host instead of assuming every reservation is on IPv4 loopback', async () => {
    const port = await findFreePort();
    const registry = registryOf(reservation('/a', 'custom-host', port, { host: 'host-that-does-not-exist.invalid', assignedAt: staleTime() }));
    await pruneRegistry(registry);
    assert.ok(registry.ports[String(port)], 'a failed bind on the recorded host is not proof that the reservation is stale');
  });
});

describe('readRegistry', () => {
  it('rejects corrupt registry files', async () => {
    await fs.mkdir(globalPortlerDir(), { recursive: true });
    await fs.writeFile(registryPath(), JSON.stringify({ version: 99 }), 'utf8');
    await assert.rejects(readRegistry(), /invalid global Portler port registry/);
    await assert.rejects(readRegistry(), /portler clean --global --force/);
  });
});

describe('own-port reclaim respects in-flight reservations', () => {
  it('does not hand one port to two services of the same project', async () => {
    // web has a stale registry reservation on P and api's state.json port is P.
    // Both are stopped, so P probes free and api, allocated first, takes it.
    const port = await findFreePort();
    const projectDir = '/project-reclaim';
    await writeRegistry(registryOf(reservation(projectDir, 'web', port)));
    const config = {
      ...makeConfig(projectDir, [makeService('api', { port: 4000 }), makeService('web', { port: 3000 })]),
      portRange: { start: 1024, end: 65_535 },
    };

    const assignments = await allocateAssignments(config, makeState(projectDir, { api: port }), ['api', 'web'], NO_RUNNING);

    assert.notEqual(assignments.api!.port, assignments.web!.port, `both services were assigned port ${assignments.api!.port}`);
    assert.ok([assignments.api!.port, assignments.web!.port].includes(port));
    const owned = Object.values((await readRegistry()).ports).filter((entry) => entry.project === projectDir);
    assert.deepEqual(owned.map((entry) => entry.service).sort(), ['api', 'web']);
  });
});

describe('independent proxy bind assignment', () => {
  it('binds only the proxy to proxy.host and carries trust into daemon options', async () => {
    const config = makeConfig(tempGlobalDir, [makeService('web')]);
    config.proxy = { host: '0.0.0.0', trustedProxies: ['192.0.2.10'], allowedHosts: ['app.example'], routes: [{ prefix: '/', service: 'web' }] };
    const assignments = await allocateAssignments(config, null, ['web'], NO_RUNNING);
    assert.equal(assignments.proxy?.host, '0.0.0.0');
    assert.equal(assignments.web?.host, '127.0.0.1');
    assert.equal(assignments.proxy?.urlHost, 'localhost', 'bind override does not change URL metadata');
    const options = buildProxyServerOptions(config.proxy, assignments);
    assert.equal(options.host, '0.0.0.0');
    assert.deepEqual(options.trustedProxies, ['192.0.2.10']);
    assert.equal(options.routes[0]?.host, '127.0.0.1');

    const server = await startProxyServer(options);
    try {
      assert.equal((server.address() as net.AddressInfo).address, '0.0.0.0');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('uses the root host when proxy.host is omitted', async () => {
    const config = makeConfig(tempGlobalDir, [makeService('web')]);
    config.proxy = { trustedProxies: [], allowedHosts: [], routes: [{ prefix: '/', service: 'web' }] };
    const assignments = await allocateAssignments(config, null, ['web'], NO_RUNNING);
    assert.equal(assignments.proxy?.host, config.host);
  });
});
