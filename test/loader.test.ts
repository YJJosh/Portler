import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { assertMinPortlerVersion, findConfigFile, loadBaseEnv, loadConfig, resolveServiceCwd } from '../src/config/loader.ts';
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
      ['services:\n  api:\n    port: soon\n', /services\.api\.port must be an integer/],
      ['services:\n  api:\n    command: x\n    port: 0\n', /services\.api\.port must be a port between 1 and 65535, got 0/],
      ['services:\n  api:\n    command: x\n    port: -1\n', /must be a port between 1 and 65535/],
      ['services:\n  api:\n    command: x\n    port: 70000\n', /must be a port between 1 and 65535/],
      ['services:\n  api:\n    command: x\n    port: 3000\n    port_env: [app.port]\n', /port_env "app\.port" is not an env variable name/],
      ['services:\n  api:\n    image: example/api\n    k8s:\n      replicas: 0\n', /replicas must be at least 1/],
      ['services:\n  api:\n    image: example/api\n    k8s:\n      replicas: 9007199254740992\n', /integer within JavaScript's safe range/],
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
    const config = await load('x-owner: team-a\nservices:\n  api:\n    command: x\n    x-note: kept out\n');
    assert.equal(config.services.api!.command, 'x');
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
