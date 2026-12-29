import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { applyDockerMode } from '../src/config/docker.ts';
import { EnvSpec, envEntrySecret, mergeEnvEntry } from '../src/config/env-spec.ts';
import { loadConfig } from '../src/config/loader.ts';
import { builtInPresetNames } from '../src/config/presets.ts';
import { parseYaml } from '../src/parse/yaml.ts';
import { assertEnvRequirements, buildServiceEnv } from '../src/env/service.ts';
import { applyProduction } from '../src/config/production.ts';
import { sharesPort } from '../src/share/settings.ts';
import { resolveEnvValue } from '../src/env/resolve.ts';
import type { Assignments } from '../src/types/index.ts';

const dirs: string[] = [];
async function project(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-presets-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  }
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('use: presets', () => {
  it('hides a value set over generate: true unless it says secret: false', () => {
    const generated = new EnvSpec({ generate: true });
    assert.equal(envEntrySecret(mergeEnvEntry(generated, 'set-by-a-service')), true);
    assert.equal(envEntrySecret(mergeEnvEntry(generated, new EnvSpec({ value: 'open', secret: false }))), false);
  });

  it('keeps built-in databases off --share, and needs the deployment password under --prod', async (t) => {
    for (const key of ['POSTGRES_PASSWORD', 'MYSQL_PASSWORD', 'MYSQL_ROOT_PASSWORD']) {
      const previous = process.env[key];
      delete process.env[key];
      t.after(() => {
        if (previous !== undefined) process.env[key] = previous;
      });
    }
    const dir = await project({
      'portler.yml': `services:
  pg:
    use: postgres@18
  my:
    use: mysql@8.4
  cache:
    use: redis@8
  shared:
    use: postgres@18
    share: true
  own:
    use: postgres@18
    env:
      POSTGRES_PASSWORD: chosen-by-the-service
  ownprod:
    use: postgres@18
    prod:
      env:
        POSTGRES_PASSWORD: chosen-for-prod
  devdefault:
    use: postgres@18
    env:
      POSTGRES_PASSWORD: { default: dev, secret: true }
  blank:
    use: postgres@18
    env:
      POSTGRES_PASSWORD: ''
`,
    });
    const config = await loadConfig(dir);
    for (const name of ['pg', 'my', 'cache']) assert.equal(sharesPort(config.services[name]!), false, name);
    assert.equal(sharesPort(config.services.shared!), true);

    assertEnvRequirements(config, ['pg', 'my'], {});
    const prod = applyProduction(config, true);
    assert.throws(() => assertEnvRequirements(prod, ['pg'], {}), /POSTGRES_PASSWORD in production/);
    assert.throws(() => assertEnvRequirements(prod, ['my'], {}), /MYSQL_ROOT_PASSWORD[\s\S]*MYSQL_PASSWORD|MYSQL_PASSWORD[\s\S]*MYSQL_ROOT_PASSWORD/);
    assertEnvRequirements(prod, ['pg'], { POSTGRES_PASSWORD: 'from-the-deployment' });
    assertEnvRequirements(prod, ['own', 'ownprod'], {});
    assert.throws(() => assertEnvRequirements(prod, ['devdefault'], {}), /POSTGRES_PASSWORD/, 'its own default: stays a development default');
    assert.throws(() => assertEnvRequirements(prod, ['blank'], {}), /POSTGRES_PASSWORD/, 'a blank value is no password');
  });

  it('starts a service from a built-in preset, with the own keys of the service on top', async () => {
    const dir = await project({
      'portler.yml': `services:
  db:
    use: postgres@18
    env:
      POSTGRES_DB: shop
      POSTGRES_PASSWORD: s3cret
  api:
    command: x
    port: 4000
    env:
      DATABASE_URL: \${db.database_url}
`,
    });
    const cfg = await loadConfig(dir);
    const db = cfg.services.db!;
    assert.equal(db.docker?.image, 'postgres:18-alpine');
    assert.equal(db.port, 5432);
    assert.deepEqual(db.docker?.volumes, ['@db-data:/var/lib/postgresql'], '${self.name} names the volume after the service');
    assert.deepEqual(cfg.volumes, [{ name: 'db-data', services: ['db'] }]);
    assert.equal(db.healthcheck?.type, 'command');
    const password = db.env.POSTGRES_PASSWORD as EnvSpec;
    assert.equal(password.value, 's3cret');
    assert.equal(password.secret, true, 'a plain value keeps the preset\'s secret: true');
    assert.equal((db.env.POSTGRES_USER as EnvSpec).default, 'postgres', 'keys the service does not set stay');

    const assignments: Assignments = {
      db: { name: 'db', port: 55432, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: 'http://localhost:55432', containerName: db.docker!.containerName },
      api: { name: 'api', port: 54000, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: 'http://localhost:54000' },
    };
    assert.equal(buildServiceEnv(cfg, cfg.services.api!, {}, {}, assignments).env.DATABASE_URL, 'postgres://postgres:s3cret@localhost:55432/shop');
    const docker = applyDockerMode(cfg);
    assert.equal(
      buildServiceEnv(docker, { ...docker.services.api!, docker: { image: 'node', containerName: 'c', volumes: [], env: {} } }, {}, {}, assignments).env.DATABASE_URL,
      'postgres://postgres:s3cret@db:5432/shop',
    );
    assert.equal(
      resolveEnvValue(db.healthcheck!.command!, assignments, { config: cfg, self: 'db' }),
      `docker exec ${db.docker!.containerName} sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -w -h 127.0.0.1 -p 5432 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAc "select 1" >/dev/null'`,
    );
  });

  it('uses the data path of the chosen Postgres version, one volume per service, unless the service sets its own', async () => {
    const cfg = await loadConfig(await project({ 'portler.yml': "services:\n  old: {use: postgres@16}\n  new: {use: postgres@18}\n  mine: {use: postgres@16, volumes: ['@mine:/pg']}\n" }));
    assert.equal(cfg.services.old!.docker?.image, 'postgres:16-alpine');
    assert.deepEqual(cfg.services.old!.docker?.volumes, ['@old-data:/var/lib/postgresql/data']);
    assert.equal(cfg.services.new!.docker?.image, 'postgres:18-alpine');
    assert.deepEqual(cfg.services.new!.docker?.volumes, ['@new-data:/var/lib/postgresql']);
    assert.deepEqual(cfg.services.mine!.docker?.volumes, ['@mine:/pg']);
  });

  it('ships postgres, mysql and redis as plain YAML with versions and exports, and loads every version', async () => {
    assert.deepEqual(builtInPresetNames(), ['mysql', 'postgres', 'redis']);
    const presetDir = new URL('../presets/', import.meta.url);
    for (const name of builtInPresetNames()) {
      const preset = parseYaml(await fs.readFile(new URL(`${name}.yml`, presetDir), 'utf8'));
      assert.match(String(preset.image), /:\$\{version\}/, `${name} takes its image tag from the version`);
      assert.ok(Object.keys(preset.versions as object).length > 1, `${name} lists its versions, so a data volume keeps opening`);
      assert.ok(preset.exports, `${name} exports a connection value`);
      for (const version of Object.keys(preset.versions as object)) {
        const cfg = await loadConfig(await project({ 'portler.yml': `services:\n  db:\n    use: ${name}@${version}\n` }));
        assert.ok(cfg.services.db!.docker?.image.includes(`:${version}`), `${name}@${version}`);
        assert.ok(!JSON.stringify(cfg.services.db).includes('${version}'), `${name}@${version} replaces every placeholder`);
      }
    }
  });

  it('merges env and exports of a version with the preset, and the service on top', async () => {
    const dir = await project({
      'db.yml': `image: acme/db:\${version}
port: 5000
env:
  USER_NAME: { default: app }
  PASSWORD: { default: dev, secret: true }
  DROPPED_NOTHING: kept
exports:
  a_url: a://\${self.address}
versions:
  "2":
    port: 6000
    env:
      EXTRA_FLAG: "1"
      PASSWORD: { description: From version 2 }
    exports:
      b_url: b://\${self.address}
`,
      'portler.yml': 'services:\n  db:\n    use: ./db.yml@2\n    env:\n      USER_NAME: me\n',
    });
    const db = (await loadConfig(dir)).services.db!;
    assert.equal(db.port, 6000, 'other keys of a version replace the preset\'s');
    assert.equal(db.env.DROPPED_NOTHING, 'kept');
    assert.equal(db.env.EXTRA_FLAG, '1');
    const password = db.env.PASSWORD as EnvSpec;
    assert.deepEqual([password.default, password.secret, password.description], ['dev', true, 'From version 2']);
    assert.equal((db.env.USER_NAME as EnvSpec).value, 'me');
    assert.deepEqual({ ...db.exports }, { a_url: 'a://${self.address}', b_url: 'b://${self.address}' });
  });

  it('never picks a version for a preset that lists them', async () => {
    await assert.rejects(loadConfig(await project({ 'portler.yml': 'services: {db: {use: postgres}}' })), /preset "postgres" needs a version, for example "postgres@18"\. Versions: 18, 17, 16, 15, 14/);
    await assert.rejects(loadConfig(await project({ 'portler.yml': 'services: {db: {use: postgres@99}}' })), /preset "postgres" has no version "99"\. Versions: 18, 17.*keep a listed one here and set image: and volumes:/);
    await assert.rejects(loadConfig(await project({ 'portler.yml': 'services: {db: {use: postgres@__proto__}}' })), /has no version "__proto__"/);
    await assert.rejects(loadConfig(await project({ 'portler.yml': 'services: {db: {use: postgres@}}' })), /has no version ""/);
    await assert.rejects(loadConfig(await project({ 'portler.yml': 'services: {db: {use: postgress@16}}' })), /no built-in preset "postgress".*did you mean "postgres"/s);
  });

  it('reads a preset file relative to the project root, with versions too', async () => {
    const files = {
      'db.yml': 'image: acme/db:${version}\nversions:\n  "2":\n  "1":\n    port: 1111\n',
      'presets/plain@2.yml': 'image: acme/plain:1\nport: 6379\nexports:\n  cache_url: redis://${self.address}\n',
    };
    const dir = await project({ ...files, 'portler.yml': 'services:\n  one: {use: ./db.yml@1}\n  plain: {use: ./presets/plain@2.yml, port: 6380}\n' });
    const cfg = await loadConfig(dir);
    assert.equal(cfg.services.one!.docker?.image, 'acme/db:1');
    assert.equal(cfg.services.one!.port, 1111);
    assert.equal(cfg.services.plain!.docker?.image, 'acme/plain:1', 'an @ in the file name is not a version');
    assert.equal(cfg.services.plain!.port, 6380, 'the service replaces a preset key');
    assert.deepEqual({ ...cfg.services.plain!.exports }, { cache_url: 'redis://${self.address}' });
    await assert.rejects(loadConfig(await project({ ...files, 'portler.yml': 'services: {db: {use: ./presets/plain@2.yml@3}}' })), /has no versions, so "@3" means nothing/);
    await assert.rejects(loadConfig(await project({ 'v.yml': 'image: x\nversions: [1]\n', 'portler.yml': 'services: {db: {use: ./v.yml@1}}' })), /must list its versions as a mapping/);
    await assert.rejects(loadConfig(await project({ 'v.yml': 'image: x\nversions:\n  "1": nope\n', 'portler.yml': 'services: {db: {use: ./v.yml@1}}' })), /version "1" of preset .* must be a mapping/);
  });

  it('keeps a flow-style version key as written, and inserts $-patterns literally', async () => {
    const files = { 'p.yml': 'image: acme/db:${version}\nversions: {8.0: {}, "2$&": {}}\n' };
    const cfg = await loadConfig(await project({ ...files, 'portler.yml': 'services: {db: {use: ./p.yml@8.0}}' }));
    assert.equal(cfg.services.db!.docker?.image, 'acme/db:8.0');
    // `$&` is no tag Docker takes, and the error shows it was inserted as written.
    await assert.rejects(
      loadConfig(await project({ ...files, 'portler.yml': 'services:\n  db:\n    use: "./p.yml@2$&"\n' })),
      { message: /^services\.db\.image "acme\/db:2\$&" is not a Docker image name/ },
    );
  });

  it('names what is wrong with a preset', async () => {
    await assert.rejects(loadConfig(await project({ 'portler.yml': 'services: {db: {use: ./missing.yml}}' })), /services\.db\.use: cannot read preset file .*missing\.yml/);
    await assert.rejects(
      loadConfig(await project({ 'a.yml': 'use: postgres@18\n', 'portler.yml': 'services: {db: {use: ./a.yml}}' })),
      /a preset cannot use another preset/,
    );
    await assert.rejects(loadConfig(await project({ 'portler.yml': 'services: {db: {use: 4}}' })), /services\.db\.use must be a preset name or a path/);
    const versioned = 'image: x\nversions:\n  "1":\n    env: nope\n';
    await assert.rejects(loadConfig(await project({ 'p.yml': versioned, 'portler.yml': 'services: {db: {use: ./p.yml@1}}' })), /^Error: preset \.\/p\.yml@1 env\/environment must be a mapping/);
    await assert.rejects(loadConfig(await project({ 'p.yml': 'image: x\nexports: nope\n', 'portler.yml': 'services: {db: {use: ./p.yml}}' })), /^Error: preset \.\/p\.yml exports must be a mapping/);
    await assert.rejects(loadConfig(await project({ 'p.yml': 'image: x\n', 'portler.yml': 'services: {db: {use: ./p.yml, exports: nope}}' })), /^Error: services\.db\.exports must be a mapping/);
    await assert.rejects(loadConfig(await project({ 'p.yml': 'image: acme/db:${version}\n', 'portler.yml': 'services: {db: {use: ./p.yml}}' })), /uses \$\{version\} but lists no versions/);
    await assert.rejects(
      loadConfig(await project({ 'p.yml': 'image: x\nversions:\n  "1": {}\n  "2":\n    k8s: {replicas: 2}\n', 'portler.yml': 'services: {db: {use: ./p.yml@1}}' })),
      /^Error: versions\.2\.k8s\.replicas in preset \.\/p\.yml@1 \(services\.db\.use\) is not a portler\.yml key anymore: /,
    );
  });
});
