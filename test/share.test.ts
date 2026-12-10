import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { parseArgs } from '../src/cli/args.ts';
import { planRestart } from '../src/cli/commands/restart.ts';
import { shareDefault, shareRequest } from '../src/cli/commands/up.ts';
import { loadConfig } from '../src/config/index.ts';
import { localUrl, resolveEnvValue } from '../src/env/index.ts';
import { allocateAssignments } from '../src/ports/allocate.ts';
import { pidInfoFor, writePids } from '../src/process/pids.ts';
import { spawnService } from '../src/process/spawn.ts';
import { stopServices } from '../src/process/stop.ts';
import { buildProxyServerOptions } from '../src/proxy/spawn.ts';
import { isAllowedHost, startProxyServer } from '../src/proxy/server.ts';
import { SHARE_NODE_OPTIONS_ENV, shareForwardSpec, shareWrapperSpawn } from '../src/share/command.ts';
import { checkableAddresses } from '../src/share/ready.ts';
import { startShareForwarder, upstreamHosts } from '../src/share/forwarder.ts';
import { applyShare, chooseShare, isShareSettings, resolveShare } from '../src/share/settings.ts';
import { isTailnetAddress } from '../src/share/tailnet.ts';
import { parseTailscaleStatus } from '../src/share/tailscale.ts';
import type { PidServiceInfo, PortlerConfig, ServiceAssignment, ServiceConfig, ShareSettings } from '../src/types/index.ts';

const TAILSCALE: ShareSettings = {
  target: 'tailscale',
  addresses: ['100.64.0.4', 'fd7a:115c:a1e0::4'],
  urlHost: '100.64.0.4',
  hostNames: ['100.64.0.4', '[fd7a:115c:a1e0::4]', 'lap.tail.example'],
  tailnetOnly: true,
};

function status(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    BackendState: 'Running',
    Self: { DNSName: 'Lap.tail.example.', TailscaleIPs: ['100.64.0.4', 'fd7a:115c:a1e0::4'] },
    CurrentTailnet: { MagicDNSEnabled: true },
    ...overrides,
  };
}

function service(name: string, overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    name, cwd: '.', port: 4000, portEnv: [], env: {}, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http',
    preferDeclaredPort: false, dependsOn: [], ...overrides,
  };
}

function config(services: ServiceConfig[]): PortlerConfig {
  return {
    filePath: '/project/portler.yml', projectDir: '/project', useEnv: [], env: {},
    host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', portRange: { start: 24300, end: 24999 }, preferDeclaredPort: false,
    dockerNetwork: 'portler-net', volumeRoot: '/project', volumes: [], k8sNamespace: 'portler-test',
    services: Object.fromEntries(services.map((entry) => [entry.name, entry])),
  };
}

async function withEnv(name: string, value: string, body: () => void | Promise<void>): Promise<void> {
  const previous = process.env[name];
  process.env[name] = value;
  try {
    await body();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

function entry(share?: ShareSettings): PidServiceInfo {
  return { pid: 1, command: 'x', cwd: '/project', startedAt: '', ...(share ? { share } : {}) };
}

describe('tailnet addresses', () => {
  it('recognizes the Tailscale and Headscale ranges only', () => {
    for (const address of ['100.64.0.4', '100.127.255.254', '::ffff:100.64.0.4', 'fd7a:115c:a1e0::4']) assert.equal(isTailnetAddress(address), true, address);
    for (const address of ['100.128.0.1', '10.10.10.5', '127.0.0.1', 'fd7a:115c:a1e1::4', 'not-an-ip']) assert.equal(isTailnetAddress(address), false, address);
  });
});

describe('tailscale status', () => {
  it('refuses a node that is not running or has no address', () => {
    assert.throws(() => parseTailscaleStatus(status({ BackendState: 'NeedsLogin' })), /not running \(state: NeedsLogin\); log in/);
    assert.throws(() => parseTailscaleStatus(status({ BackendState: 'Stopped' })), /not running \(state: Stopped\)/);
    assert.throws(() => parseTailscaleStatus(status({ Self: { TailscaleIPs: [] } })), /no Tailscale address/);
  });
});

describe('resolveShare', () => {
  const tailscale = async () => parseTailscaleStatus(status());
  const local = () => new Set(['127.0.0.1', '100.64.0.4', 'fd7a:115c:a1e0::4', '192.168.1.20']);

  it('shares on the Tailscale addresses with IP URLs by default', async () => {
    assert.deepEqual(await resolveShare('tailscale', { tailscale, localAddresses: local }), {
      target: 'tailscale',
      addresses: ['100.64.0.4', 'fd7a:115c:a1e0::4'],
      urlHost: '100.64.0.4',
      hostNames: ['100.64.0.4', '[fd7a:115c:a1e0::4]', 'lap.tail.example'],
      tailnetOnly: true,
    });
  });

  it('uses the MagicDNS name for tailscale-dns, and leaves it out or refuses tailscale-dns without MagicDNS', async () => {
    assert.equal((await resolveShare('tailscale-dns', { tailscale, localAddresses: local })).urlHost, 'lap.tail.example');
    for (const tailnet of [{}, { MagicDNSEnabled: false }]) {
      const noDns = async () => parseTailscaleStatus(status({ CurrentTailnet: tailnet }));
      const label = JSON.stringify(tailnet);
      assert.deepEqual((await resolveShare('tailscale', { tailscale: noDns, localAddresses: local })).hostNames, ['100.64.0.4', '[fd7a:115c:a1e0::4]'], label);
      await assert.rejects(resolveShare('tailscale-dns', { tailscale: noDns, localAddresses: local }), /needs MagicDNS/, label);
    }
  });

  it('skips Tailscale addresses no interface has, and refuses when none is left', async () => {
    const v4Only = () => new Set(['100.64.0.4']);
    assert.deepEqual((await resolveShare('tailscale', { tailscale, localAddresses: v4Only })).addresses, ['100.64.0.4']);
    await assert.rejects(resolveShare('tailscale', { tailscale, localAddresses: () => new Set(['127.0.0.1']) }), /userspace networking/);
  });

  it('accepts one address of this machine, and filters peers only for a tailnet one', async () => {
    const lan = await resolveShare('192.168.1.20', { localAddresses: local });
    assert.deepEqual(lan, { target: '192.168.1.20', addresses: ['192.168.1.20'], urlHost: '192.168.1.20', hostNames: ['192.168.1.20'], tailnetOnly: false });
    assert.equal((await resolveShare('100.64.0.4', { localAddresses: local })).tailnetOnly, true);
    await assert.rejects(resolveShare('0.0.0.0', { localAddresses: local }), /every network/);
    await assert.rejects(resolveShare('::', { localAddresses: local }), /every network/);
    await assert.rejects(resolveShare('127.0.0.1', { localAddresses: local }), /loopback/);
    await assert.rejects(resolveShare('10.1.2.3', { localAddresses: local }), /no network interface/);
    await assert.rejects(resolveShare('lan', { localAddresses: local }), /expects "tailscale"/);
  });
});

describe('chooseShare', () => {
  const resolve = async (target: string): Promise<ShareSettings> => ({ ...TAILSCALE, target });

  it('starts private by default and shares on request when nothing runs', async () => {
    assert.equal(await chooseShare([], undefined, undefined, resolve), undefined);
    assert.equal(await chooseShare([], 'none', undefined, resolve), undefined);
    assert.equal((await chooseShare([], 'tailscale', undefined, resolve))?.target, 'tailscale');
  });

  it('keeps a running stack share, with or without the same request, and refuses to change or broaden it', async () => {
    assert.equal(await chooseShare([entry(TAILSCALE)], undefined, undefined, resolve), TAILSCALE);
    assert.equal(await chooseShare([entry(TAILSCALE)], 'tailscale', undefined, resolve), TAILSCALE);
    const refused: Array<[ShareSettings | undefined, string, RegExp]> = [
      [undefined, 'tailscale', /running without --share; run "portler down" first/],
      [TAILSCALE, 'none', /running with --share tailscale/],
      [TAILSCALE, '192.168.1.20', /running with --share tailscale/],
    ];
    for (const [recorded, requested, error] of refused) {
      await assert.rejects(chooseShare([entry(recorded)], requested, undefined, resolve), error, `${recorded?.target} -> ${requested}`);
    }
  });

  it('replays a restart share unless what still runs disagrees', async () => {
    assert.equal(await chooseShare([], undefined, TAILSCALE, resolve), TAILSCALE);
    assert.equal(await chooseShare([entry(TAILSCALE)], undefined, TAILSCALE, resolve), TAILSCALE);
    await assert.rejects(chooseShare([entry()], undefined, TAILSCALE, resolve), /others are running without it/);
  });

  it('validates recorded settings', () => {
    assert.equal(isShareSettings(TAILSCALE), true);
    assert.equal(isShareSettings({ ...TAILSCALE, addresses: [] }), false);
    assert.equal(isShareSettings({ ...TAILSCALE, addresses: ['nope'] }), false);
  });
});

describe('applyShare', () => {
  it('moves shared TCP services to the shared url host and keeps the local one', () => {
    const shared = applyShare(
      config([service('api'), service('db', { share: false }), service('game', { transport: 'udp' }), service('worker', { port: undefined })]),
      TAILSCALE,
    );
    assert.equal(shared.share, TAILSCALE);
    assert.deepEqual([shared.services.api!.urlHost, shared.services.api!.localUrlHost], ['100.64.0.4', 'localhost']);
    for (const name of ['db', 'game', 'worker']) {
      assert.equal(shared.services[name]!.urlHost, 'localhost', name);
      assert.equal(shared.services[name]!.localUrlHost, undefined, name);
    }
  });

  it('builds a forward spec only for a shared port on a specific host, without the addresses the service binds itself', () => {
    const shared = applyShare(
      config([service('api'), service('wide', { host: '0.0.0.0' }), service('db', { share: false }), service('self', { host: '100.64.0.4' })]),
      TAILSCALE,
    );
    const assignment = (name: string, host = '127.0.0.1'): ServiceAssignment => ({ name, port: 52400, host, urlHost: '100.64.0.4', protocol: 'http', url: '' });
    assert.deepEqual(shareForwardSpec(shared, shared.services.api!, assignment('api')), {
      service: 'api', port: 52400, upstream: '127.0.0.1', addresses: TAILSCALE.addresses, tailnetOnly: true,
    });
    assert.equal(shareForwardSpec(shared, shared.services.wide!, assignment('wide', '0.0.0.0')), undefined, 'wildcard');
    assert.equal(shareForwardSpec(shared, shared.services.db!, assignment('db')), undefined, 'share: false');
    assert.equal(shareForwardSpec(config([service('api')]), service('api'), assignment('api')), undefined, 'not shared');
    assert.deepEqual(shareForwardSpec(shared, shared.services.self!, assignment('self', '100.64.0.4'))?.addresses, ['fd7a:115c:a1e0::4'], 'binds one');
    const v4Only = applyShare(config([service('self', { host: '100.64.0.4' })]), { ...TAILSCALE, addresses: ['100.64.0.4'] });
    assert.equal(shareForwardSpec(v4Only, v4Only.services.self!, assignment('self', '100.64.0.4')), undefined, 'binds every shared address');
  });

  it('wraps the service command and moves NODE_OPTIONS aside for the wrapper, out of its arguments', () => {
    const spec = { service: 'api', port: 52400, upstream: '127.0.0.1', addresses: ['100.64.0.4'], tailnetOnly: true };
    const wrapper = shareWrapperSpawn(spec, 'npm run dev', { PATH: '/bin', NODE_OPTIONS: '--require ./otel.js' });
    assert.equal(wrapper.file, process.execPath);
    assert.equal(wrapper.args.at(-3), '__share');
    assert.match(wrapper.args.at(-4)!, /bin[/\\]portler\.(ts|js)$/);
    assert.deepEqual(wrapper.args.slice(-2), [JSON.stringify(spec), 'npm run dev']);
    assert.deepEqual(wrapper.env, { PATH: '/bin', [SHARE_NODE_OPTIONS_ENV]: '--require ./otel.js' });
    assert.deepEqual(shareWrapperSpawn(spec, 'x', { PATH: '/bin', [SHARE_NODE_OPTIONS_ENV]: 'stray' }).env, { PATH: '/bin' });
  });
});

describe('shared references and URLs', () => {
  const api: ServiceAssignment = {
    name: 'api', port: 52400, host: '127.0.0.1', urlHost: '100.64.0.4', localUrlHost: 'localhost', protocol: 'http', url: 'http://100.64.0.4:52400',
  };

  it('gives url the shared address and local_url and address the local one', () => {
    assert.equal(localUrl(api), 'http://localhost:52400');
    assert.equal(localUrl({ ...api, localUrlHost: undefined, url: 'http://localhost:52400' }), 'http://localhost:52400');
    assert.equal(resolveEnvValue('${api.url}', { api }), 'http://100.64.0.4:52400');
    assert.equal(resolveEnvValue('${api.local_url}', { api }), 'http://localhost:52400');
    assert.equal(resolveEnvValue('${api.address}', { api }), 'localhost:52400');
    assert.equal(resolveEnvValue('${api.url_host}', { api }), '100.64.0.4');
  });

  it('lets the proxy listen on the shared addresses and answer for their names, marks share: false routes, and keeps a wildcard proxy off them', () => {
    const db: ServiceAssignment = { name: 'db', port: 52402, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: 'http://localhost:52402' };
    const proxy = (host: string): ServiceAssignment => ({ ...api, name: 'proxy', host, port: 52401, url: '' });
    const proxyConfig = { trustedProxies: [], routes: [{ prefix: '/db', service: 'db' }, { prefix: '/', service: 'api' }], allowedHosts: [] };
    const options = buildProxyServerOptions(proxyConfig, { api, db, proxy: proxy('127.0.0.1') }, TAILSCALE);
    assert.deepEqual(options.shareAddresses, TAILSCALE.addresses);
    assert.equal(options.tailnetOnly, true);
    for (const host of ['100.64.0.4:52401', '[fd7a:115c:a1e0::4]:52401', 'lap.tail.example:52401', 'localhost:52401']) {
      assert.equal(isAllowedHost(host, options.allowedHosts), true, host);
    }
    assert.equal(isAllowedHost('attacker.example:52401', options.allowedHosts), false);
    assert.deepEqual(options.routes.map((route) => [route.service, route.local ?? false]), [['db', true], ['api', false]]);
    assert.deepEqual(buildProxyServerOptions(proxyConfig, { api, db, proxy: proxy('0.0.0.0') }, TAILSCALE).shareAddresses, []);
    assert.equal(buildProxyServerOptions(proxyConfig, { api, db, proxy: proxy('127.0.0.1') }).routes[0]!.local, undefined);
    const onShared = buildProxyServerOptions(proxyConfig, { api, db, proxy: proxy('100.64.0.4') }, TAILSCALE);
    assert.deepEqual([onShared.shareAddresses, onShared.sharedAddresses], [['fd7a:115c:a1e0::4'], TAILSCALE.addresses]);
    assert.deepEqual(buildProxyServerOptions(proxyConfig, { api, db, proxy: proxy('0:0:0:0:0:0:0:0') }, TAILSCALE).shareAddresses, []);
  });
});

describe('--share flag', () => {
  it('parses both spellings, refuses a missing or repeated value, defaults to PORTLER_SHARE, and refuses --share with --prod', async () => {
    assert.equal(parseArgs(['--share', 'tailscale'], 'up').share, 'tailscale');
    assert.equal(parseArgs(['--share=100.64.0.4', 'api'], 'up').share, '100.64.0.4');
    for (const argv of [['--share'], ['--share', '-d']]) assert.throws(() => parseArgs(argv, 'up'), /requires a target/, argv.join(' '));
    assert.throws(() => parseArgs(['--share', 'a', '--share', 'b'], 'up'), /given twice/);

    await withEnv('PORTLER_SHARE', 'tailscale', () => {
      assert.equal(shareRequest({}), undefined);
      assert.equal(shareDefault({}), 'tailscale');
      assert.equal(shareRequest({ share: 'none' }), 'none');
      assert.equal(shareDefault({ prod: true }), undefined);
      assert.equal(shareRequest({ prod: true, share: 'none' }), 'none');
      assert.throws(() => shareRequest({ prod: true, share: 'tailscale' }), /does not apply with --prod/);
    });
  });
});

describe('restart and --share', () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-share-'));
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  db:\n    command: node -e ""\n    port: 3001\n  api:\n    command: node -e ""\n    port: 3000\n    depends_on: [db]\n');
  });

  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  it('replays the recorded share, and refuses a stack that is only partly shared or a replay into production', async () => {
    const rawConfig = await loadConfig(projectDir);
    const plan = (running: Record<string, PidServiceInfo>, overrides: Partial<Parameters<typeof planRestart>[0]> = {}) =>
      planRestart({
        rawConfig, running, runningNow: new Set(['db', 'api']), stopping: ['api'], involved: ['db', 'api'], starting: ['api'],
        requestedMode: 'local', modeExplicit: false, prod: undefined, setup: undefined, images: undefined, volumeSetGiven: false,
        ...overrides,
      });
    const bothShared = { db: entry(TAILSCALE), api: entry(TAILSCALE) };
    const shared = plan(bothShared);
    assert.equal(shared.share, TAILSCALE);
    assert.deepEqual(shared.replayed, ['--share tailscale']);
    assert.equal(plan({ db: entry(), api: entry() }).share, undefined);
    assert.throws(() => plan({ db: entry(), api: entry(TAILSCALE) }), /api was started with --share tailscale and db without it/);
    const everything = ['db', 'api'];
    assert.throws(() => plan(bothShared, { stopping: everything, starting: everything, prod: true }), /does not apply with --prod/);
  });

  it('loads share: false and rejects other values', async () => {
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  db:\n    command: x\n    port: 3001\n    share: false\n');
    assert.equal((await loadConfig(projectDir)).services.db!.share, false);
    await fs.writeFile(path.join(projectDir, 'portler.yml'), 'services:\n  db:\n    command: x\n    port: 3001\n    share: maybe\n');
    await assert.rejects(loadConfig(projectDir), /services\.db\.share must be true or false/);
  });
});

function listen(host: string, port = 0, handler?: (socket: net.Socket) => void): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      (handler ?? ((client: net.Socket) => client.end(`peer ${client.remoteAddress}\n`)))(socket);
    });
    server.once('error', reject);
    server.listen({ host, port }, () => resolve(server));
  });
}

function request(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let data = '';
    socket.on('data', (chunk) => (data += chunk));
    socket.on('end', () => resolve(data.trim()));
    socket.on('close', () => resolve(data.trim()));
    socket.on('error', () => resolve(`error`));
  });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function portOf(server: net.Server): number {
  return (server.address() as net.AddressInfo).port;
}

async function freePort(): Promise<number> {
  const probe = await listen('127.0.0.1');
  const port = portOf(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

// 127.0.0.2 stands in for the shared address: Linux routes all of 127/8 to lo, macOS only has 127.0.0.1.
describe('share forwarder', { skip: process.platform !== 'linux' }, () => {
  it('listens only once the service does, and pipes from the shared address', async () => {
    const port = await freePort();
    const forwarder = startShareForwarder({ service: 'api', port, upstream: '127.0.0.1', addresses: ['127.0.0.2'], tailnetOnly: false });
    try {
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(await request('127.0.0.2', port), 'error', 'nothing listens before the service does');
      const upstream = await listen('127.0.0.1', port);
      try {
        await waitFor(async () => (await request('127.0.0.2', port)).startsWith('peer'));
        assert.equal(await request('127.0.0.2', port), 'peer 127.0.0.2', 'the service sees the shared address, not loopback');
      } finally {
        upstream.close();
      }
    } finally {
      await forwarder.close();
    }
  });

  it('drops peers outside the tailnet when tailnetOnly is set', async () => {
    const upstream = await listen('127.0.0.1');
    const port = portOf(upstream);
    const forwarder = startShareForwarder({ service: 'api', port, upstream: '127.0.0.1', addresses: ['127.0.0.2'], tailnetOnly: true });
    try {
      await waitFor(async () => (await request('127.0.0.2', port)) !== 'error');
      assert.equal(await request('127.0.0.2', port), '', 'a loopback peer is not a tailnet peer');
    } finally {
      await forwarder.close();
      upstream.close();
    }
  });

  it('keeps a half-closed client connection open for the reply', async () => {
    const upstream = await listen('127.0.0.1', 0, (socket) => {
      socket.on('end', () => socket.end('reply\n'));
      socket.resume();
    });
    const port = portOf(upstream);
    const forwarder = startShareForwarder({ service: 'api', port, upstream: '127.0.0.1', addresses: ['127.0.0.2'], tailnetOnly: false });
    try {
      await waitFor(async () => new Promise((resolve) => {
        const probe = net.connect({ host: '127.0.0.2', port }, () => { probe.destroy(); resolve(true); });
        probe.on('error', () => resolve(false));
      }));
      const reply = await new Promise<string>((resolve) => {
        const socket = net.connect({ host: '127.0.0.2', port, allowHalfOpen: true }, () => socket.end('request\n'));
        let data = '';
        socket.on('data', (chunk) => (data += chunk));
        socket.on('close', () => resolve(data.trim()));
        socket.on('error', () => resolve('error'));
      });
      assert.equal(reply, 'reply');
    } finally {
      await forwarder.close();
      upstream.close();
    }
  });

  it('logs an accept error once and keeps listening', async (t) => {
    const upstream = await listen('127.0.0.1');
    const port = portOf(upstream);
    const servers: net.Server[] = [];
    const createServer = net.createServer;
    t.mock.method(net, 'createServer', (...args: Parameters<typeof net.createServer>) => {
      const server = createServer(...args);
      servers.push(server);
      return server;
    });
    const logged: string[] = [];
    t.mock.method(process.stderr, 'write', (chunk: string) => logged.push(chunk) > 0);
    const forwarder = startShareForwarder({ service: 'api', port, upstream: '127.0.0.1', addresses: ['127.0.0.2'], tailnetOnly: false });
    try {
      await waitFor(async () => (await request('127.0.0.2', port)).startsWith('peer'));
      // Node emits an accept failure (e.g. EMFILE) as an error on the listening server.
      const acceptError = () => Object.assign(new Error('accept EMFILE'), { code: 'EMFILE' });
      servers.at(-1)!.emit('error', acceptError());
      servers.at(-1)!.emit('error', acceptError());
      assert.equal(await request('127.0.0.2', port), 'peer 127.0.0.2');
      assert.equal(logged.filter((line) => line.includes('cannot accept a connection on 127.0.0.2 (accept EMFILE); still listening')).length, 1);
    } finally {
      await forwarder.close();
      upstream.close();
    }
  });

  it('polls a service that is slow to open its port less often, says so once, and still shares it', { timeout: 30_000 }, async (t) => {
    const port = await freePort();
    const logged: string[] = [];
    t.mock.method(process.stderr, 'write', (chunk: string) => logged.push(chunk) > 0);
    const forwarder = startShareForwarder({ service: 'api', port, upstream: '127.0.0.1', addresses: ['127.0.0.2'], tailnetOnly: false });
    const waiting = (line: string) => line.includes(`waiting for the service to accept connections on port ${port}`);
    try {
      await waitFor(async () => logged.some(waiting), 15_000);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      assert.equal(logged.filter(waiting).length, 1);
      const upstream = await listen('127.0.0.1', port);
      try {
        await waitFor(async () => (await request('127.0.0.2', port)).startsWith('peer'));
      } finally {
        upstream.close();
      }
    } finally {
      await forwarder.close();
    }
  });

  it('tries both loopback families only for a localhost service', () => {
    assert.deepEqual(upstreamHosts('localhost'), ['127.0.0.1', '::1']);
    assert.deepEqual(upstreamHosts('127.0.0.1'), ['127.0.0.1']);
    assert.deepEqual(upstreamHosts('10.0.0.5'), ['10.0.0.5']);
  });
});

describe('share wrapper', () => {
  const entry = path.join(import.meta.dirname, '..', 'bin', 'portler.ts');
  const spec = JSON.stringify({ service: 'api', port: 52499, upstream: '127.0.0.1', addresses: ['127.0.0.1'], tailnetOnly: false });
  const run = (command: string, env: NodeJS.ProcessEnv = process.env) =>
    spawn(process.execPath, ['--experimental-strip-types', entry, '__share', spec, command], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env });
  const exit = (child: ReturnType<typeof run>) =>
    new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }>((resolve) => {
      let out = '';
      child.stdout!.on('data', (chunk) => (out += chunk));
      child.on('close', (code, signal) => resolve({ code, signal, out: out.trim() }));
    });

  it('gives the service its own NODE_OPTIONS back and exits with its exit code', async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, [SHARE_NODE_OPTIONS_ENV]: '--max-old-space-size=64' };
    delete env.NODE_OPTIONS;
    const result = await exit(run(`printf "%s|%s" "$NODE_OPTIONS" "\${${SHARE_NODE_OPTIONS_ENV}-unset}"; exit 3`, env));
    assert.deepEqual([result.code, result.out], [3, '--max-old-space-size=64|unset']);
  });

  it('stops with its group and exits after the service, by its signal', async () => {
    const child = run('sleep 30');
    const done = exit(child);
    await new Promise((resolve) => setTimeout(resolve, 800));
    process.kill(-child.pid!, 'SIGTERM');
    assert.equal((await done).signal, 'SIGTERM');
  });
});

describe('checking a shared address from this machine', () => {
  it('keeps an address this machine reaches itself, and treats non-refusal socket errors as unreachable', async () => {
    assert.deepEqual(await checkableAddresses(['127.0.0.1']), ['127.0.0.1']);
    assert.deepEqual(await checkableAddresses(['not-a-valid-ip-literal:::']), []);
  });

  it('leaves out an address this machine cannot connect to, and asks once per address', async () => {
    const asked: string[] = [];
    const reaches = async (address: string) => {
      asked.push(address);
      return address !== 'fd7a:115c:a1e0::9';
    };
    assert.deepEqual(await checkableAddresses(['100.64.0.9', 'fd7a:115c:a1e0::9'], reaches), ['100.64.0.9']);
    assert.deepEqual(await checkableAddresses(['100.64.0.9', 'fd7a:115c:a1e0::9'], reaches), ['100.64.0.9']);
    assert.deepEqual(asked, ['100.64.0.9', 'fd7a:115c:a1e0::9']);
  });
});

describe('port allocation with --share', { skip: process.platform !== 'linux' }, () => {
  let globalDir: string;
  let previousGlobalDir: string | undefined;

  beforeEach(async () => {
    previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
    globalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-share-registry-'));
    process.env.PORTLER_GLOBAL_DIR = globalDir;
  });

  afterEach(async () => {
    if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
    else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
    await fs.rm(globalDir, { recursive: true, force: true });
  });

  it('skips a port that is free on loopback but taken on the shared address', async () => {
    const taken = await listen('127.0.0.2');
    const port = portOf(taken);
    try {
      const base = config([service('api')]);
      const local = { ...base, portRange: { start: port, end: port + 50 } };
      const shared = applyShare(local, { ...TAILSCALE, addresses: ['127.0.0.2'], urlHost: '127.0.0.2' });
      const state = {
        version: 1 as const, project: base.projectDir, updatedAt: '',
        services: { api: { name: 'api', port, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: '' } },
      };
      const assignments = await allocateAssignments(shared, state, ['api'], new Set());
      assert.notEqual(assignments.api!.port, port);
      assert.equal(assignments.api!.url, `http://127.0.0.2:${assignments.api!.port}`);
      assert.equal(assignments.api!.localUrlHost, 'localhost');
    } finally {
      taken.close();
    }
  });
});

describe('a shared service under spawn and stop', { skip: process.platform !== 'linux', timeout: 20_000 }, () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-share-stop-'));
  });

  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  async function startShared(command: string) {
    const port = await freePort();
    const api = service('api', { command, port, portEnv: ['PORT'] });
    const shared = applyShare({ ...config([api]), projectDir, filePath: path.join(projectDir, 'portler.yml') }, { ...TAILSCALE, addresses: ['127.0.0.2'], urlHost: '127.0.0.2', tailnetOnly: false });
    const assignment: ServiceAssignment = { name: 'api', port, host: '127.0.0.1', urlHost: '127.0.0.2', localUrlHost: 'localhost', protocol: 'http', url: '' };
    const env = { ...process.env, PORT: String(port) } as Record<string, string>;
    const child = spawnService(shared, shared.services.api!, env, new Set(), assignment, { api: assignment }, false);
    const info = await pidInfoFor(shared, shared.services.api!, child, assignment);
    await writePids(projectDir, { version: 1, project: projectDir, startedAt: '', services: { api: info } });
    return { child, port };
  }

  // A client that resets before the reply makes an unhandled socket error, which would crash the service.
  const server = `node -e 'require("net").createServer((s) => { s.on("error", () => {}); s.end("hi"); }).listen(+process.env.PORT, "127.0.0.1")'`;

  it('down stops the wrapper, the service and the forwarder as one group', async () => {
    const { child, port } = await startShared(server);
    // The wrapper and the service each start a Node process, which a busy machine can slow past 5 s.
    await waitFor(async () => (await request('127.0.0.2', port)) === 'hi', 15_000);
    const result = await stopServices(projectDir);
    assert.deepEqual(result.stopped, ['api']);
    assert.deepEqual([result.unverified, result.failures], [[], []]);
    assert.equal(await request('127.0.0.2', port), 'error');
    assert.equal(await request('127.0.0.1', port), 'error');
    assert.ok(child.exitCode !== null || child.signalCode !== null);
  });

  it('ends with the service, so a crashed service leaves nothing for stop to doubt', async () => {
    const { child, port } = await startShared(`${server.replace(/'$/, '; setTimeout(() => process.exit(4), 1500)\'')}`);
    const [code] = await once(child, 'exit');
    assert.equal(code, 4);
    assert.equal(await request('127.0.0.2', port), 'error');
    const result = await stopServices(projectDir);
    assert.deepEqual([result.unverified, result.failures], [[], []]);
  });
});

describe('a proxy on every address with --share', { skip: process.platform !== 'linux' }, () => {
  it('refuses share: false routes on connections to a shared address only', async () => {
    const upstream = http.createServer((_req, res) => res.end('local service'));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;
    const proxy = await startProxyServer({
      host: '0.0.0.0',
      port: 0,
      routes: [{ prefix: '/', service: 'db', host: '127.0.0.1', port: upstreamPort, local: true }],
      allowedHosts: ['127.0.0.2'],
      trustedProxies: [],
      shareAddresses: [],
      sharedAddresses: ['127.0.0.2'],
      tailnetOnly: false,
    });
    const port = (proxy.address() as net.AddressInfo).port;
    const get = (host: string) =>
      new Promise<number>((resolve) => http.get({ host, port, path: '/' }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on('error', () => resolve(-1)));
    try {
      assert.equal(await get('127.0.0.1'), 200);
      assert.equal(await get('127.0.0.2'), 403);
    } finally {
      proxy.close();
      upstream.close();
    }
  });
});
