import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { assertMinPortlerVersion, findConfigFile, loadBaseEnv, loadConfig, NoServicesError, resolveServiceCwd } from '../src/config/loader.ts';
import { normalizeHealthcheck } from '../src/config/healthcheck.ts';
import { DEFAULT_PORT_RANGE } from '../src/constants.ts';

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

  it('rejects invalid ports, ranges, replicas, names and references, naming the key', async () => {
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
      ['services:\n  api:\n    image: example/api\n    k8s:\n      replicas: 0\n', /replicas must be at least 1/],
      ['services:\n  api:\n    image: example/api\n    k8s:\n      replicas: 9007199254740992\n', /replicas must be between -9007199254740991 and 9007199254740991, got 9007199254740992/],
      ['services:\n  api:\n    image: example/api\n    k8s:\n      replicas: -9007199254740992\n', /replicas must be between -9007199254740991 and 9007199254740991, got -9007199254740992/],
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
      [api('    k8s: {replica: 2}\n'), 'services.api.k8s.replica', 'replicas'],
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
        assert.ok(error.message.endsWith(' (or x-<anything> for notes)'), error.message);
        return true;
      }, field);
    }
    await assert.rejects(load(api('    healthcheck: {retries: 3}\n')), /^Error: unknown key "services\.api\.healthcheck\.retries"; allowed keys: accept, command, /);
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
    k8s: {replicas: 1, environment: {A: "1"}, volume: {size: 1Gi, mountPath: /data, x-note: n}, x-note: n}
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
    await assert.rejects(load('tasks:\n  seed: {runn: x}\n'), /unknown key "tasks\.seed\.runn" \(did you mean "run"\?\); allowed keys: run, service, description$/);
    await assert.rejects(load('setup: [{run: x, if_mising: y}]\n'), /unknown key "setup\[0\]\.if_mising" \(did you mean "if_missing"\?\); allowed keys: run, if_missing, always, watch$/);
    await assert.rejects(load('prod: {requir: [A]}\n'), /unknown key "prod\.requir" \(did you mean "require"\?\)/);
    await assert.rejects(load('env:\n  A: {defualt: x}\n'), /unknown key "env\.A\.defualt" \(did you mean "default"\?\)/);
    await assert.rejects(load('tasks:\n  seed: {run: x, x-note: y}\n'), /unknown key "tasks\.seed\.x-note"; allowed keys: run, service, description$/);
  });

  it('refuses a typo in a local preset file and in its versions', async () => {
    const load = async (preset: string, use = './db.yml') =>
      loadConfig(await makeProject({ 'db.yml': preset, 'portler.yml': `services:\n  db: {use: "${use}"}\n` }));
    await assert.rejects(
      load('imagee: acme/db\n'),
      /^Error: unknown key "imagee" in preset \.\/db\.yml \(services\.db\.use\) \(did you mean "image"\?\); allowed keys: build, .*, versions \(or x-<anything> for notes\)$/,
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

describe('min_portler_version', () => {
  it('refuses a project that needs a newer Portler before it checks any other key, and takes an older or equal one', async () => {
    const load = async (text: string) => loadConfig(await makeProject({ 'portler.yml': text }));
    await assert.rejects(load('min_portler_version: 999.0.0\nfuture_key: x\nservices:\n  api: {command: x}\n'), /portler\.yml needs Portler 999\.0\.0 or newer .*portler update/);
    assert.equal((await load('min_portler_version: 0.1.0\nservices:\n  api: {command: x}\n')).services.api!.command, 'x');
    assert.doesNotThrow(() => assertMinPortlerVersion('0.7.0', 'portler.yml', '0.7.0'));
    assert.throws(() => assertMinPortlerVersion('0.10.0', 'portler.yml', '0.9.3'), /needs Portler 0\.10\.0 or newer/);
    for (const value of [null, 0.7, '0.7', 'v0.7.0', '>=0.7.0', '0.7.0-rc.1']) {
      assert.throws(() => assertMinPortlerVersion(value, 'portler.yml', '0.7.0'), /must be a release version such as 0\.7\.0/);
    }
  });
});

describe('Docker names and URL schemes', () => {
  it('refuses an image, docker: string or container_name Docker would not take, and a protocol that is no URL scheme', async () => {
    const bad: Array<[string, RegExp]> = [
      ['image: "x:::"', /^services\.web\.image "x:::" is not a Docker image name/],
      ['image: ""', /^services\.web\.image "" is not a Docker image name/],
      ['image: Example/Web', /^services\.web\.image "Example\/Web" is not a Docker image name/],
      ['image: Example/web', /^services\.web\.image "Example\/web" is not a Docker image name/],
      ['image: LOCALHOST/app', /is not a Docker image name/],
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
