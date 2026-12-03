import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { findConfigFile, loadBaseEnv, loadConfig, resolveServiceCwd } from '../src/config/loader.ts';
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
  it('finds portler.yml and portler.yaml', async () => {
    const ymlDir = await makeProject({ 'portler.yml': 'services:\n  api:\n    port: 3000\n' });
    assert.equal(await findConfigFile(ymlDir), path.join(ymlDir, 'portler.yml'));

    const yamlDir = await makeProject({ 'portler.yaml': 'services:\n  api:\n    port: 3000\n' });
    assert.equal(await findConfigFile(yamlDir), path.join(yamlDir, 'portler.yaml'));
  });

  it('resolves an explicit config file and validates its existence', async () => {
    const dir = await makeProject({ 'custom.yml': 'services: {}\n' });
    assert.equal(await findConfigFile(dir, 'custom.yml'), path.join(dir, 'custom.yml'));
    await assert.rejects(findConfigFile(dir, 'missing.yml'), /config file not found/);
  });

  it('rejects when no config exists', async () => {
    const dir = await makeProject({});
    await assert.rejects(findConfigFile(dir), /could not find portler\.yml/);
  });
});

describe('loadConfig', () => {
  it('loads and normalizes a realistic config', async () => {
    const dir = await makeProject({
      'portler.yml': [
        'use_env: .env',
        'prefer_declared_port: true',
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
    assert.equal(config.urlHost, 'localhost');
    assert.equal(config.protocol, 'http');

    const postgres = config.services.postgres!;
    assert.equal(postgres.port, 5432);
    assert.ok(postgres.docker, 'image should make postgres a Docker service');
    assert.equal(postgres.docker.image, 'postgres:16-alpine');
    assert.equal(postgres.healthcheck?.type, 'command');
    assert.equal(postgres.healthcheck?.command, 'pg_isready');
    assert.equal(postgres.preferDeclaredPort, true, 'root prefer_declared_port should apply');

    const backend = config.services.backend!;
    assert.equal(backend.command, 'npm run dev');
    assert.equal(backend.cwd, 'backend');
    assert.deepEqual(backend.portEnv, ['PORT']);
    assert.equal(backend.preferDeclaredPort, false, 'service override should win');
    assert.deepEqual(backend.dependsOn, [{ service: 'postgres', condition: 'ready' }]);
    assert.equal(backend.docker, undefined);
    assert.equal(resolveServiceCwd(config, backend), path.join(dir, 'backend'));
  });

  it('applies root host/url_host/protocol with service overrides', async () => {
    const dir = await makeProject({
      'portler.yml': [
        'host: 0.0.0.0',
        'url_host: dev.local',
        'protocol: https',
        'services:',
        '  api:',
        '    port: 3000',
        '  other:',
        '    port: 3001',
        '    protocol: http',
        '',
      ].join('\n'),
    });

    const config = await loadConfig(dir);
    assert.equal(config.services.api?.host, '0.0.0.0');
    assert.equal(config.services.api?.urlHost, 'dev.local');
    assert.equal(config.services.api?.protocol, 'https');
    assert.equal(config.services.other?.protocol, 'http');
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

  it('rejects invalid port_range objects', async () => {
    const dir = await makeProject({
      'portler.yml': ['port_range:', '  start: 5000', '  end: 4000', 'services:', '  api:', '    port: 3000', ''].join('\n'),
    });
    await assert.rejects(loadConfig(dir), /invalid port range 5000-4000/);
  });

  it('rejects configs without services', async () => {
    const missing = await makeProject({ 'portler.yml': 'host: 127.0.0.1\n' });
    await assert.rejects(loadConfig(missing), /must contain a top-level "services:" mapping/);

    const empty = await makeProject({ 'portler.yml': 'services:\n' });
    await assert.rejects(loadConfig(empty), /must contain a top-level "services:" mapping/);
  });

  it('rejects the reserved service name "docker"', async () => {
    const dir = await makeProject({
      'portler.yml': ['services:', '  docker:', '    port: 3000', ''].join('\n'),
    });
    await assert.rejects(loadConfig(dir), /service name "docker" is reserved/);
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

  it('rejects depends_on referencing unknown services', async () => {
    const dir = await makeProject({
      'portler.yml': ['services:', '  api:', '    port: 3000', '    depends_on:', '      - ghost', ''].join('\n'),
    });
    await assert.rejects(loadConfig(dir), /depends on unknown service "ghost"/);
  });

  it('rejects non-integer ports', async () => {
    const dir = await makeProject({
      'portler.yml': ['services:', '  api:', '    port: soon', ''].join('\n'),
    });
    await assert.rejects(loadConfig(dir), /services\.api\.port must be an integer/);
  });
});

describe('loadBaseEnv', () => {
  it('merges use_env files in order, later files winning', async () => {
    const dir = await makeProject({
      'portler.yml': ['use_env:', '  - .env', '  - .env.local', 'services:', '  api:', '    port: 3000', ''].join('\n'),
      '.env': 'SHARED=base\nBASE_ONLY=1\n',
      '.env.local': 'SHARED=local\n',
    });

    const config = await loadConfig(dir);
    assert.deepEqual(await loadBaseEnv(config), { SHARED: 'local', BASE_ONLY: '1' });
  });

  it('rejects missing env files', async () => {
    const dir = await makeProject({
      'portler.yml': ['use_env: .env.missing', 'services:', '  api:', '    port: 3000', ''].join('\n'),
    });
    const config = await loadConfig(dir);
    await assert.rejects(loadBaseEnv(config), /env file "\.env\.missing" listed in use_env was not found/);
  });

  it('skips missing env files when allowed (production deploys get env from the platform)', async () => {
    const dir = await makeProject({
      'portler.yml': ['use_env: [.env.missing, .env]', 'services:', '  api:', '    port: 3000', ''].join('\n'),
      '.env': 'PRESENT=1\n',
    });
    const config = await loadConfig(dir);
    assert.deepEqual(await loadBaseEnv(config, { allowMissing: true }), { PRESENT: '1' });
  });
});

describe('proxy bind and trust configuration', () => {
  const services = 'services:\n  web:\n    command: node server.js\n    port: 3000\n';

  it('defaults to the root host and trusts no peers', async () => {
    const dir = await makeProject({ 'portler.yml': `${services}host: 127.0.0.1\nproxy:\n  routes: {/: web}\n` });
    const config = await loadConfig(dir);
    assert.equal(config.proxy?.host, undefined);
    assert.deepEqual(config.proxy?.trustedProxies, []);
  });

  it('loads an independent bind and canonical exact-IP trust allowlist', async () => {
    const dir = await makeProject({ 'portler.yml': `${services}host: 127.0.0.1\nproxy:\n  host: 0.0.0.0\n  trusted_proxies: [127.0.0.1, "::ffff:192.0.2.1", "2001:0db8:0:0::1"]\n  routes: {/: web}\n` });
    const config = await loadConfig(dir);
    assert.equal(config.proxy?.host, '0.0.0.0');
    assert.equal(config.services.web?.host, '127.0.0.1');
    assert.deepEqual(config.proxy?.trustedProxies, ['127.0.0.1', '192.0.2.1', '2001:db8::1']);
  });

  it('rejects non-IP trust entries and non-array allowlists', async () => {
    for (const value of ['["*"]', '[localhost]', '[127.0.0.0/8]', '["::1/128"]', '["[::1]"]', '["fe80::1%lo0"]', '["127.0.0.1:443"]', '[" 127.0.0.1"]', '[42]', '127.0.0.1', 'true']) {
      const dir = await makeProject({ 'portler.yml': `${services}proxy:\n  routes: {/: web}\n  trusted_proxies: ${value}\n` });
      await assert.rejects(loadConfig(dir), /proxy.trusted_proxies must be an array of exact IPv4 or IPv6 addresses/, value);
    }
  });

  it('rejects empty and non-string proxy bind addresses', async () => {
    for (const value of ['""', '42', '" 0.0.0.0 "']) {
      const dir = await makeProject({ 'portler.yml': `${services}proxy:\n  routes: {/: web}\n  host: ${value}\n` });
      await assert.rejects(loadConfig(dir), /proxy.host must be/);
    }
  });
});

describe('unknown keys', () => {
  it('refuses a typo at the top level or in a service, with a suggestion, and allows x- notes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-keys-'));
    try {
      const load = async (text: string) => {
        await fs.writeFile(path.join(dir, 'portler.yml'), text);
        return loadConfig(dir);
      };
      await assert.rejects(load('services:\n  api:\n    comand: echo hi\n'), /unknown key "services\.api\.comand" \(did you mean "command"\?\)/);
      await assert.rejects(load('services:\n  api:\n    command: x\n    helthcheck: x\n'), /unknown key "services\.api\.helthcheck" \(did you mean "healthcheck"\?\)/);
      await assert.rejects(load('servics:\n  api: {command: x}\nservices:\n  api: {command: x}\n'), /unknown key "servics" \(did you mean "services"\?\)/);
      const config = await load('x-owner: team-a\nservices:\n  api:\n    command: x\n    x-note: kept out\n');
      assert.equal(config.services.api!.command, 'x');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('port_env names', () => {
  it('refuses a name that is not an env variable', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-test-portenv-'));
    try {
      await fs.writeFile(path.join(dir, 'portler.yml'), 'services:\n  api:\n    command: x\n    port: 3000\n    port_env: [app.port]\n');
      await assert.rejects(loadConfig(dir), /port_env "app\.port" is not an env variable name/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
