import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readProcessStartToken } from '../src/process/identity.ts';
import { writePids } from '../src/process/pids.ts';
import './own-global-dir.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
let dir: string;
let projectDir: string;

function portler(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    cwd: projectDir,
    env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
    encoding: 'utf8',
  });
}

before(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-json-')));
  projectDir = path.join(dir, 'project');
  await fs.mkdir(projectDir);
  await fs.writeFile(
    path.join(projectDir, 'portler.yml'),
    [
      'services:',
      '  api:',
      '    command: node -e ""',
      '    port: 3000',
      '    env:',
      '      TOKEN: { value: hidden, secret: true }',
      '      PLAIN: shown',
      '  game:',
      '    command: node -e ""',
      '    port: 4000',
      '    transport: udp',
      'proxy:',
      '  routes:',
      '    "/": api',
      '',
    ].join('\n'),
  );
});

after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('--json', () => {
  it('ports and env print one JSON value, masked like the text, and nothing else on stdout', () => {
    const empty = portler('ports', '--json');
    assert.equal(empty.status, 0, empty.stderr);
    assert.deepEqual(JSON.parse(empty.stdout), { services: [], projectUrl: null });

    const env = portler('env', 'api', '--json');
    assert.equal(env.status, 0, env.stderr);
    const values = JSON.parse(env.stdout) as Record<string, string>;
    assert.equal(values.TOKEN, '***');
    assert.equal(values.PLAIN, 'shown');
    assert.match(values.PORTLER_API_URL!, /^http:\/\/localhost:\d+$/);
    assert.equal((JSON.parse(portler('env', 'api', '--json', '--reveal').stdout) as Record<string, string>).TOKEN, 'hidden');

    const ports = JSON.parse(portler('ports', '--json').stdout) as { services: Array<Record<string, unknown>>; projectUrl: string };
    const byName = Object.fromEntries(ports.services.map((service) => [service.name, service]));
    assert.deepEqual(Object.keys(byName).sort(), ['api', 'game', 'proxy']);
    assert.equal(byName.api!.url, values.PORTLER_API_URL);
    assert.equal(byName.game!.transport, 'udp');
    assert.equal(ports.projectUrl, byName.proxy!.url);
  });

  it('ports lists only the services portler.yml still has', async () => {
    const removed = path.join(dir, 'removed');
    await fs.mkdir(removed);
    const file = path.join(removed, 'portler.yml');
    const service = (name: string) => `  ${name}:\n    command: node -e ""\n    port: 4000\n`;
    await fs.writeFile(file, `services:\n${service('a')}${service('b')}`);
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
        cwd: removed,
        env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
        encoding: 'utf8',
      });
    assert.equal(run('env', 'a').status, 0);
    await fs.writeFile(file, `services:\n${service('a')}`);

    const table = run('ports');
    assert.equal(table.status, 0, table.stderr);
    assert.match(table.stdout, /^a\s+\d+/m);
    assert.doesNotMatch(table.stdout, /^b\s/m);
    const json = JSON.parse(run('ports', '--json').stdout) as { services: Array<{ name: string }> };
    assert.deepEqual(json.services.map(({ name }) => name), ['a']);
  });

  it('env moves a stopped service into a since narrowed port_range instead of reusing its cached port', async () => {
    const narrowed = path.join(dir, 'narrowed');
    await fs.mkdir(narrowed);
    const file = path.join(narrowed, 'portler.yml');
    const services = 'services:\n  a:\n    command: node -e ""\n    port: 4000\n';
    await fs.writeFile(file, `port_range: {start: 31000, end: 31099}\n${services}`);
    const env = () =>
      spawnSync(process.execPath, ['--experimental-strip-types', cli, 'env', 'a', '--json'], {
        cwd: narrowed,
        env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global') },
        encoding: 'utf8',
      });
    const before = Number((JSON.parse(env().stdout) as Record<string, string>).PORTLER_A_PORT);
    assert.ok(before >= 31000 && before <= 31099, `first port ${before}`);
    // The half of the range without the first port.
    const [start, end] = before < 31050 ? [31050, 31099] : [31000, 31049];
    await fs.writeFile(file, `port_range: {start: ${start}, end: ${end}}\n${services}`);
    const result = env();
    assert.equal(result.status, 0, result.stderr);
    const after = Number((JSON.parse(result.stdout) as Record<string, string>).PORTLER_A_PORT);
    assert.ok(after >= start && after <= end, `${after} is outside ${start}-${end}`);
  });

  it('ps lists recorded services with null for what does not apply', async () => {
    assert.deepEqual(JSON.parse(portler('ps', '--json').stdout), { services: [] });
    const token = await readProcessStartToken(process.pid);
    const startedAt = new Date().toISOString();
    await writePids(projectDir, {
      version: 1,
      project: projectDir,
      startedAt,
      services: {
        api: { pid: process.pid, command: 'x', cwd: projectDir, startedAt, port: 51234, url: 'http://localhost:51234', ...(token ? { startToken: token } : {}) },
      },
    });
    const result = portler('ps', '--json');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      services: [
        {
          name: 'api', mode: 'local', prod: false, pid: process.pid, status: 'running', via: 'pid', starting: false, port: 51234, transport: 'tcp',
          url: 'http://localhost:51234', shared: null, container: null, image: null,
        },
      ],
    });
  });

  it('update --check --json reports the newest release for a source checkout, and --json needs --check', async () => {
    const server = http.createServer((request, response) => {
      if (request.url !== '/releases/latest') return response.writeHead(404).end();
      response.writeHead(302, { location: `http://127.0.0.1:${(server.address() as { port: number }).port}/releases/tag/v99.0.0` }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const releases = `http://127.0.0.1:${(server.address() as { port: number }).port}/releases`;
    // Not spawnSync: the server in this process must answer while the command runs.
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ['--experimental-strip-types', cli, 'update', '--check', '--json'], {
        cwd: projectDir,
        env: { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global'), PORTLER_RELEASES_URL: releases },
      }, (error, out, err) => (error ? reject(new Error(err)) : resolve(out)));
    }).finally(() => server.close());
    const current = portler('--version').stdout.trim();
    assert.deepEqual(JSON.parse(stdout), { current, latest: '99.0.0', updateAvailable: true, install: 'source' });
    const without = portler('update', '--json');
    assert.equal(without.status, 2);
    assert.match(without.stderr, /--json only applies to "portler update --check"/);
  });
});

describe('exit codes', () => {
  it('exits 2 for a command line Portler cannot read, and 1 for a failed command', async () => {
    for (const args of [['nope'], ['ps', '--nope'], ['up', '--json'], ['ports', 'api'], ['up', '--file'], ['k8s', 'typo'], ['k8s', 'render', '--namespace', 'dev'], ['volumes', 'fork', '--json'], ['compose', 'typo'], ['env', 'api', 'game'], ['clean', 'api'], ['setup', 'k8s'], ['restart', 'k8s'], ['volumes', 'fork'], ['volumes', 'list', 'x'], ['volumes', 'prune', '--prod'], ['env', 'k8s', 'api', '--prod']]) {
      assert.equal(portler(...args).status, 2, args.join(' '));
    }
    const broken = path.join(dir, 'broken.yml');
    await fs.writeFile(broken, 'services: [\n');
    assert.equal(portler('ports', '--file', broken).status, 1);
    assert.equal(portler('volumes', 'prune', '--prod', '--file', broken).status, 2, 'a flag is refused before the file is read');
  });
});
