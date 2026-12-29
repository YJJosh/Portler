import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { findConfigFile, loadBaseEnv, loadConfig, NoServicesError, resolveServiceCwd } from '../src/config/loader.ts';
import { checkPortlerVersion, versionWarning } from '../src/config/portler-version.ts';
import { UnknownConfigError } from '../src/update/hint.ts';
import { normalizeHealthcheck } from '../src/config/healthcheck.ts';
import { DEFAULT_PORT_RANGE, VERSION } from '../src/constants.ts';
import './own-global-dir.ts';

const tempDirs: string[] = [];

async function makeProject(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-project-'));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), content, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('findConfigFile', () => {
  it('finds portler.yml or portler.yaml, or an explicit file, and names what is missing', async () => {
    const ymlDir = await makeProject({ 'portler.yml': 'services:\n  api:\n    port: 3000\n', 'custom.yml': 'services: {}\n' });
    assert.equal(await findConfigFile(ymlDir), path.join(ymlDir, 'portler.yml'));
    assert.equal(await findConfigFile(ymlDir, 'custom.yml'), path.join(ymlDir, 'custom.yml'));
    await assert.rejects(findConfigFile(ymlDir, 'missing.yml'), /config file not found/);

    const yamlDir = await makeProject({ 'portler.yaml': 'services:\n  api:\n    port: 3000\n' });
    assert.equal(await findConfigFile(yamlDir), path.join(yamlDir, 'portler.yaml'));
    await assert.rejects(findConfigFile(await makeProject({})), /could not find portler\.yml/);
  });
});

describe('a portler.yml without services', () => {
  it('loads with tasks, a top-level runtime or setup for a command that allows it, and fails otherwise saying what the file has', async () => {
    const tasksOnly = await makeProject({ 'portler.yml': 'tasks:\n  lint: echo lint\n' });
    const config = await loadConfig(tasksOnly, undefined, { allowNoServices: true });
    assert.deepEqual(Object.keys(config.services), []);
    assert.deepEqual(Object.keys(config.tasks ?? {}), ['lint']);
    await assert.rejects(loadConfig(tasksOnly), (error: Error) => {
      assert.ok(error instanceof NoServicesError);
      assert.equal(error.message, 'portler.yml has no services, which this command needs. It only has "tasks:"; use portler run <task>');
      return true;
    });
    const runtimeAndSetup = await makeProject({ 'portler.yml': 'runtime: [node@24]\nsetup: [echo hi]\nservices: {}\n' });
    assert.equal((await loadConfig(runtimeAndSetup, undefined, { allowNoServices: true })).runtime?.[0], 'node@24');
    await assert.rejects(loadConfig(runtimeAndSetup), /It only has "runtime:" and "setup:"; use portler exec -- <command> or portler setup$/);
    const all = await makeProject({ 'portler.yml': 'tasks: {a: echo}\nruntime: node@24\nsetup: echo hi\n' });
    await assert.rejects(loadConfig(all), /It only has "tasks:", "runtime:" and "setup:"; use portler run <task>, portler exec -- <command> or portler setup$/);
  });

  it('still refuses a file with nothing to do, or services that are not a mapping', async () => {
    for (const text of ['env:\n  A: b\n', 'services: {}\ntasks: {}\n', 'services:\nruntime: []\n']) {
      await assert.rejects(loadConfig(await makeProject({ 'portler.yml': text }), undefined, { allowNoServices: true }), /^Error: portler\.yml must contain a top-level "services:" mapping with at least one service, or "tasks:", a top-level "runtime:" or "setup:"$/, text);
    }
    await assert.rejects(loadConfig(await makeProject({ 'portler.yml': 'services: [api]\ntasks:\n  a: echo\n' }), undefined, { allowNoServices: true }), /must contain a top-level "services:" mapping/);
  });
});

describe('loadConfig', () => {
  it('loads and normalizes a realistic config, with root host settings services can override', async () => {
    const dir = await makeProject({
      'portler.yml': [
        'use_env: .env',
        'prefer_declared_port: true',
        'url_host: dev.local',
        'protocol: https',
        'services:',
        '  postgres:',
        '    image: postgres:16-alpine',
        '    port: 5432',
        '    healthcheck:',
        '      command: pg_isready',
        '  backend:',
        '    command: npm run dev',
        '    cwd: backend',
        '    port: 4000',
        '    port_env: PORT',
        '    prefer_declared_port: false',
        '    host: 0.0.0.0',
        '    protocol: http',
        '    depends_on:',
        '      - postgres',
        '    env:',
        '      DATABASE_URL: postgres://app@localhost:${postgres.port}/app',
        '',
      ].join('\n'),
    });

    const config = await loadConfig(dir);

    assert.equal(config.projectDir, dir);
    assert.equal(config.filePath, path.join(dir, 'portler.yml'));
    assert.deepEqual(config.useEnv, ['.env']);
    assert.deepEqual(config.portRange, DEFAULT_PORT_RANGE);
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.urlHost, 'dev.local');
    assert.equal(config.protocol, 'https');

    const postgres = config.services.postgres!;
    assert.equal(postgres.port, 5432);
    assert.ok(postgres.docker, 'image should make postgres a Docker service');
    assert.equal(postgres.docker.image, 'postgres:16-alpine');
    assert.equal(postgres.healthcheck?.type, 'command');
    assert.equal(postgres.healthcheck?.command, 'pg_isready');
    assert.equal(postgres.preferDeclaredPort, true, 'root prefer_declared_port should apply');
    assert.deepEqual([postgres.host, postgres.urlHost, postgres.protocol], ['127.0.0.1', 'dev.local', 'https'], 'root host settings should apply');

    const backend = config.services.backend!;
    assert.equal(backend.command, 'npm run dev');
    assert.equal(backend.cwd, 'backend');
    assert.deepEqual(backend.portEnv, ['PORT']);
    assert.equal(backend.preferDeclaredPort, false, 'service override should win');
    assert.deepEqual([backend.host, backend.protocol], ['0.0.0.0', 'http'], 'service host settings should win');
    assert.deepEqual(backend.dependsOn, [{ service: 'postgres', condition: 'ready' }]);
    assert.equal(backend.docker, undefined);
    assert.equal(resolveServiceCwd(config, backend), path.join(dir, 'backend'));
  });

  it('parses port ranges from port_range or port_start/port_end', async () => {
    const dir = await makeProject({
      'portler.yml': ['port_range:', '  start: 40000', '  end: 40100', 'services:', '  api:', '    port: 3000', ''].join('\n'),
    });
    assert.deepEqual((await loadConfig(dir)).portRange, { start: 40000, end: 40100 });

    const flatDir = await makeProject({
      'portler.yml': ['port_start: 41000', 'port_end: 41100', 'services:', '  api:', '    port: 3000', ''].join('\n'),
    });
    assert.deepEqual((await loadConfig(flatDir)).portRange, { start: 41000, end: 41100 });
  });

  it('rejects invalid ports, ranges, names and references, naming the key', async () => {
    const cases: Array<[string, RegExp]> = [
      ['port_range:\n  start: 5000\n  end: 4000\nservices:\n  api:\n    port: 3000\n', /invalid port range 5000-4000/],
      ['port_range:\n  start: 0\n  end: 100\nservices:\n  api:\n    command: x\n', /port_range\.start must be a port between 1 and 65535/],
      ['port_start: 0\nport_end: 100\nservices:\n  api:\n    command: x\n', /port_start must be a port between 1 and 65535/],
      ['port_start: 1\nport_end: 99999\nservices:\n  api:\n    command: x\n', /port_end must be a port between 1 and 65535/],
      ['host: 127.0.0.1\n', /must contain a top-level "services:" mapping/],
      ['services:\n', /must contain a top-level "services:" mapping/],
      ['services:\n  docker:\n    port: 3000\n', /service name "docker" is reserved/],
      ['services:\n  api:\n    port: 3000\n    depends_on:\n      - ghost\n', /depends on unknown service "ghost"/],
      ['services:\n  api:\n    port: soon\n', /services\.api\.port must be a whole number such as 5080, got the text "soon"$/],
      ['services:\n  api:\n    command: x\n    port: "5080"\n', /services\.api\.port must be a whole number such as 5080, got the text "5080" \(write it without quotes\)$/],
      ['services:\n  api:\n    command: x\n    port: "50.5"\n', /services\.api\.port must be a whole number such as 5080, got the text "50\.5"$/],
      ['services:\n  api:\n    command: x\n    port: 50.5\n', /services\.api\.port must be a whole number such as 5080, got 50\.5$/],
      ['services:\n  api:\n    command: x\n    port: [5080]\n', /services\.api\.port must be a whole number such as 5080, got a list$/],
      ['services:\n  api:\n    command: x\n    port: 0\n', /services\.api\.port must be a port between 1 and 65535, got 0/],
      ['services:\n  api:\n    command: x\n    port: -1\n', /must be a port between 1 and 65535/],
      ['services:\n  api:\n    command: x\n    port: 70000\n', /must be a port between 1 and 65535/],
      ['services:\n  api:\n    command: x\n    port: 1e20\n', /services\.api\.port must be a port between 1 and 65535, got 100000000000000000000$/],
      ['services:\n  api:\n    command: x\n    port: 3000\n    port_env: [app.port]\n', /port_env "app\.port" is not an env variable name/],
      ['services:\n  api:\n    image: example/api\n    k8s:\n      replicas: 2\n', /services\.api\.k8s\.replicas is not a portler\.yml key anymore: .*Remove it, and set the number in the cluster \("kubectl scale .*or in the tool that deploys/],
      ['services:\n  api:\n    command: x\n    port: 3000\n    healthcheck: {timeout_ms: 9007199254740992}\n', /timeout_ms must be between -9007199254740991 and 9007199254740991, got 9007199254740992/],
      ['services:\n  api:\n    command: x\n    port: 3000\n    healthcheck: {timeout_ms: -9007199254740992}\n', /timeout_ms must be between -9007199254740991 and 9007199254740991, got -9007199254740992/],
    ];
    for (const [yaml, error] of cases) {
      await assert.rejects(loadConfig(await makeProject({ 'portler.yml': yaml })), error, yaml);
    }
  });

  it('rejects healthcheck durations of 0, below 0, or past the 32-bit Node timer limit', () => {
    const cases: Array<[Record<string, number>, RegExp]> = [
      [{ interval_ms: 0 }, /services\.api\.healthcheck\.interval_ms must be greater than 0/],
      [{ timeout_ms: 0 }, /must be greater than 0/],
      [{ timeout_ms: -1 }, /must be greater than 0/],
      [{ intervalMs: -5 }, /must be greater than 0/],
      [{ timeoutMs: -5 }, /must be greater than 0/],
      [{ interval_ms: 2_147_483_648 }, /must not exceed 2147483647ms/],
    ];
    for (const [raw, error] of cases) assert.throws(() => normalizeHealthcheck(raw, 'api'), error, JSON.stringify(raw));
  });

  it('rejects path/prototype-unsafe service names before they can become log paths or record keys', async () => {
    for (const serviceName of ['../../outside', '__proto__', 'has space', '💥']) {
      const dir = await makeProject({
        'portler.yml': ['services:', `  "${serviceName}":`, '    command: x', ''].join('\n'),
      });
      await assert.rejects(loadConfig(dir), /invalid service name/);
    }
  });

  it('rejects service names every JavaScript object already has', async () => {
    for (const serviceName of ['constructor', 'toString', 'valueOf']) {
      const dir = await makeProject({ 'portler.yml': `services: {${serviceName}: {command: x, port: 3000}}\n` });
      await assert.rejects(loadConfig(dir), new RegExp(`service name "${serviceName}" is reserved`));
    }
  });

  it('rejects a service whose generated env names are those of the proxy', async () => {
    for (const serviceName of ['PROXY', 'proxy-']) {
      const dir = await makeProject({ 'portler.yml': `services: {${serviceName}: {command: x, port: 3000}}\nproxy: {routes: {/: ${serviceName}}}\n` });
      await assert.rejects(loadConfig(dir), new RegExp(`service name "${serviceName}" is reserved when a proxy block exists`));
      await fs.writeFile(path.join(dir, 'portler.yml'), `services: {${serviceName}: {command: x, port: 3000}}\n`);
      assert.ok((await loadConfig(dir)).services[serviceName]);
    }
  });

  it('rejects service names that collapse onto the same generated env prefix', async () => {
    for (const [left, right, prefix] of [
      ['api-main', 'api_main', 'API_MAIN'],
      // buildGeneratedEnv strips trailing punctuation, so `api-` collides with `api`.
      ['api', 'api-', 'API'],
    ]) {
      const dir = await makeProject({
        'portler.yml': ['services:', `  ${left}:`, '    port: 3000', `  ${right}:`, '    port: 3001', ''].join('\n'),
      });
      await assert.rejects(loadConfig(dir), new RegExp(`both generate PORTLER_${prefix}_\\*`));
    }
  });

  it('rejects explicit healthchecks that cannot probe anything', async () => {
    const command = await makeProject({
      'portler.yml': ['services:', '  api:', '    command: x', '    healthcheck: command', ''].join('\n'),
    });
    await assert.rejects(loadConfig(command), /healthcheck\.command is required/);

    const tcp = await makeProject({
      'portler.yml': ['services:', '  api:', '    command: x', '    healthcheck: tcp', ''].join('\n'),
    });
    await assert.rejects(loadConfig(tcp), /type "tcp" requires services\.api\.port/);

    const http = await makeProject({
      'portler.yml': ['services:', '  api:', '    command: x', '    healthcheck: http', ''].join('\n'),
    });
    await assert.rejects(loadConfig(http), /type "http" requires a url or services\.api\.port/);
  });

  it('refuses an http healthcheck url that is only a path, which no check can reach', async () => {
    for (const url of ['/', '/health']) {
      const dir = await makeProject({
        'portler.yml': ['services:', '  web:', '    command: x', '    port: 8000', '    healthcheck:', '      type: http', `      url: ${url}`, ''].join('\n'),
      });
      await assert.rejects(
        loadConfig(dir),
        new RegExp(`services\\.web\\.healthcheck\\.url "${url}" is only a path; give a full URL such as "http://localhost:\\$\\{self\\.port\\}${url}", or leave out url`),
      );
    }
    const portless = await makeProject({ 'portler.yml': 'services:\n  web:\n    command: x\n    healthcheck: {url: /health}\n' });
    await assert.rejects(loadConfig(portless), /url "\/health" is only a path; give a full URL such as "http:\/\/localhost:8080\/health"$/, 'no self.port to suggest without a port');
  });

  it('refuses an http healthcheck url without http:// or https://, or without a host', async () => {
    const cases: Array<[string, RegExp]> = [
      ['healthz', /url "healthz" has no http:\/\/ or https:\/\/, so no check can reach it; give a full URL such as "http:\/\/localhost:\$\{self\.port\}\/healthz"/],
      ['localhost:3000/x', /url "localhost:3000\/x" has no http:\/\/ or https:\/\/.*"http:\/\/localhost:3000\/x"/],
      ['"not a url"', /url "not a url" has no http:\/\//],
      ['ftp://x/', /url "ftp:\/\/x\/" uses ftp:\/\/; an http healthcheck needs http:\/\/ or https:\/\//],
      ['http:///x', /url "http:\/\/\/x" has no host; give a full URL such as "http:\/\/localhost:\$\{self\.port\}\/x"/],
      ['"http://:3000/x"', /url "http:\/\/:3000\/x" has no host; give a full URL such as "http:\/\/localhost:\$\{self\.port\}\/x"/],
      ['"http://?q=1"', /url "http:\/\/\?q=1" has no host/],
      ['api.internal/health', /url "api\.internal\/health" has no http:\/\/.*"http:\/\/api\.internal\/health"/],
    ];
    for (const [url, expected] of cases) {
      const dir = await makeProject({
        'portler.yml': ['services:', '  web:', '    command: x', '    port: 8000', '    healthcheck:', '      type: http', `      url: ${url}`, ''].join('\n'),
      });
      await assert.rejects(loadConfig(dir), expected, url);
    }
    for (const url of ['HTTP://localhost:${self.port}/x', 'https://example.test', '"${self.url}/health"', 'http://${self.host}:${self.port}', 'self.url', 'web.local_url']) {
      const dir = await makeProject({
        'portler.yml': ['services:', '  web:', '    command: x', '    port: 8000', '    healthcheck:', '      type: http', `      url: ${url}`, ''].join('\n'),
      });
      await loadConfig(dir);
    }
    const portless = await makeProject({ 'portler.yml': 'services:\n  web:\n    command: x\n    healthcheck: {url: healthz}\n' });
    await assert.rejects(loadConfig(portless), /give a full URL such as "http:\/\/localhost:8080\/healthz"$/, 'no self.port to suggest without a port');
  });

  it('rejects managed volume names that normalize ambiguously', async () => {
    const unicode = await makeProject({
      'portler.yml': ['services:', '  db:', '    image: postgres', "    volumes: ['@💥:/data']", ''].join('\n'),
    });
    await assert.rejects(loadConfig(unicode), /must contain at least one ASCII letter or digit/);

    const collision = await makeProject({
      'portler.yml': [
        'services:',
        '  one:',
        '    image: postgres',
        "    volumes: ['@foo bar:/data']",
        '  two:',
        '    image: postgres',
        "    volumes: ['@foo@bar:/data']",
        '',
      ].join('\n'),
    });
    await assert.rejects(loadConfig(collision), /both normalize to "foo-bar"/);
  });

});

describe('loadBaseEnv', () => {
  it('merges use_env files in order, later files winning, and skips missing ones only when allowed', async () => {
    const dir = await makeProject({
      'portler.yml': ['use_env:', '  - .env', '  - .env.missing', '  - .env.local', 'services:', '  api:', '    port: 3000', ''].join('\n'),
      '.env': 'SHARED=base\nBASE_ONLY=1\n',
      '.env.local': 'SHARED=local\n',
    });
    const config = await loadConfig(dir);
    await assert.rejects(loadBaseEnv(config), /env file "\.env\.missing" listed in use_env was not found/);
    assert.deepEqual(await loadBaseEnv(config, { allowMissing: true }), { SHARED: 'local', BASE_ONLY: '1' });
  });
});

describe('proxy bind and trust configuration', () => {
  const services = 'services:\n  web:\n    command: node server.js\n    port: 3000\n';

  it('defaults to the root host and trusts no peers, or loads an independent bind and canonical exact-IP allowlist', async () => {
    const defaults = await loadConfig(await makeProject({ 'portler.yml': `${services}host: 127.0.0.1\nproxy:\n  routes: {/: web}\n` }));
    assert.equal(defaults.proxy?.host, undefined);
    assert.deepEqual(defaults.proxy?.trustedProxies, []);

    const dir = await makeProject({ 'portler.yml': `${services}host: 127.0.0.1\nproxy:\n  host: 0.0.0.0\n  trusted_proxies: [127.0.0.1, "::ffff:192.0.2.1", "2001:0db8:0:0::1"]\n  routes: {/: web}\n` });
    const config = await loadConfig(dir);
    assert.equal(config.proxy?.host, '0.0.0.0');
    assert.equal(config.services.web?.host, '127.0.0.1');
    assert.deepEqual(config.proxy?.trustedProxies, ['127.0.0.1', '192.0.2.1', '2001:db8::1']);
  });

  it('rejects non-IP trust entries, non-array allowlists, and empty or non-string bind addresses', async () => {
    for (const value of ['["*"]', '[localhost]', '[127.0.0.0/8]', '["::1/128"]', '["[::1]"]', '["fe80::1%lo0"]', '["127.0.0.1:443"]', '[" 127.0.0.1"]', '[42]', '127.0.0.1', 'true']) {
      const dir = await makeProject({ 'portler.yml': `${services}proxy:\n  routes: {/: web}\n  trusted_proxies: ${value}\n` });
      await assert.rejects(loadConfig(dir), /proxy.trusted_proxies must be an array of exact IPv4 or IPv6 addresses/, value);
    }
    for (const value of ['""', '42', '" 0.0.0.0 "']) {
      const dir = await makeProject({ 'portler.yml': `${services}proxy:\n  routes: {/: web}\n  host: ${value}\n` });
      await assert.rejects(loadConfig(dir), /proxy.host must be/, value);
    }
  });
});

describe('unknown keys', () => {
  it('refuses a typo at the top level or in a service, with a suggestion, and allows x- notes', async () => {
    const load = async (text: string) => loadConfig(await makeProject({ 'portler.yml': text }));
    await assert.rejects(load('services:\n  api:\n    comand: echo hi\n'), /unknown key "services\.api\.comand" \(did you mean "command"\?\)/);
    await assert.rejects(load('services:\n  api:\n    command: x\n    helthcheck: x\n'), /unknown key "services\.api\.helthcheck" \(did you mean "healthcheck"\?\)/);
    await assert.rejects(load('servics:\n  api: {command: x}\nservices:\n  api: {command: x}\n'), /unknown key "servics" \(did you mean "services"\?\)/);
    await assert.rejects(load('services:\n  db: {command: x}\n  api:\n    command: x\n    depend_on: [db]\n'), /unknown key "services\.api\.depend_on" \(did you mean "depends_on"\?\)/);
    const config = await load('x-owner: team-a\nservices:\n  api:\n    command: x\n    x-note: kept out\n');
    assert.equal(config.services.api!.command, 'x');
  });

  it('refuses a typo in every nested block, naming the full path and the closest key', async () => {
    const load = async (text: string) => loadConfig(await makeProject({ 'portler.yml': text }));
    const api = (keys: string) => `services:\n  db: {image: postgres}\n  api:\n    command: x\n    port: 3000\n${keys}`;
    const cases: Array<[string, string, string]> = [
      [api('    healthcheck: {intervall_ms: 5}\n'), 'services.api.healthcheck.intervall_ms', 'interval_ms'],
      [api('    ready: {tmeout_ms: 5}\n'), 'services.api.healthcheck.tmeout_ms', 'timeout_ms'],
      [api('    docker: {imagee: node}\n'), 'services.api.docker.imagee', 'image'],
      [api('    docker: {build: {contxt: .}}\n'), 'services.api.docker.build.contxt', 'context'],
      [api('    build: {contxt: .}\n'), 'services.api.build.contxt', 'context'],
      [api('    k8s: {volum: 1Gi}\n'), 'services.api.k8s.volum', 'volume'],
      [api('    k8s: {volume: {sise: 1Gi}}\n'), 'services.api.k8s.volume.sise', 'size'],
      [api('    depends_on: {db: {conditon: started}}\n'), 'services.api.depends_on.db.conditon', 'condition'],
      [api('    dependsOn: {db: {conditon: started}}\n'), 'services.api.depends_on.db.conditon', 'condition'],
      [`port_range: {start: 40000, ennd: 41000}\n${api('')}`, 'port_range.ennd', 'end'],
      [`proxy:\n  routes: {/: api}\n  allowed_host: [a.test]\n${api('')}`, 'proxy.allowed_host', 'allowed_hosts'],
      [`worktrees: {volume: fork}\n${api('')}`, 'worktrees.volume', 'volumes'],
    ];
    for (const [text, field, suggestion] of cases) {
      await assert.rejects(load(text), (error: Error) => {
        assert.ok(error.message.startsWith(`unknown key "${field}" (did you mean "${suggestion}"?); allowed keys: `), error.message);
        assert.ok(error.message.split('\n')[0]!.endsWith(' (or x-<anything> for notes)'), error.message);
        return true;
      }, field);
    }
    await assert.rejects(load(api('    healthcheck: {retries: 3}\n')), /^UnknownConfigError: unknown key "services\.api\.healthcheck\.retries"; allowed keys: accept, command, /);
    await assert.rejects(load(api('    docker: {ports: ["80:80"]}\n')), /unknown key "services\.api\.docker\.ports"; allowed keys:/);
  });

  it('still accepts every alias and short form in nested blocks, and x- notes in each of them', async () => {
    const config = await loadConfig(await makeProject({
      'portler.yml': `port_range: {start: 40000, end: 41000, x-why: shared box}
proxy:
  routes: {/: api}
  allowedHosts: [a.test]
  trusted_proxies: [127.0.0.1]
  host: 127.0.0.1
  port: auto
  x-note: n
services:
  db:
    image: postgres
    build: {context: ., dockerfile: Dockerfile, target: dev, args: {A: "1"}, x-note: n}
    ready: {test: pg_isready, timeoutMs: 1000, intervalMs: 100, x-note: n}
    k8s: {environment: {A: "1"}, volume: {size: 1Gi, mountPath: /data, x-note: n}, x-note: n}
  api:
    command: x
    port: 3000
    dependsOn: {db: {condition: started, x-note: n}}
    healthcheck: {type: http, url: http://localhost/, accept: [200], timeout_ms: 1000, interval_ms: 100, x-note: n}
    docker:
      image: node
      containerName: api-box
      environment: {A: "1"}
      command: x
      volumes: []
      build: {context: ., x-note: n}
      x-note: n
    k8s: {env: {A: "1"}, volume: 1Gi}
  worker:
    command: x
    depends_on: [db]
    healthcheck: none
    docker: true
    k8s: true
  web:
    command: x
    port: 3001
    depends_on: db
    docker: {container_name: web-box, dockerfile: Dockerfile}
    k8s: {volume: {size: 1Gi, mount_path: /data}}
`,
    }));
    assert.equal(config.portRange.end, 41000);
    assert.deepEqual(config.proxy?.allowedHosts, ['a.test']);
    assert.equal(config.services.db!.healthcheck?.command, 'pg_isready');
    assert.equal(config.services.db!.k8s?.volume?.mountPath, '/data');
    assert.equal(config.services.web!.k8s?.volume?.mountPath, '/data');
    assert.equal(config.services.api!.k8s?.volume?.size, '1Gi');
    assert.deepEqual(config.services.api!.dependsOn, [{ service: 'db', condition: 'started' }]);
    assert.equal(config.services.api!.dockerModeOverride?.containerName, 'api-box');
    assert.equal(config.services.web!.dockerModeOverride?.containerName, 'web-box');
    assert.equal(config.services.api!.healthcheck?.intervalMs, 100);
  });

  it('suggests the closest key in tasks, setup steps, prod and env specs, which take no x- notes', async () => {
    const load = async (text: string) => loadConfig(await makeProject({ 'portler.yml': `services:\n  api: {command: x}\n${text}` }));
    await assert.rejects(load('tasks:\n  seed: {runn: x}\n'), /unknown key "tasks\.seed\.runn" \(did you mean "run"\?\); allowed keys: run, service, description$/m);
    await assert.rejects(load('setup: [{run: x, if_mising: y}]\n'), /unknown key "setup\[0\]\.if_mising" \(did you mean "if_missing"\?\); allowed keys: run, if_missing, always, watch$/m);
    await assert.rejects(load('prod: {requir: [A]}\n'), /unknown key "prod\.requir" \(did you mean "require"\?\)/);
    await assert.rejects(load('env:\n  A: {defualt: x}\n'), /unknown key "env\.A\.defualt" \(did you mean "default"\?\)/);
    await assert.rejects(load('tasks:\n  seed: {run: x, x-note: y}\n'), /unknown key "tasks\.seed\.x-note"; allowed keys: run, service, description$/m);
  });

  it('refuses a typo in a local preset file and in its versions', async () => {
    const load = async (preset: string, use = './db.yml') =>
      loadConfig(await makeProject({ 'db.yml': preset, 'portler.yml': `services:\n  db: {use: "${use}"}\n` }));
    await assert.rejects(
      load('imagee: acme/db\n'),
      /^UnknownConfigError: unknown key "imagee" in preset \.\/db\.yml \(services\.db\.use\) \(did you mean "image"\?\); allowed keys: build, .*, versions \(or x-<anything> for notes\)$/m,
    );
    await assert.rejects(
      load('image: acme/db:${version}\nversions:\n  "1": {port: 1}\n  "2": {imagee: x}\n', './db.yml@1'),
      /unknown key "versions\.2\.imagee" in preset \.\/db\.yml \(services\.db\.use\) \(did you mean "image"\?\)/,
    );
    await assert.rejects(load('image: acme/db\nhealthcheck: {intervall_ms: 5}\n'), /unknown key "healthcheck\.intervall_ms" in preset \.\/db\.yml \(services\.db\.use\) \(did you mean "interval_ms"\?\)/);
    await assert.rejects(
      load('image: acme/db\nversions:\n  "1": {port: 1}\n  "2": {docker: {imagee: x}, env: {A: {defualt: b}}}\n', './db.yml@1'),
      /unknown key "versions\.2\.docker\.imagee" in preset \.\/db\.yml/,
    );
    await assert.rejects(load('image: acme/db\nversions:\n  "1": {env: {A: {defualt: b}}}\n', './db.yml@1'), /unknown key "versions\.1\.env\.A\.defualt" in preset/);
    await assert.rejects(load('image: acme/db\nsetup: [{rn: x}]\n'), /unknown key "setup\[0\]\.rn" in preset/);
    await assert.rejects(
      load('image: acme/db\nversions:\n  "1": {port: 1}\n  "2": {setup: {run: x, alwayz: true}, prod: {setup: {run: y, alwayz: true}}}\n', './db.yml@1'),
      /unknown key "versions\.2\.setup\.alwayz" in preset/,
    );
    await assert.rejects(load('image: acme/db\nprod: {setup: {run: y, alwayz: true}}\n'), /unknown key "prod\.setup\.alwayz" in preset/);
    const config = await load('image: acme/db:${version}\nx-note: n\nversions:\n  "1": {port: 1, x-note: n}\n', './db.yml@1');
    assert.equal(config.services.db!.port, 1);
  });
});

describe('version', () => {
  const check = (written: unknown, current: string, key = 'version') => checkPortlerVersion({ [key]: written }, 'portler.yml', current);

  it('takes a Portler of the same release line that is not older, and refuses an older one before any other key', async () => {
    const load = async (text: string) => loadConfig(await makeProject({ 'portler.yml': text }));
    await assert.rejects(
      load('version: 999.0.0\nfuture_key: x\nservices:\n  api: {command: x}\n'),
      (error: Error) => error.message === `portler.yml is written for Portler 999.0.0 ("version:"), but this is Portler ${VERSION}. To update, run: git pull`,
    );
    assert.equal((await load(`min_portler_version: ${VERSION}\nservices:\n  api: {command: x}\n`)).versionNotice, undefined);
    for (const [written, current] of [['0.8.0', '0.8.0'], ['0.8.0', '0.8.3'], ['1.2.0', '1.9.4']] as const) assert.equal(check(written, current), undefined);
    assert.throws(() => check('0.8.3', '0.8.1'), /is written for Portler 0\.8\.3 \("version:"\), but this is Portler 0\.8\.1\. /);
    assert.throws(() => check('0.10.0', '0.9.3'), /but this is Portler 0\.9\.3\. /);
    assert.throws(() => check('1.0.0', '0.9.3', 'min_portler_version'), /\("min_portler_version:"\)/);
  });

  it('gives a notice for a newer release line: the minor before 1.0, the major from 1.0 on', () => {
    assert.deepEqual(check('0.8.0', '0.9.2'), { key: 'version', file: 'portler.yml', written: '0.8.0', current: '0.9.2' });
    assert.equal(check('0.9.5', '1.0.0')?.current, '1.0.0');
    assert.equal(check('1.2.0', '2.0.0')?.written, '1.2.0');
    assert.equal(check('0.7.0', '0.8.0', 'min_portler_version')?.key, 'min_portler_version');
  });

  it('takes version from 0.8.0 on, the first release that knows the key, and older releases under the old name', () => {
    for (const written of ['0.7.0', '0.7.9', '0.1.0']) {
      assert.throws(
        () => check(written, '0.9.0'),
        (error: Error) => error.message === `version must be 0.8.0 or newer, the first Portler release that knows this key, got ${written}; older releases know it as "min_portler_version"`,
      );
      assert.equal(check(written, '0.9.0', 'min_portler_version')?.written, written);
    }
    assert.equal(check('0.8.0', '0.9.0')?.written, '0.8.0');
  });

  it('takes a pre-release of this Portler for its release, and never names one as a value', () => {
    assert.equal(check('0.8.0', '0.8.0-rc.1'), undefined);
    assert.equal(check('0.9.0', '0.9.3-rc.1'), undefined);
    assert.throws(() => check('0.8.1', '0.8.0-rc.1'), /is written for Portler 0\.8\.1 \("version:"\), but this is Portler 0\.8\.0-rc\.1\. /);
    const notice = check('0.7.0', '0.8.0-rc.1', 'min_portler_version')!;
    assert.deepEqual(notice, { key: 'min_portler_version', file: 'portler.yml', written: '0.7.0', current: '0.8.0-rc.1' });
    assert.deepEqual(versionWarning(notice).split('\n').filter((line) => !line.includes('install Portler')), [
      'portler.yml is written for Portler 0.7.0 ("min_portler_version:") and this is Portler 0.8.0-rc.1. Things may have changed or been removed since.',
      '  If the project works, set "version: 0.8.0" in portler.yml, in place of "min_portler_version".',
      '  If you think it should work with 0.8.0-rc.1, open an issue at https://github.com/YJJosh/Portler/issues',
    ]);
    assert.equal(versionWarning(check('0.8.0', '0.9.2')!).split('\n')[1], '  If the project works, set "version: 0.9.2" in portler.yml.');
    assert.equal(versionWarning(check('0.8.0', '0.9.0-rc.1')!).split('\n')[1], '  If the project works, set "version: 0.9.0" in portler.yml.');
    assert.throws(() => check('3', '0.9.0-rc.1'), /^Error: version must be a Portler release such as 0\.9\.0, got "3"\. /);
  });
  it('names no value older than the key itself, in the error and in the warning alike', () => {
    assert.throws(() => check('3', '0.7.0'), /^Error: version must be a Portler release such as 0\.8\.0, got "3"\. /);
    assert.equal(versionWarning(check('0.1.0', '0.7.0', 'min_portler_version')!).split('\n')[1], '  If the project works, set "version: 0.8.0" in portler.yml, in place of "min_portler_version".');
  });

  it('wants an x.y.z release, under one of its two names, and says whose version it is', () => {
    for (const value of [null, 0.7, '0.7', 'v0.7.0', '>=0.7.0', '0.7.0-rc.1', 3, '3']) {
      assert.throws(
        () => check(value, '0.9.0'),
        (error: Error) => error.message === `version must be a Portler release such as 0.9.0, got ${JSON.stringify(value)}. It is Portler's version, not the project's; most projects leave "version:" out`,
      );
    }
    assert.throws(() => check('3', '0.7.0', 'min_portler_version'), /^Error: min_portler_version must be a Portler release such as 0\.8\.0, got "3"\. .* leave "min_portler_version:" out$/);
    assert.throws(() => checkPortlerVersion({ version: '0.8.0', min_portler_version: '0.8.0' }, 'portler.yml', '0.8.0'), /sets both "version" and "min_portler_version"/);
  });

  it('writes nothing for a library caller: the notice is on the config, and next to the error of a file that fails', async () => {
    const load = async (text: string) => loadConfig(await makeProject({ 'portler.yml': text }), undefined, { allowNoServices: true });
    const written: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string) => written.push(chunk) > 0) as typeof process.stderr.write;
    try {
      assert.deepEqual((await load('min_portler_version: 0.1.0\nservices:\n  api: {command: x}\n')).versionNotice!.split('\n'), [
        `portler.yml is written for Portler 0.1.0 ("min_portler_version:") and this is Portler ${VERSION}. Things may have changed or been removed since.`,
        `  If the project works, set "version: ${Number(VERSION.split('.')[0]) === 0 && Number(VERSION.split('.')[1]) < 8 ? '0.8.0' : VERSION.split('-')[0]}" in portler.yml, in place of "min_portler_version".`,
        '  If it does not, install Portler 0.1.0: npm install -g portler@0.1.0',
        `  If you think it should work with ${VERSION}, open an issue at https://github.com/YJJosh/Portler/issues`,
      ]);
      assert.match(
        (await load('min_portler_version: 0.6.0\nservices:\n  api: {command: x}\n')).versionNotice!,
        /\n {2}If it does not, install Portler 0\.6\.0: curl --proto '=https' --tlsv1\.2 -fsSL https:\/\/github\.com\/YJJosh\/Portler\/releases\/latest\/download\/install\.sh \| PORTLER_VERSION=0\.6\.0 sh, or for the npm package: npm install -g portler@0\.6\.0\n/,
      );

      const failed = await load('min_portler_version: 0.1.0\nservices:\n  api: {command: x, comand: y}\n').then(() => assert.fail('loaded'), (error: Error) => error.message.split('\n'));
      assert.match(failed[0]!, /^unknown key "services\.api\.comand" \(did you mean "command"\?\); allowed keys: /);
      assert.deepEqual(failed.slice(1), [
        `  portler.yml is written for Portler 0.1.0 ("min_portler_version:") and this is Portler ${VERSION}. Things may have changed or been removed since.`,
        '  To run this project as it is, install Portler 0.1.0: npm install -g portler@0.1.0',
        `  If you think it should work with ${VERSION}, open an issue at https://github.com/YJJosh/Portler/issues`,
      ]);

      // A file without services is not what fails for a command that needs one.
      const noServices = await loadConfig(await makeProject({ 'portler.yml': 'min_portler_version: 0.1.0\ntasks: {a: b}\n' })).catch((error: Error) => error);
      assert.ok(noServices instanceof NoServicesError);
      assert.doesNotMatch(noServices.message, /written for Portler/);

      // One project's notice does not change what the next project's error says.
      await assert.rejects(load('services:\n  api: {command: x, future_key: y}\n'), /\n {2}You are on Portler [^\n]* To update, run: git pull\n/);
    } finally {
      process.stderr.write = write;
    }
    assert.deepEqual(written, []);
  });
});

describe('something Portler does not know', () => {
  const load = async (text: string, files: Record<string, string> = {}) => loadConfig(await makeProject({ 'portler.yml': text, ...files }));
  const advice = async (text: string, files?: Record<string, string>) =>
    load(text, files).then(() => assert.fail('loaded'), (error: Error) => ({ unknown: error instanceof UnknownConfigError, lines: error.message.split('\n').slice(1) }));
  const update = [
    `  You are on Portler ${VERSION}; a newer release may support this. To update, run: git pull`,
    '  If it still fails on the newest Portler, open an issue at https://github.com/YJJosh/Portler/issues',
  ];
  const maybeTypo = [`  If that is not a typo, a newer Portler may support it (you are on ${VERSION}). To update, run: git pull`];

  it('says after the error that a newer Portler may know it, in the same words everywhere', async () => {
    for (const text of [
      'future_key: 1\nservices:\n  api: {command: x}\n',
      'services:\n  api: {command: x, future_key: 1}\n',
      'services:\n  api: {command: x, healthcheck: {future_key: 1}}\n',
      'services:\n  api: {command: x, healthcheck: grpc}\n',
      'services:\n  api: {command: x, port: 1, transport: sctp}\n',
      'services:\n  api: {command: x}\n  web: {command: x, depends_on: {api: {condition: completed}}}\n',
      'services:\n  api: {image: x, type: podman}\n',
      'worktrees: {volumes: copy}\nservices:\n  api: {command: x}\n',
      'proxy: {port: random, routes: {/: api}}\nservices:\n  api: {command: x, port: 1}\n',
      'setup: [{run: x, future_key: 1}]\nservices:\n  api: {command: x}\n',
      'env: {A: {required: staging}}\nservices:\n  api: {command: x}\n',
      'env: {A: {future_key: 1}}\nservices:\n  api: {command: x}\n',
      'runtime: cobol@1\nservices:\n  api: {command: x}\n',
      'runtime: node@newest\nservices:\n  api: {command: x}\n',
      'services:\n  db: {use: cockroach@1}\n',
      'services:\n  db: {use: postgres@999}\n',
    ]) {
      assert.deepEqual(await advice(text), { unknown: true, lines: update }, text);
    }
    assert.deepEqual(await advice('services:\n  db: {use: ./db.yml}\n', { 'db.yml': 'image: x\nfuture_key: 1\n' }), { unknown: true, lines: update });
  });

  it('says it in one line after a close match, which is first', async () => {
    const error = await load('services:\n  api: {comand: x}\n').catch((failure: Error) => failure.message);
    assert.match(error as string, /^unknown key "services\.api\.comand" \(did you mean "command"\?\); allowed keys: [^\n]*\n  If that is not a typo, a newer/);
    assert.deepEqual((await advice('services:\n  api: {comand: x}\n')).lines, maybeTypo);
    assert.deepEqual((await advice('services:\n  db: {use: postgress@17}\n')).lines, maybeTypo);
  });

  it('leaves out what no newer Portler would take: a wrong type, a missing value, the project\'s own names', async () => {
    for (const text of [
      'services:\n  api: {command: x, port: 1, transport: 5}\n',
      'services:\n  api: {command: x, port: many}\n',
      'worktrees: {volumes: 3}\nservices:\n  api: {command: x}\n',
      'proxy: {port: 0, routes: {/: api}}\nservices:\n  api: {command: x, port: 1}\n',
      'env: {A: {required: 3}}\nservices:\n  api: {command: x}\n',
      'runtime: node\nservices:\n  api: {command: x}\n',
      'services:\n  api: {command: x, depends_on: [web]}\n',
      'services:\n  api: {command: x}\nmirrors: {}\n',
    ]) {
      assert.deepEqual(await advice(text), { unknown: false, lines: [] }, text);
    }
    assert.deepEqual(await advice('services:\n  db: {use: ./db.yml@9}\n', { 'db.yml': 'image: x:${version}\nversions: {"1": {}}\n' }), { unknown: false, lines: [] });
  });
});

describe('Docker names and URL schemes', () => {
  it('refuses an image, docker: string or container_name Docker would not take, and a protocol that is no URL scheme', async () => {
    const bad: Array<[string, RegExp]> = [
      ['image: "x:::"', /^services\.web\.image "x:::" is not a Docker image name/],
      ['image: ""', /^services\.web\.image "" is not a Docker image name/],
      ['image: Example/Web', /^services\.web\.image "Example\/Web" is not a Docker image name/],
      ['docker: "x:::"', /^services\.web\.docker "x:::" is not a Docker image name/],
      ['docker: {image: "a b"}', /^services\.web\.docker\.image "a b" is not a Docker image name/],
      ['image: redis:8\n    container_name: "Bad Name!"', /^services\.web\.container_name "Bad Name!" is not a Docker container name/],
      ['protocol: "http://"', /^services\.web\.protocol "http:\/\/" is not a URL scheme: .*\("http", without ":\/\/"\)$/],
      ['protocol: "ht tp"', /^services\.web\.protocol "ht tp" is not a URL scheme/],
      ['image: app@sha256:' + 'a'.repeat(63), /is not a Docker image name/],
      ['image: app@sha256:' + 'A'.repeat(64), /is not a Docker image name/],
      [`image: ${'a'.repeat(256)}:1`, /is not a Docker image name/],
    ];
    for (const [keys, message] of bad) {
      const dir = await makeProject({ 'portler.yml': `services:\n  web:\n    command: x\n    ${keys}\n` });
      await assert.rejects(loadConfig(dir), (error: Error) => message.test(error.message), keys);
    }
    for (const keys of [
      'image: redis:8-alpine',
      'image: ghcr.io/org/app:1.2',
      'image: localhost:5000/team/app@sha256:' + 'a'.repeat(64),
      'image: "[::1]:5000/app"',
      'docker: example/web',
      'image: redis:8\n    container_name: my_db.1',
      'protocol: postgres',
      'protocol: git+ssh',
      'protocol: HTTPS',
      'image: registry.example.com:5000/team/api:V1',
      'image: Localhost:5000/app',
      'image: localhost/app',
      'image: registry:5000/app',
      // A registry, as Docker reads it.
      'image: MyNas/team/app',
      `image: ${'a'.repeat(255)}:1`,
      'image: app@sha512:' + 'b'.repeat(128),
      'docker: true\n    image: redis:8',
    ]) {
      const dir = await makeProject({ 'portler.yml': `services:\n  web:\n    command: x\n    ${keys}\n` });
      await loadConfig(dir);
    }
    // Schemes are case-insensitive; the URLs Portler prints use lowercase.
    const upper = await makeProject({ 'portler.yml': 'protocol: HTTP\nservices:\n  web:\n    command: x\n    protocol: HTTPS\n  api:\n    command: x\n' });
    const config = await loadConfig(upper);
    assert.deepEqual([config.services.web!.protocol, config.services.api!.protocol], ['https', 'http']);
  });
});
