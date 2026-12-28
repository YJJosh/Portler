/** `projects:`: env values that read a neighbour project, through the real CLI against a small Workler group of two projects. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeProjects } from '../src/config/projects.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));

const API = `port_range: {start: 28000, end: 28029}
services:
  server:
    command: exec sleep 300
    port: 4000
    healthcheck: none
    env: { DB_PASSWORD: hunter2 }
    exports: { dsn: "db://u:\${env.DB_PASSWORD}@x" }
  worker:
    command: exec sleep 300
    healthcheck: none
`;

function webConfig(value = '${api:server.url}', extra = ''): string {
  return `port_range: {start: 28050, end: 28099}
projects:
  api: ../api
services:
  web:
    command: exec sleep 300
    port: 3000
    healthcheck: none
    env:
      API_URL: "${value}"
${extra}`;
}

let root: string;
let group: string;
let web: string;
let api: string;
const running = new Set<string>();

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

function portler(cwd: string, args: string[], env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const inherited = { ...process.env };
  delete inherited.API_URL;
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], {
    cwd, encoding: 'utf8', timeout: 60_000, env: { ...inherited, PORTLER_GLOBAL_DIR: path.join(root, 'global'), ...env },
  });
  return { status, stdout, stderr };
}

function up(dir: string, ...services: string[]): string {
  running.add(dir);
  const result = portler(dir, ['up', '-d', ...services]);
  assert.equal(result.status, 0, result.stderr);
  return urlOf(dir, services[0] ?? 'server');
}

function urlOf(dir: string, service: string): string {
  const { services } = JSON.parse(portler(dir, ['ports', '--json']).stdout) as { services: Array<{ name: string; url: string }> };
  return services.find((entry) => entry.name === service)!.url;
}

function apiUrl(dir: string, ...args: string[]): string | undefined {
  return (JSON.parse(portler(dir, ['env', 'web', '--json', ...args]).stdout) as Record<string, string>).API_URL;
}

/** A clone as `workler add` makes it in `source`. */
async function workspace(source: string, name: string, config: string): Promise<string> {
  const dir = path.join(source, '.workspaces', name);
  await write(path.join(dir, '.git', 'config'), `[workler]\n\troot = ${source}\n\tname = ${name}\n`);
  await write(path.join(dir, 'portler.yml'), config);
  return dir;
}

/** One project's clone in the group workspace `name`. */
async function groupMember(name: string, project: string, config: string): Promise<string> {
  const dir = path.join(group, '.workspaces', name, project);
  await write(path.join(dir, '.git', 'config'), `[workler]\n\troot = ${path.join(group, project)}\n\tname = ${name}\n\tgroup = ${group}\n\tgroupProject = ${project}\n`);
  await write(path.join(dir, 'portler.yml'), config);
  return dir;
}

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-neighbours-')));
});

beforeEach(async () => {
  group = await fs.mkdtemp(path.join(root, 'group-'));
  web = path.join(group, 'web');
  api = path.join(group, 'api');
  await write(path.join(group, '.workler'), 'project web\nproject api\nremote web https://example.com/web.git\nremote api https://example.com/api.git\n');
  for (const [dir, config] of [[web, webConfig()], [api, API]] as const) {
    await write(path.join(dir, '.git', 'config'), '[core]\n\tbare = false\n');
    await write(path.join(dir, 'portler.yml'), config);
  }
});

afterEach(() => {
  for (const dir of running) portler(dir, ['down']);
  running.clear();
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('projects: reading a neighbour', () => {
  it('gives the address the neighbour runs on, says which folder it read, and follows a new port on restart', async () => {
    const first = up(api, 'server');
    running.add(web);
    const started = portler(web, ['up', '-d']);
    assert.equal(started.status, 0, started.stderr);
    assert.match(started.stderr, new RegExp(`project api: ${api}\\n`));
    assert.equal(apiUrl(web), first);

    portler(api, ['down']);
    await write(path.join(api, 'portler.yml'), API.replace('start: 28000, end: 28029', 'start: 28030, end: 28049'));
    const second = up(api, 'server');
    assert.notEqual(second, first);
    assert.equal(portler(web, ['restart', 'web']).status, 0);
    assert.equal(apiUrl(web), second);
  });

  it('writes nothing in the neighbour and gives a container the address of this machine', async () => {
    const url = up(api, 'server');
    const listing = async () => Promise.all((await fs.readdir(path.join(api, '.portler'), { recursive: true })).sort().map(async (name) => {
      const stat = await fs.stat(path.join(api, '.portler', name));
      return `${name} ${stat.mtimeMs}`;
    }));
    const beforeRead = await listing();
    await write(path.join(web, 'portler.yml'), webConfig('${api:server.address}').replace('command: exec sleep 300', 'image: example/web'));
    assert.equal(apiUrl(web), `host.docker.internal:${new URL(url).port}`);
    assert.deepEqual(await listing(), beforeRead);
  });

  it('stops up and restart when the neighbour does not run, with the command to start it; a running service stays up', async () => {
    const hint = new RegExp(`cannot resolve "api:server.url": service "server" of project "api" is not running\\. Start it first: cd ${api} && portler up server`);
    const refused = portler(web, ['up', '-d']);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, hint);

    up(api, 'server');
    running.add(web);
    assert.equal(portler(web, ['up', '-d']).status, 0);
    portler(api, ['down']);
    const restart = portler(web, ['restart', 'web']);
    assert.equal(restart.status, 1);
    assert.match(restart.stderr, hint);
    assert.equal(portler(web, ['ps', '--json']).stdout.includes('"running"'), true);
  });

  it('only warns in env, run and setup, unless setup needs the value', async () => {
    const env = portler(web, ['env', 'web']);
    assert.equal(env.status, 0);
    assert.match(env.stderr, /API_URL is not shown: .*is not running/);
    assert.doesNotMatch(env.stdout, /API_URL/);
    const run = portler(web, ['run', 'web', '--', 'sh', '-c', 'echo "[$API_URL]"'], { API_URL: 'http://old.example.com' });
    assert.equal(run.stdout, '[]\n');
    assert.match(run.stderr, /warning: portler\.yml gives API_URL no value now: .*is not running/);

    await write(path.join(web, 'portler.yml'), webConfig('${api:server.url}', '    setup: echo prepared\n'));
    const setup = portler(web, ['setup']);
    assert.equal(setup.status, 0, setup.stderr);
    assert.match(setup.stdout, /prepared/);
    assert.match(setup.stderr, /warning: portler\.yml gives API_URL no value now/);
    await write(path.join(web, 'portler.yml'), webConfig().replace('API_URL: "${api:server.url}"', 'API_URL: { value: "${api:server.url}", required: true }'));
    assert.match(portler(web, ['setup'], { API_URL: 'http://old.example.com' }).stderr, /required env is missing[^]*API_URL/);
  });

  it('does not need the neighbour for a default: the shell replaces, or for a service that does not read it', async () => {
    await write(path.join(web, 'portler.yml'), webConfig('${api:server.url}', '  docs:\n    command: exec sleep 300\n    healthcheck: none\n'));
    running.add(web);
    assert.equal(portler(web, ['up', '-d', 'docs']).status, 0);
    await write(path.join(web, 'portler.yml'), webConfig().replace('API_URL: "${api:server.url}"', 'API_URL: { default: "${api:server.url}" }'));
    const started = portler(web, ['up', '-d', 'web'], { API_URL: 'https://staging.example.com' });
    assert.equal(started.status, 0, started.stderr);
  });

  it('lets two projects read each other when they start service by service', async () => {
    const reading = (other: string) => `port_range: {start: 28000, end: 28099}
projects: { ${other}: ../${other} }
services:
  first: { command: exec sleep 300, port: 1, healthcheck: none }
  second: { command: exec sleep 300, port: 2, healthcheck: none, env: { OTHER: "\${${other}:first.url}" } }
`;
    await write(path.join(web, 'portler.yml'), reading('api'));
    await write(path.join(api, 'portler.yml'), reading('web'));
    up(web, 'first');
    const url = up(api, 'first', 'second');
    const other = portler(web, ['env', 'second', '--json']);
    assert.equal((JSON.parse(other.stdout) as Record<string, string>).OTHER, url);
  });

  it('reads a running neighbour whose portler.yml is broken by now', async () => {
    const url = up(api, 'server');
    await write(path.join(api, 'portler.yml'), 'services: [');
    assert.equal(apiUrl(web), url);
    await write(path.join(api, 'portler.yml'), API);
  });
});

describe('projects: which folder', () => {
  it('in a workspace of one project, uses the neighbour of its source, never a workspace of this project', async () => {
    const url = up(api, 'server');
    const solo = await workspace(web, 'solo', webConfig());
    await workspace(web, 'api', webConfig());
    const env = portler(solo, ['env', 'web']);
    assert.match(env.stdout, new RegExp(`API_URL=${url}\\n`));
    assert.match(env.stderr, new RegExp(`project api: ${api} \\(next to the checkout this one was made from\\)`));
  });

  it('skips a workspace of this project also for a path into a subfolder, and when the real neighbour is missing', async () => {
    const config = webConfig().replace('../api', '../api/server');
    const neighbour = path.join(api, 'server');
    await write(path.join(neighbour, 'portler.yml'), API);
    const solo = await workspace(web, 'solo', config);
    const other = await workspace(web, 'api', config);
    await write(path.join(other, 'server', 'portler.yml'), API);
    assert.match(portler(solo, ['env', 'web']).stderr, new RegExp(`Start it first: cd ${neighbour} && portler up server`));
    await write(path.join(other, 'server', '.git', 'config'), '[core]\n\tbare = false\n');
    assert.match(portler(solo, ['env', 'web']).stderr, new RegExp(`Start it first: cd ${neighbour} && portler up server`), 'a repository nested in that workspace');

    await write(path.join(solo, 'portler.yml'), webConfig());
    await fs.rename(api, path.join(group, 'away'));
    const env = portler(solo, ['env', 'web']);
    assert.equal(env.status, 0);
    assert.match(env.stderr, new RegExp(`the folder of project "api" is missing: ${api} does not exist`));
  });

  it('in one repository, reads the project in the folder next to it, in a workspace too', async () => {
    const config = webConfig();
    for (const [dir, text] of [['web', config], ['api', API]] as const) await write(path.join(web, 'apps', dir, 'portler.yml'), text);
    const copy = await workspace(web, 'solo', config);
    for (const [dir, text] of [['web', config], ['api', API]] as const) await write(path.join(copy, 'apps', dir, 'portler.yml'), text);
    for (const checkout of [web, copy]) {
      const neighbour = path.join(checkout, 'apps', 'api');
      assert.match(portler(path.join(checkout, 'apps', 'web'), ['env', 'web']).stderr, new RegExp(`Start it first: cd ${neighbour} && portler up server`));
    }
  });

  it('in one repository, finds the project next to a source that is written with a symbolic link', async () => {
    const neighbour = path.join(web, 'apps', 'api');
    await write(path.join(neighbour, 'portler.yml'), API);
    const copy = await workspace(web, 'solo', webConfig());
    const link = path.join(group, 'link');
    await fs.symlink(web, link);
    await write(path.join(copy, '.git', 'config'), `[workler]\n\troot = ${link}\n\tname = solo\n`);
    await write(path.join(copy, 'apps', 'web', 'portler.yml'), webConfig());
    assert.match(portler(path.join(copy, 'apps', 'web'), ['env', 'web']).stderr, new RegExp(`Start it first: cd ${neighbour} && portler up server`));
  });

  it('in a workspace of the whole group, uses the one in the workspace and names the other', async () => {
    up(api, 'server');
    const member = await groupMember('feat', 'web', webConfig());
    const neighbour = await groupMember('feat', 'api', API);
    assert.match(portler(member, ['env', 'web']).stderr, new RegExp(`not running\\. Start it first: cd ${neighbour} && portler up server`));
    const url = up(neighbour, 'server');
    const env = portler(member, ['env', 'web']);
    assert.match(env.stdout, new RegExp(`API_URL=${url}\\n`));
    assert.match(env.stderr, new RegExp(`project api: ${neighbour} \\(next to this checkout; not ${api}\\)`));
  });

  it('in a git worktree elsewhere, uses the neighbour of the main checkout', async () => {
    const url = up(api, 'server');
    const worktree = path.join(root, 'elsewhere', path.basename(group), 'web-fix');
    const gitDir = path.join(web, '.git', 'worktrees', 'web-fix');
    await write(path.join(gitDir, 'commondir'), '../..\n');
    await write(path.join(gitDir, 'gitdir'), `${path.join(worktree, '.git')}\n`);
    await write(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    await write(path.join(worktree, 'portler.yml'), webConfig());
    assert.equal(apiUrl(worktree), url);

    const named = webConfig().replace('../api', path.relative(web, worktree));
    await write(path.join(web, 'portler.yml'), named);
    assert.match(portler(web, ['env', 'web']).stderr, new RegExp(`Start it first: cd ${worktree} && portler up server`), 'the worktree itself as neighbour');
    await write(path.join(worktree, 'portler.yml'), named);
    assert.match(portler(worktree, ['env', 'web']).stderr, /projects\.api is this project itself/);
  });

  it('says how to get a missing folder, with workler clone in a cloned group', async () => {
    const away = path.join(group, 'away');
    await fs.rename(api, away);
    assert.match(portler(web, ['env', 'web']).stderr, new RegExp(`the folder of project "api" is missing: ${api} does not exist\\. Clone its repository to ${api}`));
    await fs.mkdir(path.join(group, '.workler-group'));
    assert.match(portler(web, ['env', 'web']).stderr, new RegExp(`Get it first: cd ${group} && workler clone`));
    await fs.mkdir(api);
    assert.match(portler(web, ['env', 'web']).stderr, new RegExp(`the folder of project "api" has no portler\\.yml: ${api}`));
  });

  it('refuses a project that names itself, also from a workspace', async () => {
    const self = webConfig().replace('../api', '../web');
    await write(path.join(web, 'portler.yml'), self);
    for (const dir of [web, await workspace(web, 'solo', self)]) {
      const env = portler(dir, ['env', 'web']);
      assert.equal(env.status, 1);
      assert.match(env.stderr, /projects\.api is this project itself; read its own services without "api:"/);
    }
  });
});

describe('projects: what can be read', () => {
  it('gives only addresses: no export, env value or container, and nothing of a service in a container', async () => {
    up(api, 'server', 'worker');
    for (const [reference, message] of [
      ['api:server.dsn', /cannot read "dsn" in "api:server\.dsn"\. A service of another project gives only its address: url, /],
      ['api:server.container', /cannot read "container"/],
      ['api:server.prot', /cannot read "prot".*did you mean/],
      ['api:serve.url', /service "serve" of project "api" is not running.*did you mean "server"/],
      ['api:worker.url', /service "worker" of project "api".* runs, but has no address/],
      ['apii:server.url', /"projects:" in portler\.yml has no project "apii".*did you mean "api"/],
      ['backend:server.url', /"projects:" in portler\.yml has no project "backend"\..*If you mean the text/],
      ['api:server', /"\$\{api:server\}" names no value of project "api"/],
    ] as const) {
      await write(path.join(web, 'portler.yml'), webConfig(`\${${reference}}`));
      const env = portler(web, ['env', 'web']);
      assert.match(env.stderr, message);
      assert.doesNotMatch(env.stdout + env.stderr, /hunter2/);
    }

    const pidsFile = path.join(api, '.portler', 'pids.json');
    const recorded = await fs.readFile(pidsFile, 'utf8');
    const pids = JSON.parse(recorded) as { services: Record<string, Record<string, unknown>> };
    await write(path.join(web, 'portler.yml'), webConfig());
    const changed = async (change: Record<string, unknown>) => {
      await fs.writeFile(pidsFile, JSON.stringify({ ...pids, services: { ...pids.services, server: { ...pids.services.server, ...change } } }));
      return portler(web, ['env', 'web']).stderr;
    };
    assert.match(await changed({ dockerContainer: 'api-server' }), /was started in a container; only a service that runs as a local process can be read/);
    assert.match(await changed({ runMode: 'k8s' }), /was started in Kubernetes/);
    assert.match(await changed({ startToken: undefined, startTime: undefined }), /is not running/, 'a record without proof of its process');
    assert.match(await changed({ startToken: 'other', startTime: undefined }), /is not running/, 'a record of another process');
    await fs.writeFile(pidsFile, recorded);

    const stateFile = path.join(api, '.portler', 'state.json');
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { services: Record<string, Record<string, unknown>> };
    const setState = (change: Record<string, unknown>) =>
      fs.writeFile(stateFile, JSON.stringify({ ...state, services: { ...state.services, server: { ...state.services.server, ...change } } }));
    const ipv6 = `http://[::1]:${String(state.services.server!.port)}`;
    await setState({ urlHost: '[::1]', url: ipv6 });
    assert.equal(apiUrl(web), ipv6);
    await write(path.join(web, 'portler.yml'), webConfig('http://${api:server.address}'));
    assert.equal(apiUrl(web), ipv6);
    await write(path.join(web, 'portler.yml'), webConfig());
    for (const change of [{ url: 'http://user:pass@localhost:1' }, { urlHost: 'x$(id)' }, { protocol: 'a b' }]) {
      await setState(change);
      assert.match(portler(web, ['env', 'web']).stderr, /API_URL is not shown: .*its state is incomplete/);
    }
    spawnSync('rm', [stateFile]);
    assert.equal(spawnSync('mkfifo', [stateFile]).status, 0);
    assert.match(portler(web, ['env', 'web']).stderr, /is not running/, 'a FIFO blocks nothing');
  });

  it('follows no link in the neighbour\'s .portler', async () => {
    await fs.symlink(root, path.join(api, '.portler'));
    assert.match(portler(web, ['env', 'web']).stderr, /API_URL is not shown: .*is a symbolic link/);
  });

  it('works only in env values, and leaves other placeholders and escaped references as text', async () => {
    up(api, 'server');
    await write(path.join(web, 'portler.yml'), `${webConfig('$${api:server.url} ${HOST:example.com} ${api:server.port}')}tasks:\n  ask: curl \${api:server.url}\n`);
    assert.equal(apiUrl(web), `\${api:server.url} \${HOST:example.com} ${new URL(urlOf(api, 'server')).port}`);
    const task = portler(web, ['run', 'ask']);
    assert.equal(task.status, 1);
    assert.match(task.stderr, /a value of another project works only in an env value/);
    await write(path.join(web, 'portler.yml'), webConfig('$${api:server} ${API:-example.name} ${api:+x} ${APP:example.com}', 'tasks:\n  greet: echo "${api:-hello.name}"\n'));
    assert.equal(apiUrl(web), '${api:server} ${API:-example.name} ${api:+x} ${APP:example.com}');
    assert.equal(portler(web, ['run', 'greet']).stdout, 'hello.name\n');

    const placeholders = '${api:server.url} ${HOST:mail.host} ${SMTP:-mail.host}';
    await write(path.join(web, 'portler.yml'), `tasks:\n  greet: echo "\${GREETING:-hello.name}"\nservices:\n  web:\n    command: x\n    env: { API_URL: "${placeholders}" }\n`);
    assert.equal(apiUrl(web), placeholders, 'a file without projects: keeps every placeholder');
    assert.equal(portler(web, ['run', 'greet']).stdout, 'hello.name\n');
  });

  it('never puts a development address into a deployment: it must supply the value', async () => {
    const url = up(api, 'server');
    const image = webConfig().replace('command: exec sleep 300', 'image: example/web');
    await write(path.join(web, 'portler.yml'), image);
    const supply = /requires API_URL in production \(read from another project in development only\)/;
    assert.match(portler(web, ['up', '--prod', '-d']).stderr, supply);
    assert.match(portler(web, ['env', '--prod', 'web']).stderr, supply);
    assert.equal(apiUrl(web, '--prod'), undefined);
    for (const args of [[], ['--prod']]) {
      const compose = portler(web, ['compose', 'render', ...args]);
      assert.match(compose.stdout, /API_URL: '\$\{API_URL:\?required\}'/);
      assert.doesNotMatch(compose.stdout, new RegExp(url));
    }
    assert.match(portler(web, ['k8s', 'render', '--prod', '--secret', 'app']).stdout, /name: API_URL\s+valueFrom:\s+secretKeyRef:/);
    assert.match(portler(web, ['k8s', 'render']).stderr, /an address on this machine, which a pod cannot reach/);
    assert.match(portler(web, ['k8s', 'render'], { API_URL: 'https://api.example.com' }).stdout, /https:\/\/api\.example\.com/);

    assert.match(portler(web, ['k8s', 'render'], { API_URL: '' }).stderr, /required env is missing[^]*API_URL/);

    await write(path.join(web, 'portler.yml'), webConfig());
    for (const value of [undefined, '']) {
      const { status, stderr } = portler(web, ['start', '--prod', 'web'], value === undefined ? {} : { API_URL: value });
      assert.equal(status, 1);
      assert.match(stderr, supply);
      assert.doesNotMatch(stderr, /required: true/);
    }
    assert.match(portler(web, ['start', 'web']).stderr, /API_URL: .*this command does not read other projects/);
    assert.match(portler(web, ['start', 'web'], { API_URL: '' }).stderr, /required env is missing[^]*API_URL/);
    for (const [entry, needed] of [['{ required: false }', true], ['""', false]] as const) {
      await write(path.join(web, 'portler.yml'),
        `projects: { api: ../api }\nenv: { API_URL: "\${api:server.url}" }\nservices:\n  web:\n    command: "true"\n    env: { API_URL: ${entry} }\n`);
      const start = portler(web, ['start', 'web'], { API_URL: '' });
      assert.equal(start.status, needed ? 1 : 0, start.stderr);
      if (needed) assert.match(start.stderr, /required env is missing[^]*API_URL/);
    }
    await write(path.join(web, 'portler.yml'), webConfig('${api:server.url}', '    prod: { env: { API_URL: "https://api.example.com" } }\n'));
    assert.equal(apiUrl(web, '--prod'), 'https://api.example.com');

    const digest = `sha256:${'a'.repeat(64)}`;
    await write(path.join(web, 'deploy.json'), JSON.stringify({
      schemaVersion: 1, kind: 'release', name: 'web', version: '1.0.0',
      portler: { path: 'portler.yml', config: image, sha256: createHash('sha256').update(image).digest('hex') },
      images: { web: { repository: 'example/web', digest, ref: `example/web@${digest}` } },
    }));
    for (const args of [[], ['--prod']]) {
      const release = portler(web, ['compose', 'render', '--release', 'deploy.json', ...args]);
      assert.match(release.stdout, /API_URL: '\$\{API_URL:\?required\}'/, release.stderr);
    }
  });
});

describe('projects: the block', () => {
  it('takes only a relative path with "/" for each name', () => {
    assert.deepEqual({ ...normalizeProjects({ api: '../api', 'my_lib-2': './libs/my lib' }) }, { api: { path: '../api' }, 'my_lib-2': { path: './libs/my lib' } });
    assert.equal(normalizeProjects(null), undefined);
    for (const value of ['/srv/api', '~/api', 'C:\\code\\api', '..\\api', '', 3, { path: '../api' }]) {
      assert.throws(() => normalizeProjects({ api: value }), /projects\.api must be the path of the other project's folder, relative to this one and with "\/"/);
    }
    for (const url of ['git@github.com:me/api.git', 'https://github.com/me/api']) {
      assert.throws(() => normalizeProjects({ api: url }), /a repository URL does not belong in portler\.yml/);
    }
    assert.throws(() => normalizeProjects({ 'a.b': '../api' }), /projects\.a\.b: project names use/);
    assert.throws(() => normalizeProjects(['../api']), /projects must be a mapping/);
  });
});
