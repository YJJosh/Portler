import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { applyDockerMode } from '../src/config/docker.ts';
import { loadConfig } from '../src/config/loader.ts';
import { applyProduction } from '../src/config/production.ts';
import { generatedSecret, generatedSecretFile, generatedSecretsDir } from '../src/env/generated-secrets.ts';
import { assertEnvRequirements, buildPrintableEnv, buildServiceEnv, maskSecrets } from '../src/env/service.ts';
import type { Assignments, PortlerConfig } from '../src/types/index.ts';

const dirs: string[] = [];
let globalDir: string;
let previousGlobalDir: string | undefined;
// Keys the fixtures declare: a value in the invoking shell would win over the generated one.
const FIXTURE_KEYS = ['AUTH_SECRET', 'DATABASE_URL', 'DB_PASS', 'DEV_PASSWORD', 'HAND', 'K', 'POSTGRES_PASSWORD', 'PROD_ONLY_SECRET', 'TOKEN', 'token'];
const shellValues = new Map<string, string | undefined>();

before(async () => {
  for (const key of FIXTURE_KEYS) {
    shellValues.set(key, process.env[key]);
    delete process.env[key];
  }
  previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
  globalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-generated-global-'));
  process.env.PORTLER_GLOBAL_DIR = globalDir;
});
after(async () => {
  for (const [key, value] of shellValues) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
  await fs.rm(globalDir, { recursive: true, force: true });
});
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function project(text: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-generated-'));
  dirs.push(dir);
  await fs.writeFile(path.join(dir, 'portler.yml'), text);
  return dir;
}

const APP = `services:
  db:
    image: postgres:18-alpine
    port: 5432
    env:
      POSTGRES_PASSWORD: { generate: true }
      DEV_PASSWORD: { default: postgres, generate: true }
    exports:
      database_url: postgres://app:\${env.POSTGRES_PASSWORD}@\${self.address}/app
  api:
    command: node server.js
    port: 3000
    env:
      DATABASE_URL: \${db.database_url}
      AUTH_SECRET: { generate: true, required: true, description: Signs sessions }
`;

function assign(cfg: PortlerConfig): Assignments {
  const assignments: Assignments = {};
  for (const [index, name] of Object.keys(cfg.services).entries()) {
    const port = 41000 + index;
    assignments[name] = { name, port, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: `http://localhost:${port}` };
  }
  return assignments;
}

function env(cfg: PortlerConfig, service: string, base: Record<string, string> = {}) {
  return buildServiceEnv(cfg, cfg.services[service]!, base, {}, assign(cfg)).env;
}

describe('generate: true', () => {
  it('generates 32 random bytes as hex once and reuses them on every load, in Docker mode and through an export too', async () => {
    const dir = await project(APP);
    const first = await loadConfig(dir);
    const secret = env(first, 'api').AUTH_SECRET!;
    assert.match(secret, /^[0-9a-f]{64}$/);
    const again = await loadConfig(dir);
    assert.equal(env(again, 'api').AUTH_SECRET, secret);
    assert.equal(env(applyDockerMode(again), 'api').AUTH_SECRET, secret, 'Docker mode');
    const password = env(again, 'db').POSTGRES_PASSWORD!;
    assert.notEqual(password, secret);
    assert.equal(env(again, 'api').DATABASE_URL, `postgres://app:${password}@localhost:41000/app`, 'an export gets the value the exporting service gets');
  });

  it('keeps a default in development, and a use_env value wins over the generated one, which is then never stored', async () => {
    const cfg = await loadConfig(await project(APP));
    assert.equal(env(cfg, 'db').DEV_PASSWORD, 'postgres');
    assert.equal(env(cfg, 'api', { AUTH_SECRET: 'from-dotenv' }).AUTH_SECRET, 'from-dotenv');
    buildPrintableEnv(cfg, cfg.services.api!, {}, assign(cfg), { AUTH_SECRET: 'from-dotenv' });
    assertEnvRequirements(cfg, ['api'], { AUTH_SECRET: 'from-dotenv' });
    await assert.rejects(fs.access(generatedSecretFile(cfg.volumeRoot, 'AUTH_SECRET')));
  });

  it('satisfies required: true and is always masked, even when a higher layer says secret: false', async () => {
    const cfg = await loadConfig(await project(APP));
    assert.doesNotThrow(() => assertEnvRequirements(cfg, ['api', 'db'], {}));
    const secrets = new Map<string, boolean>();
    const printed = buildPrintableEnv(cfg, cfg.services.api!, {}, assign(cfg), {}, secrets);
    assert.equal(maskSecrets(printed, false, secrets).AUTH_SECRET, '***');

    const unmasked = await loadConfig(await project('env:\n  K: { generate: true }\nservices:\n  a:\n    command: x\n    env:\n      K: { secret: false }\n'));
    const unmaskedSecrets = new Map<string, boolean>();
    const unmaskedPrinted = buildPrintableEnv(unmasked, unmasked.services.a!, {}, {}, {}, unmaskedSecrets);
    assert.equal(maskSecrets(unmaskedPrinted, false, unmaskedSecrets).K, '***', 'secret: false');
  });

  it('is shared by git worktrees through the volume root and survives removing .portler', async () => {
    const dir = await project(APP);
    const cfg = await loadConfig(dir);
    const secret = env(cfg, 'api').AUTH_SECRET!;
    await fs.rm(path.join(dir, '.portler'), { recursive: true, force: true });
    assert.equal(env(await loadConfig(dir), 'api').AUTH_SECRET, secret);
    assert.equal(generatedSecret(cfg.volumeRoot, 'AUTH_SECRET'), secret);
    const stat = await fs.stat(path.join(generatedSecretsDir(cfg.volumeRoot), 'AUTH_SECRET'));
    assert.equal(stat.mode & 0o777, 0o600);
  });

  it('asks the deployment for the key under --prod and generates nothing', async () => {
    const dir = await project(APP.replace('AUTH_SECRET', 'PROD_ONLY_SECRET'));
    const cfg = applyProduction(await loadConfig(dir), true);
    assert.throws(
      () => assertEnvRequirements(cfg, ['api', 'db'], {}),
      /requires PROD_ONLY_SECRET in production \(generate, which generates values in development only\)/,
    );
    assert.doesNotThrow(() =>
      assertEnvRequirements(cfg, ['api', 'db'], { PROD_ONLY_SECRET: 'p', POSTGRES_PASSWORD: 'p', DEV_PASSWORD: 'p' }),
    );
    const printed = buildPrintableEnv(cfg, cfg.services.api!, {}, assign(cfg), { POSTGRES_PASSWORD: 'p' });
    assert.equal(printed.PROD_ONLY_SECRET, undefined);
    await assert.rejects(fs.access(path.join(generatedSecretsDir(cfg.volumeRoot), 'PROD_ONLY_SECRET')));
  });

  it('rejects generate with a value or with secret: false', async () => {
    await assert.rejects(loadConfig(await project('env:\n  K: { value: x, generate: true }\nservices:\n  a: { command: x }\n')), /cannot set both value and generate/);
    await assert.rejects(loadConfig(await project('env:\n  K: { secret: false, generate: true }\nservices:\n  a: { command: x }\n')), /always secret/);
    await assert.rejects(loadConfig(await project('env:\n  K: { generate: yes please }\nservices:\n  a: { command: x }\n')), /generate must be true, false or a length from 12 to 256/);
  });

  it('generates as many letters and digits as a length asks for, and keeps a stored value when the length changes', async () => {
    const text = (length: number) => `env:\n  K: { generate: ${length} }\nservices:\n  a: { command: x }\n`;
    for (const length of [12, 24, 256]) assert.match(env(await loadConfig(await project(text(length))), 'a').K!, new RegExp(`^[A-Za-z0-9]{${length}}$`));

    const dir = await project(text(24));
    const cfg = await loadConfig(dir);
    const stored = env(cfg, 'a').K!;
    await fs.writeFile(path.join(dir, 'portler.yml'), text(32));
    assert.equal(env(await loadConfig(dir), 'a').K, stored);
    await fs.rm(generatedSecretFile(cfg.volumeRoot, 'K'));
    assert.match(env(await loadConfig(dir), 'a').K!, /^[A-Za-z0-9]{32}$/);
  });

  it('treats a length like true: masked, asked for under --prod, and refused with a value or secret: false', async () => {
    const dir = await project('env:\n  K: plain\nservices:\n  a:\n    command: x\n    env:\n      K: { generate: 24, secret: true }\n');
    const cfg = await loadConfig(dir);
    const secrets = new Map<string, boolean>();
    const printed = buildPrintableEnv(cfg, cfg.services.a!, {}, {}, {}, secrets);
    assert.match(printed.K!, /^[A-Za-z0-9]{24}$/, 'it replaces the lower value');
    assert.equal(maskSecrets(printed, false, secrets).K, '***');
    assert.throws(() => assertEnvRequirements(applyProduction(cfg, true), ['a'], {}), /requires K in production/);
    for (const [entry, message] of [
      ['{ value: x, generate: 24 }', /cannot set both value and generate/],
      ['{ secret: false, generate: 24 }', /always secret/],
      ['{ generate: 11 }', /a length from 12 to 256/],
      ['{ generate: 257 }', /a length from 12 to 256/],
      ['{ generate: 24.5 }', /a length from 12 to 256/],
      ['{ generate: "24" }', /a length from 12 to 256/],
    ] as const) {
      await assert.rejects(loadConfig(await project(`env:\n  K: ${entry}\nservices:\n  a: { command: x }\n`)), message, entry);
    }
  });

  it('lets a service layer turn off a top-level generate, or replace a lower layer value with a generated one', async () => {
    const off = await loadConfig(await project('env:\n  K: { generate: true }\nservices:\n  a:\n    command: x\n    env:\n      K: { generate: false }\n'));
    assert.equal(env(off, 'a').K, undefined);

    const dir = await project('env:\n  K: plain\nservices:\n  a:\n    command: x\n    env:\n      K: { generate: true }\n');
    assert.match(env(await loadConfig(dir), 'a').K!, /^[0-9a-f]{64}$/);
    const prod = applyProduction(await loadConfig(dir), true);
    assert.throws(() => assertEnvRequirements(prod, ['a'], {}), /requires K in production/);
  });

  it('keeps keys that differ only in case apart, keeps hand-written values as written, and makes the store private', async () => {
    const cfg = await loadConfig(await project(APP));
    assert.notEqual(path.basename(generatedSecretFile(cfg.volumeRoot, 'token')), path.basename(generatedSecretFile(cfg.volumeRoot, 'TOKEN')).toLowerCase());
    assert.notEqual(generatedSecret(cfg.volumeRoot, 'token'), generatedSecret(cfg.volumeRoot, 'TOKEN'));
    const file = generatedSecretFile(cfg.volumeRoot, 'HAND');
    await fs.writeFile(file, ' spaced value \n', { mode: 0o644 });
    await fs.chmod(file, 0o644);
    assert.equal(generatedSecret(cfg.volumeRoot, 'HAND'), ' spaced value ');
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    await fs.writeFile(file, 'x${db.port}y\n');
    assert.throws(() => generatedSecret(cfg.volumeRoot, 'HAND'), /would read as a reference/);
    await fs.writeFile(generatedSecretFile(cfg.volumeRoot, 'AUTH_SECRET'), 'my.password\n', { mode: 0o600 });
    assert.equal(env(cfg, 'api').AUTH_SECRET, 'my.password', 'a stored value with a dot stays as written');

    const store = generatedSecretsDir(cfg.volumeRoot);
    await fs.chmod(store, 0o755);
    generatedSecret(cfg.volumeRoot, 'FRESH');
    assert.equal((await fs.stat(store)).mode & 0o777, 0o700, 'a loose secrets directory becomes private before a write');
  });
  it('start without --prod names a missing generated key once and generates nothing', async () => {
    const dir = await project('services:\n  a:\n    command: echo "S=$K"\n    env:\n      K: { generate: true, required: true, default: dev, description: Signs cookies }\n');
    const cli = path.join(import.meta.dirname, '..', 'bin', 'portler.ts');
    const run = (env: NodeJS.ProcessEnv) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'start', 'a', '--drain-ms', '0'], { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
    const refused = run({});
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /needs K from the deployment: portler start never generates/);
    assert.match(refused.stderr, /K: Signs cookies/);
    assert.equal(refused.stderr.match(/\bK\b/g)?.length, 2);
    assert.match(run({ K: 'platform' }).stdout, /S=platform/);
    await assert.rejects(fs.access(generatedSecretFile((await loadConfig(dir)).volumeRoot, 'K')));
  });

  it('start refuses another service\'s generate key read through an export, without --prod too', async () => {
    const dir = await project([
      'services:',
      '  db:',
      '    image: postgres:18',
      '    port: 5432',
      '    env:',
      '      POSTGRES_PASSWORD: { default: postgres, generate: true }',
      '    exports:',
      '      password: ${env.POSTGRES_PASSWORD}',
      '  api:',
      '    command: echo "P=$DB_PASS"',
      '    env:',
      '      DB_PASS: ${db.password}',
      '',
    ].join('\n'));
    const cli = path.join(import.meta.dirname, '..', 'bin', 'portler.ts');
    const run = (args: string[], env: NodeJS.ProcessEnv) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, 'start', 'api', '--drain-ms', '0', ...args], { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
    for (const args of [[], ['--prod']]) {
      const refused = run(args, {});
      assert.notEqual(refused.status, 0, args.join(' '));
      assert.match(refused.stderr, /reads POSTGRES_PASSWORD of service db through an export, and portler start never generates/);
      assert.doesNotMatch(refused.stdout, /P=postgres/);
      assert.match(run(args, { POSTGRES_PASSWORD: 'platform' }).stdout, /P=platform/);
    }
  });

});
