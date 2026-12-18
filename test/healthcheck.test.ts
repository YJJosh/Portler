import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { normalizeHealthcheck } from '../src/config/healthcheck.ts';
import { DEFAULT_HEALTHCHECK_INTERVAL_MS, DEFAULT_HEALTHCHECK_TIMEOUT_MS } from '../src/constants.ts';
import { DOCKER_TCP_HOLD_MS, isTcpReady, portlerErrorsInLog, waitForServiceReady } from '../src/readiness/index.ts';
import type { Assignments, PortlerConfig, ServiceAssignment, ServiceConfig } from '../src/types/index.ts';

describe('normalizeHealthcheck', () => {
  const defaults = { timeoutMs: DEFAULT_HEALTHCHECK_TIMEOUT_MS, intervalMs: DEFAULT_HEALTHCHECK_INTERVAL_MS };

  it('applies default timings and reads snake_case and camelCase timing options', () => {
    assert.equal(normalizeHealthcheck(undefined, 'api'), undefined);
    assert.equal(normalizeHealthcheck(null, 'api'), undefined);
    for (const value of ['none', false]) assert.deepEqual(normalizeHealthcheck(value, 'api'), { type: 'none', ...defaults }, `${value}`);
    const healthcheck = normalizeHealthcheck({ command: 'true' }, 'api');
    assert.equal(healthcheck?.timeoutMs, DEFAULT_HEALTHCHECK_TIMEOUT_MS);
    assert.equal(healthcheck?.intervalMs, DEFAULT_HEALTHCHECK_INTERVAL_MS);
    const snake = normalizeHealthcheck({ timeout_ms: 5000, interval_ms: 100 }, 'api');
    assert.equal(snake?.timeoutMs, 5000, 'timeout_ms');
    assert.equal(snake?.intervalMs, 100, 'interval_ms');
    assert.equal(normalizeHealthcheck({ timeoutMs: 6000 }, 'api')?.timeoutMs, 6000);
    assert.equal(normalizeHealthcheck({ intervalMs: 200 }, 'api')?.intervalMs, 200);
  });

  it('reads type names, infers the type from object keys, and takes test as a command alias', () => {
    for (const [value, type] of [
      ['tcp', 'tcp'],
      ['http', 'http'],
      ['command', 'command'],
      [{ command: 'true' }, 'command'],
      [{ test: 'true' }, 'command'],
      [{ url: 'http://localhost/health' }, 'http'],
      [{}, 'tcp'],
    ] as const) {
      assert.equal(normalizeHealthcheck(value, 'api')?.type, type, JSON.stringify(value));
    }
    assert.equal(normalizeHealthcheck({ test: 'pg_isready' }, 'api')?.command, 'pg_isready');
  });

  it('rejects unknown types and invalid shapes', () => {
    assert.throws(() => normalizeHealthcheck('carrier-pigeon', 'api'), /must be one of: none, tcp, http, command/);
    assert.throws(() => normalizeHealthcheck(42, 'api'), /must be a string or object/);
    assert.throws(() => normalizeHealthcheck({ type: 'websocket' }, 'api'), /must be one of/);
  });
});

function makeService(overrides: Partial<ServiceConfig>): ServiceConfig {
  return {
    name: 'api',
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

function makeConfig(): PortlerConfig {
  return {
    filePath: `${os.tmpdir()}/portler.yml`,
    projectDir: os.tmpdir(),
    useEnv: [],
    env: {},
    host: '127.0.0.1',
    urlHost: 'localhost',
    protocol: 'http',
    portRange: { start: 22500, end: 22999 },
    preferDeclaredPort: false,
    dockerNetwork: 'portler-net',
    volumeRoot: os.tmpdir(),
    volumes: [],
    k8sNamespace: 'portler-test',
    services: {},
  };
}

function makeAssignment(port: number): ServiceAssignment {
  return {
    name: 'api',
    port,
    host: '127.0.0.1',
    urlHost: 'localhost',
    protocol: 'http',
    url: `http://localhost:${port}`,
  };
}

function listen(server: net.Server | http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

async function findFreePort(): Promise<number> {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function withServer(server: net.Server | http.Server, run: (port: number) => Promise<void>): Promise<void> {
  const port = await listen(server);
  try {
    await run(port);
  } finally {
    if (server instanceof http.Server) server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

// A peer that accepts and never sends; the probe may reset it, which is expected.
const silentServer = () => net.createServer((socket) => socket.on('error', () => {}));
const tcpService = (timeoutMs: number) => makeService({ port: 4000, healthcheck: { type: 'tcp', timeoutMs, intervalMs: 25 } });
const dockerService = (timeoutMs: number) =>
  makeService({
    port: 4000,
    docker: { image: 'app', containerName: 'portler-api', volumes: [], env: {} },
    healthcheck: { type: 'tcp', timeoutMs, intervalMs: 25 },
  });
const commandService = (command: string, timeoutMs: number) => makeService({ healthcheck: { type: 'command', command, timeoutMs, intervalMs: 25 } });

const notExited = (): boolean => false;
const commandEnv = { PATH: process.env.PATH ?? '' };

describe('waitForServiceReady', () => {
  it('runs a docker exec check on the engine PORTLER_CONTAINER_ENGINE names', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'portler-engine-'));
    try {
      const podman = path.join(dir, 'podman');
      writeFileSync(podman, `#!/bin/sh\n[ "$1" = exec ] && [ "$2" = db ] && touch ${JSON.stringify(path.join(dir, 'ran'))}\n`, { mode: 0o755 });
      const saved = process.env.PORTLER_CONTAINER_ENGINE;
      process.env.PORTLER_CONTAINER_ENGINE = podman;
      try {
        await waitForServiceReady(makeConfig(), commandService('docker exec db true', 2_000), commandEnv, {}, undefined, notExited);
        // As the presets write it: a reference makes the command run from the env, where the engine must be too.
        rmSync(path.join(dir, 'ran'));
        const db = { ...commandService('docker exec ${self.container} true', 2_000), docker: { image: 'db', containerName: 'db', volumes: [], env: {} } };
        await waitForServiceReady({ ...makeConfig(), services: { api: db } }, db, commandEnv, { api: { ...makeAssignment(4000), containerName: 'db' } }, undefined, notExited);
      } finally {
        if (saved === undefined) delete process.env.PORTLER_CONTAINER_ENGINE;
        else process.env.PORTLER_CONTAINER_ENGINE = saved;
      }
      assert.ok(existsSync(path.join(dir, 'ran')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails at once when an http url resolves to no full http(s) URL, instead of waiting the whole timeout', async () => {
    const service = makeService({ port: 4000, healthcheck: { type: 'http', url: '${self.host}:${self.port}/health', timeoutMs: 30_000, intervalMs: 100 } });
    const started = Date.now();
    await assert.rejects(
      waitForServiceReady({ ...makeConfig(), services: { api: service } }, service, {}, { api: makeAssignment(4000) }, makeAssignment(4000), () => false),
      /healthcheck\.url "\$\{self\.host\}:\$\{self\.port\}\/health" resolved to "(127\.0\.0\.1|localhost):4000\/health", which is not a full http:\/\/ or https:\/\/ URL/,
    );
    assert.ok(Date.now() - started < 5_000, 'no wait for the timeout');
  });

  it('returns immediately for an explicit none check and for a service without a port assignment', async () => {
    const none = makeService({ port: 4000, healthcheck: { type: 'none', timeoutMs: 50, intervalMs: 10 } });
    await waitForServiceReady(makeConfig(), none, {}, {}, makeAssignment(await findFreePort()), notExited);
    await waitForServiceReady(makeConfig(), makeService({}), {}, {}, undefined, notExited);
  });

  it('still checks once when the wait starts after its timeout is used up, as after a slow image pull', async () => {
    await waitForServiceReady(makeConfig(), commandService('true', 1_000), commandEnv, {}, undefined, notExited, 0, undefined, undefined, {}, Date.now() - 10_000);
    await assert.rejects(
      waitForServiceReady(makeConfig(), commandService('false', 1_000), commandEnv, {}, undefined, notExited, 0, undefined, undefined, {}, Date.now() - 10_000),
      /service "api" was not ready after/,
    );
  });

  it('times out when nothing listens on the assigned port', async () => {
    await assert.rejects(
      waitForServiceReady(makeConfig(), tcpService(200), {}, {}, makeAssignment(await findFreePort()), notExited),
      /service "api" was not ready after/,
    );
  });

  it('fails fast when the child exits, naming the detached log and lifting Portler\'s own refusal from it', async () => {
    const port = await findFreePort();
    const service = tcpService(5_000);
    await assert.rejects(waitForServiceReady(makeConfig(), service, {}, {}, makeAssignment(port), () => true), /exited before it became ready/);
    await assert.rejects(
      waitForServiceReady(makeConfig(), service, {}, {}, makeAssignment(port), () => true, 0, '/proj/.portler/logs/api.log'),
      (error: Error) => /Check \/proj\/\.portler\/logs\/api\.log \(or "portler logs api"\) for the cause/.test(error.message) && !/above/.test(error.message),
    );

    // The launch shell refuses before Docker starts anything; detached, that line is only in the log.
    const dir = mkdtempSync(path.join(os.tmpdir(), 'portler-exited-log-'));
    try {
      const logFile = path.join(dir, 'db.log');
      writeFileSync(
        logFile,
        'Unable to find image locally\n' +
          '[portler] error: container "portler-shop--db" exists but is not managed by this service; refusing to remove it. ' +
          'Rename it, remove it yourself, or set container_name.\n',
      );
      await assert.rejects(
        waitForServiceReady(makeConfig(), service, {}, {}, makeAssignment(port), () => true, 0, logFile),
        (error: Error) => {
          assert.match(error.message, /^service "api" exited before it became ready: container "portler-shop--db" exists but is not managed by this service/);
          assert.ok(error.message.includes(`The full output is in ${logFile} (or "portler logs api")`), error.message);
          assert.doesNotMatch(error.message, /\[portler\] error:/, 'the prefix is not repeated inside the message');
          return true;
        },
      );

      writeFileSync(logFile, `${'x'.repeat(9000)}\n${['one', 'two', '', 'three', 'four', 'five', 'six'].join('\n')}\npanic: listen tcp: address already in use\n`);
      await assert.rejects(
        waitForServiceReady(makeConfig(), service, {}, {}, makeAssignment(port), () => true, 0, logFile),
        /exited before it became ready\. The last lines of its log:\n {2}three\n {2}four\n {2}five\n {2}six\n {2}panic: listen tcp: address already in use\nThe full output is in .*db\.log/,
      );
      writeFileSync(logFile, '');
      await assert.rejects(
        waitForServiceReady(makeConfig(), service, {}, {}, makeAssignment(port), () => true, 0, logFile),
        /exited before it became ready\. Check .*db\.log \(or "portler logs api"\) for the cause/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not count a Docker port as ready while the proxy closes every connection', async () => {
    // Docker's port proxy accepts on the published port and closes at once
    // while nothing listens inside the container.
    await withServer(net.createServer((socket) => socket.destroy()), async (port) => {
      assert.equal(await isTcpReady('127.0.0.1', port), true, 'a plain connect is fooled by the proxy');
      assert.equal(await isTcpReady('127.0.0.1', port, 1_000, 100), false);
      await assert.rejects(
        waitForServiceReady(makeConfig(), dockerService(300), {}, {}, makeAssignment(port), notExited, DOCKER_TCP_HOLD_MS),
        /service "api" was not ready after/,
      );
    });
  });

  it('counts a silent Docker peer as ready only when the whole hold fits in the attempt', async () => {
    // A silent peer must stay open for the whole 200 ms hold, which a 25 ms attempt
    // cannot fit, so the answer comes at the deadline.
    await withServer(silentServer(), async (port) => {
      const startedAt = Date.now();
      assert.equal(await isTcpReady('127.0.0.1', port, 25, 200), false);
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 150, `answered after ${elapsed}ms, the hold would have ended at 200ms`);
      assert.equal(await isTcpReady('127.0.0.1', port, 1_000, 100), true, 'with room for the hold the same port is ready');
      await waitForServiceReady(makeConfig(), dockerService(5_000), {}, {}, makeAssignment(port), notExited, DOCKER_TCP_HOLD_MS);
    });
  });

  it('counts a Docker peer that answers and hangs up as ready, even inside a short attempt', async () => {
    // Docker's proxy never sends application data, so bytes from the peer prove a real listener.
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end('220 ready\r\n');
    });
    await withServer(server, async (port) => {
      let startedAt = Date.now();
      assert.equal(await isTcpReady('127.0.0.1', port, 1_000, DOCKER_TCP_HOLD_MS), true);
      assert.ok(Date.now() - startedAt < DOCKER_TCP_HOLD_MS, 'the data settled it before the hold would have ended');
      startedAt = Date.now();
      assert.equal(await isTcpReady('127.0.0.1', port, 25, 200), true);
      assert.ok(Date.now() - startedAt < 150, 'the answer settled it inside the 25 ms window');
      await waitForServiceReady(makeConfig(), dockerService(100), {}, {}, makeAssignment(port), notExited, DOCKER_TCP_HOLD_MS);
    });
  });

  it('lets an exit during the probe win over a late "ready"', async () => {
    // Docker's proxy keeps accepting after the process behind the port dies.
    await withServer(silentServer(), async (port) => {
      let exited = false;
      setTimeout(() => {
        exited = true;
      }, 50);
      await assert.rejects(
        waitForServiceReady(makeConfig(), dockerService(5_000), {}, {}, makeAssignment(port), () => exited, DOCKER_TCP_HOLD_MS),
        /exited before it became ready/,
      );
    });
  });

  it("reads a detached log's refusals from its last MiB, in chunks", () => {
    // The launch shell builds first and checks names afterwards, so a refusal follows any build output.
    const dir = mkdtempSync(path.join(os.tmpdir(), 'portler-exited-scan-'));
    try {
      const logFile = path.join(dir, 'api.log');
      const chunk = 64 * 1024;

      // A CRLF-ended refusal across the first chunk boundary: filler to chunk - 20, the
      // 17-byte prefix and "ab", then "é" split across the two reads.
      const filler = `${'a'.repeat(chunk - 21)}\n`;
      writeFileSync(logFile, `${filler}[portler] error: abé network "portler-shop" is someone else's\r\nbuild output\n`);
      assert.deepEqual(portlerErrorsInLog(logFile), [`abé network "portler-shop" is someone else's`]);

      const noise = `${'step 1/9 : RUN pnpm install --frozen-lockfile '.repeat(20)}\n`.repeat(4_000);
      writeFileSync(
        logFile,
        `${noise}${noise}[portler] error: one\n[portler] error: two\n[portler] error:   \n[portler] error: three\nbuild output\n[portler] error: four\n`,
      );
      assert.deepEqual(portlerErrorsInLog(logFile), ['two', 'three', 'four']);

      writeFileSync(logFile, `[portler] error: early\n${noise}`);
      assert.deepEqual(portlerErrorsInLog(logFile), []);

      // The last MiB below starts at the "[" of a line that began earlier; when the byte
      // before it is a newline, the line is whole and counts.
      const tail = 1024 * 1024;
      const window = `[portler] error: fake\n${'b'.repeat(tail - 45)}\n[portler] error: real\n`;
      assert.equal(Buffer.byteLength(window), tail);
      writeFileSync(logFile, `zzz${window}`);
      assert.deepEqual(portlerErrorsInLog(logFile), ['real']);
      writeFileSync(logFile, `zzz\n${window}`);
      assert.deepEqual(portlerErrorsInLog(logFile), ['fake', 'real']);

      writeFileSync(logFile, `[portler] error: ${'x'.repeat(300 * 1024)}\n[portler] error: next\n`);
      const [long, next] = portlerErrorsInLog(logFile);
      assert.equal(long, `${'x'.repeat(500)}…`);
      assert.equal(next, 'next');

      writeFileSync(logFile, 'boot\n[portler] error: volume is foreign');
      assert.deepEqual(portlerErrorsInLog(logFile), ['volume is foreign']);
      assert.deepEqual(portlerErrorsInLog(path.join(dir, 'missing.log')), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads no more of a detached log than it held when the scan started', { skip: process.platform === 'win32' }, () => {
    // /dev/zero stands in for a log that is still being appended to: its size reads
    // as 0 and a read never reaches end-of-file.
    assert.deepEqual(portlerErrorsInLog('/dev/zero'), []);
  });

  it('still reports a silent container not ready when the healthcheck timeout is under the hold', async () => {
    await withServer(silentServer(), async (port) => {
      await assert.rejects(
        waitForServiceReady(makeConfig(), dockerService(100), {}, {}, makeAssignment(port), notExited, DOCKER_TCP_HOLD_MS),
        /not ready/,
      );
    });
  });

  it('rechecks the deadline when the hold timer fires', async () => {
    // A blocked event loop can fire the hold timer past the attempt deadline. The
    // block starts after the connect (a few ms on loopback) and before the 200 ms hold ends.
    await withServer(silentServer(), async (port) => {
      const startedAt = Date.now();
      const probe = isTcpReady('127.0.0.1', port, 300, 200);
      setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400), 50);
      assert.equal(await probe, false);
      assert.ok(Date.now() - startedAt >= 300, 'the answer came after the deadline the block ran through');
    });
  });

  it('passes an http check for 2xx and 3xx by default, and for listed statuses with accept', async () => {
    let status = 302;
    const server = http.createServer((_request, response) => {
      response.statusCode = status;
      if (status === 302) response.setHeader('location', 'http://127.0.0.1/elsewhere');
      response.end();
    });
    await withServer(server, async (port) => {
      const check = (timeoutMs: number, accept?: number[]) =>
        waitForServiceReady(
          makeConfig(),
          makeService({ port: 4000, healthcheck: { type: 'http', timeoutMs, intervalMs: 25, ...(accept ? { accept } : {}) } }),
          {},
          {},
          makeAssignment(port),
          notExited,
        );
      await check(5_000);
      status = 404;
      await assert.rejects(check(300), /not ready/);
      await check(5_000, [200, 404]);
    });
  });

  it('enforces the overall timeout when an HTTP server accepts but never responds', async () => {
    // The handler leaves every response open.
    await withServer(http.createServer(() => {}), async (port) => {
      const startedAt = Date.now();
      const service = makeService({ port: 4000, healthcheck: { type: 'http', timeoutMs: 150, intervalMs: 25 } });
      await assert.rejects(waitForServiceReady(makeConfig(), service, {}, {}, makeAssignment(port), notExited), /was not ready after/);
      assert.ok(Date.now() - startedAt < 2_000, 'a hanging fetch must be aborted by the configured timeout');
    });
  });

  it('resolves service references in http healthcheck urls', async () => {
    await withServer(http.createServer((_request, response) => response.end('ok')), async (port) => {
      const assignment = makeAssignment(port);
      const service = makeService({ port: 4000, healthcheck: { type: 'http', url: '${api.url}/health', timeoutMs: 5_000, intervalMs: 25 } });
      await waitForServiceReady(makeConfig(), service, {}, { api: assignment }, assignment, notExited);
    });
  });

  it('resolves service references in healthcheck commands', async () => {
    const assignment = makeAssignment(52001);
    const assignments: Assignments = { api: assignment };
    await waitForServiceReady(makeConfig(), commandService('test "${api.port}" = "52001"', 5_000), commandEnv, assignments, assignment, notExited);
  });

  it('enforces the overall timeout on a command healthcheck that never exits', async () => {
    const startedAt = Date.now();
    await assert.rejects(waitForServiceReady(makeConfig(), commandService('sleep 10', 150), commandEnv, {}, undefined, notExited), /was not ready after/);
    assert.ok(Date.now() - startedAt < 2_000, 'a hung healthcheck process group must be killed at timeout');
  });

  it('times out for command healthchecks that keep failing', async () => {
    await assert.rejects(waitForServiceReady(makeConfig(), commandService('exit 1', 200), commandEnv, {}, undefined, notExited), /was not ready after/);
  });
});

describe('healthcheck accept', () => {
  it('parses a list or a single status and rejects anything that is not an http status', () => {
    assert.deepEqual(normalizeHealthcheck({ url: 'http://x', accept: [200, 404] }, 'api')?.accept, [200, 404]);
    assert.deepEqual(normalizeHealthcheck({ url: 'http://x', accept: 204 }, 'api')?.accept, [204]);
    assert.equal(normalizeHealthcheck({ url: 'http://x' }, 'api')?.accept, undefined);
    for (const bad of [[], [99], [600], ['ok'], [200.5]]) {
      assert.throws(() => normalizeHealthcheck({ url: 'http://x', accept: bad }, 'api'), /accept must/);
    }
  });
});

describe('http readiness on a port that fetch refuses', () => {
  it('passes for a service on port 10080, which browsers and fetch block', async (t) => {
    const server = http.createServer((_request, response) => response.end('ok'));
    const bound = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(10080, '127.0.0.1', () => resolve(true));
    });
    if (!bound) return t.skip('port 10080 is in use on this machine');
    try {
      const service = makeService({ port: 10080, healthcheck: { type: 'http', timeoutMs: 2_000, intervalMs: 25 } });
      await waitForServiceReady(makeConfig(), service, {}, {}, makeAssignment(10080), () => false);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('http readiness against a backend that switches protocols', () => {
  it('fails within its timeout instead of waiting forever', async () => {
    // The probe drops the connection after the 101, so a late write may see a reset: ignore it on this side.
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n'));
    });
    await withServer(server, async (port) => {
      const startedAt = Date.now();
      const service = makeService({ port: 4000, healthcheck: { type: 'http', timeoutMs: 300, intervalMs: 25 } });
      await assert.rejects(waitForServiceReady(makeConfig(), service, {}, {}, makeAssignment(port), () => false), /was not ready after/);
      assert.ok(Date.now() - startedAt < 3_000);
    });
  });
});

describe('http readiness request', () => {
  it('sends Accept and User-Agent, which some dev servers answer by', async () => {
    const server = http.createServer((request, response) => {
      response.statusCode = request.headers.accept && request.headers['user-agent'] ? 200 : 404;
      response.end();
    });
    await withServer(server, async (port) => {
      const service = makeService({ port: 4000, healthcheck: { type: 'http', timeoutMs: 2_000, intervalMs: 25 } });
      await waitForServiceReady(makeConfig(), service, {}, {}, makeAssignment(port), () => false);
    });
  });
});
