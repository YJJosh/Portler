import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { parseArgs } from '../src/cli/args.ts';
import { main } from '../src/cli/index.ts';
import { loadConfig } from '../src/config/loader.ts';
import { applyDockerMode } from '../src/config/docker.ts';
import { applyProduction, productionServices } from '../src/config/production.ts';
import { expandAndOrderServices } from '../src/cli/services.ts';
import { volumeFullName, volumeScope } from '../src/config/naming.ts';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const dirs: string[] = [];
async function config(text: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-production-'));
  dirs.push(dir);
  await fs.writeFile(path.join(dir, 'portler.yml'), text);
  return loadConfig(dir);
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function runCli(cfg: { projectDir: string }, args: string[], env: Record<string, string>) {
  return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { cwd: cfg.projectDir, env, encoding: 'utf8' });
}

function isolatedEnv(cfg: { projectDir: string }, ...unset: string[]) {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), PORTLER_GLOBAL_DIR: path.join(cfg.projectDir, 'global') };
  for (const key of unset) delete env[key];
  return env;
}

describe('production config', () => {
  it('normalizes setup steps, require, services and watch, and applies prod command, setup and env over dev', async () => {
    const dev = await config(`setup:
  - npm install
  - run: pnpm install
    if_missing: node_modules
  - {run: pnpm build, always: true}
  - {run: pnpm generate, always: false}
  - {run: pnpm install, watch: pnpm-lock.yaml}
env: {KEEP: yes, NODE_ENV: development}
prod:
  setup: [npm ci, {run: npm run build, always: true}]
  env: {NODE_ENV: production}
  require: [SECRET, SECRET, DATABASE_URL]
services:
  api:
    command: npm run dev
    setup: {run: npm generate, if_missing: src/generated}
    env: {KEEP_SERVICE: yes, LOG_LEVEL: debug}
    prod:
      command: npm start
      setup: []
      env: {LOG_LEVEL: info}
      require: TOKEN
`);
    assert.deepEqual(dev.setup, [
      { run: 'npm install' },
      { run: 'pnpm install', ifMissing: 'node_modules' },
      { run: 'pnpm build', always: true },
      { run: 'pnpm generate' },
      { run: 'pnpm install', watch: ['pnpm-lock.yaml'] },
    ]);
    assert.deepEqual(dev.prod?.require, ['SECRET', 'DATABASE_URL']);
    assert.deepEqual(dev.services.api!.prod?.require, ['TOKEN']);
    assert.deepEqual(dev.services.api?.setup, [{ run: 'npm generate', ifMissing: 'src/generated' }]);
    const prod = applyProduction(dev, true);
    assert.equal(prod.production, true);
    assert.equal(dev.production, undefined);
    assert.equal(applyProduction(dev), dev);
    assert.deepEqual(prod.setup, [{ run: 'npm ci' }, { run: 'npm run build', always: true }]);
    assert.deepEqual(prod.env, { KEEP: 'yes', NODE_ENV: 'production' });
    assert.equal(prod.services.api?.command, 'npm start');
    assert.deepEqual(prod.services.api?.setup, []);
    assert.deepEqual(prod.services.api?.env, { KEEP_SERVICE: 'yes', LOG_LEVEL: 'info' });
    assert.equal(dev.services.api?.command, 'npm run dev');

    const fallback = await config('setup: echo root\nprod: {services: [prod]}\nservices:\n  prod:\n    command: echo dev\n    setup: echo service\n  db: {image: postgres:16}\n');
    assert.deepEqual(fallback.prod?.services, ['prod']);
    const fallbackProd = applyProduction(fallback, true);
    assert.deepEqual(fallbackProd.setup, fallback.setup, 'root setup falls back to dev');
    assert.equal(fallbackProd.services.prod?.command, 'echo dev', 'a service named prod keeps its dev command');
    assert.deepEqual(fallbackProd.services.prod?.setup, [{ run: 'echo service' }]);
    assert.deepEqual(parseArgs(['prod', '--prod'], 'up').positionals, ['prod']);
  });

  it('rejects invalid setup steps, prod blocks, requirements and service selections', async () => {
    for (const [text, error] of [
      ['setup: 42\nservices: {api: {command: echo}}', /setup must be a string or a list/],
      ['services: {api: {setup: [echo, 42]}}', /services.api.setup\[1\] must be a command string or a \{run, if_missing, always, watch\} step/],
      ['setup: [{if_missing: node_modules}]\nservices: {api: {command: echo}}', /setup\[0\].run must be a shell command/],
      ['services: {api: {setup: ["   "]}}', /services.api.setup\[0\] must be a shell command/],
      ['setup: [{run: x, if_missing: ""}]\nservices: {api: {command: echo}}', /setup\[0\].if_missing must be a path/],
      ['setup: [{run: x, if_missing: y, always: true}]\nservices: {api: {command: echo}}', /setup\[0\] cannot combine if_missing with always/],
      ['setup: [{run: x, always: yes}]\nservices: {api: {command: echo}}', /setup\[0\].always must be true or false/],
      ['services: {api: {prod: {setup: [{run: x, cwd: y}]}}}', /unknown key "services.api.prod.setup\[0\].cwd"; allowed keys: run, if_missing, always, watch/],
      ['setup: [{run: x, watch: []}]\nservices: {api: {command: echo}}', /setup\[0\].watch must list at least one path/],
      ['setup: [{run: x, watch: [""]}]\nservices: {api: {command: echo}}', /setup\[0\].watch must not contain an empty path/],
      ['setup: [{run: x, watch: 4}]\nservices: {api: {command: echo}}', /setup\[0\].watch must be a path or a list/],
      ['setup: [{run: x, watch: [f], always: true}]\nservices: {api: {command: echo}}', /setup\[0\] cannot combine watch with always/],
      ['setup: [{run: x, watch: [f], if_missing: p}]\nservices: {api: {command: echo}}', /setup\[0\] cannot combine watch with if_missing/],
      ['prod: nope\nservices: {api: {command: echo}}', /prod must be an object/],
      ['prod: {command: echo}\nservices: {api: {command: echo}}', /unknown key "prod.command"/],
      ['services: {api: {prod: {services: [api]}}}', /unknown key "services.api.prod.services"/],
      ['services: {api: {prod: {command: 4}}}', /services.api.prod.command must be a string/],
      ['prod: {env: 5}\nservices: {api: {command: echo}}', /prod.env must be a mapping/],
      ['prod: {require: [bad-key]}\nservices: {api: {command: echo}}', /prod.require\[0\] must be an environment variable name/],
      ['prod: {require: 7}\nservices: {api: {command: echo}}', /prod.require must be a variable name or a list/],
      ['prod: {services: []}\nservices: {api: {command: echo}}', /prod.services must list at least one service/],
      ['prod: {services: [ghost]}\nservices: {api: {command: echo}}', /prod.services names unknown service "ghost"/],
    ] as const) {
      await assert.rejects(config(text), error, `config: ${text}`);
    }
  });

  it('applies prod command and env after Docker mode for overridden, built, same-text and inherited docker commands', async () => {
    const dev = await config(`services:
  api:
    command: local-dev
    image: node:22
    docker:
      image: node:22-alpine
      command: docker-dev
      env: {LOG_LEVEL: debug}
    prod:
      command: node server.js
      env: {LOG_LEVEL: info}
  web:
    command: next dev
    cwd: apps/web
    docker:
      build: .
    prod:
      command: next start
  same:
    command: npm run dev
    docker:
      image: node:22-alpine
      command: npm run dev
    prod:
      command: node server.js
  inherited:
    command: npm run dev
    image: node:22
    docker: true
    prod:
      command: node server.js
`);
    const local = applyProduction(dev, true);
    const docker = applyProduction(applyDockerMode(dev), true);
    assert.equal(local.services.api?.docker?.command, 'node server.js', 'api outside Docker mode');
    assert.equal(docker.services.api?.docker?.command, 'docker-dev', 'api keeps its docker-mode command');
    for (const prod of [local, docker]) assert.equal(prod.services.api?.env.LOG_LEVEL, 'info');
    assert.equal(docker.services.web?.command, 'next start');
    assert.equal(docker.services.web?.docker?.command, undefined, 'web keeps the image command');
    assert.equal(docker.services.same?.command, 'node server.js');
    assert.equal(docker.services.same?.docker?.command, 'npm run dev', 'same keeps its explicit docker command');
    // `docker: true` points at the always-Docker config, whose container runs `command`.
    assert.equal(docker.services.inherited?.docker?.command, 'node server.js');
  });

  it('runs only prod.services under --prod, drops dependencies on the rest, and refuses a proxy route to a left-out service', async () => {
    const cfg = await config(`prod: {services: [api, web]}
services:
  postgres: {image: postgres:16, port: 5432}
  api: {command: echo, port: 4000, depends_on: [postgres]}
  web: {command: echo, port: 3000, depends_on: [api]}
`);
    assert.deepEqual(Object.keys(productionServices(cfg, false).services), ['postgres', 'api', 'web']);
    const prod = productionServices(cfg, true);
    assert.deepEqual(Object.keys(prod.services), ['api', 'web']);
    assert.deepEqual(prod.services.api!.dependsOn, []);
    assert.deepEqual(prod.services.web!.dependsOn.map((dependency) => dependency.service), ['api']);
    assert.deepEqual(Object.keys(applyProduction(cfg, true).services), ['api', 'web'], 'applyProduction applies the list too');
    assert.throws(() => productionServices(cfg, true, ['postgres']), /service "postgres" is not in prod.services/);
    assert.doesNotThrow(() => productionServices(cfg, true, ['api']));

    const routed = await config(`prod: {services: [web]}
proxy: {port: auto, routes: {/api: api, /: web}}
services:
  api: {command: echo, port: 4000}
  web: {command: echo, port: 3000}
`);
    assert.throws(() => productionServices(routed, true), /proxy route \/api targets service "api", which prod.services leaves out/);
  });

  it('keeps the production service map prototype-free, so an inherited name is an unknown service', async () => {
    const cfg = await config(`prod: {services: [api, web]}
services:
  postgres: {image: postgres:16, port: 5432}
  api: {command: echo, port: 4000, depends_on: [postgres]}
  web: {command: echo, port: 3000, depends_on: [api]}
`);
    const filtered = productionServices(cfg, true, ['constructor']);
    assert.equal(Object.getPrototypeOf(filtered.services), null);
    assert.equal(Object.getPrototypeOf(applyProduction(cfg, true).services), null);
    for (const name of ['constructor', 'toString']) {
      assert.throws(() => expandAndOrderServices(filtered, [name]), new RegExp(`unknown service "${name}"`));
      assert.throws(() => expandAndOrderServices(applyProduction(cfg, true), [name]), new RegExp(`unknown service "${name}"`));
    }
  });

  it('env --prod prints the deployment view with secrets masked, and --reveal shows them', async () => {
    const cfg = await config(`prod: {require: [API_TOKEN]}
services:
  api:
    command: echo
    port: 4000
    env: {DATABASE_URL: "postgres://app:hunter2@localhost:5432/app", PLAIN: dev}
    prod: {env: {PLAIN: ''}}
`);
    const env: Record<string, string> = { ...isolatedEnv(cfg), API_TOKEN: 'abc', PLAIN: 'from-platform' };
    const run = (...extra: string[]) => runCli(cfg, ['env', 'api', '--prod', ...extra], env);
    const masked = run();
    assert.equal(masked.status, 0, masked.stderr);
    assert.match(masked.stdout, /^API_TOKEN="?\*\*\*"?$/m);
    assert.match(masked.stdout, /^DATABASE_URL="?postgres:\/\/app:\*\*\*@localhost:5432\/app"?$/m);
    assert.match(masked.stdout, /^PLAIN="?from-platform"?$/m, 'the platform wins over the blank prod.env entry');
    assert.match(run('--reveal').stdout, /^API_TOKEN="?abc"?$/m);
    delete env.API_TOKEN;
    const missing = run();
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stderr, /service api requires API_TOKEN in production/);
    assert.doesNotMatch(missing.stdout, /^API_TOKEN=/m);
    const dev = runCli(cfg, ['env', 'api', '--reveal'], env);
    assert.equal(dev.status, 0, dev.stderr);
  });

  it('env --prod still prints a service when an export it reads lacks its value', async () => {
    const cfg = await config(`services:
  db:
    command: echo
    port: 5432
    env: {DB_PASSWORD: {required: prod}}
    exports: {database_url: "postgres://app:\${env.DB_PASSWORD}@\${self.host}:\${self.port}/app"}
  api:
    command: echo
    port: 4000
    env: {DATABASE_URL: "\${db.database_url}", PLAIN: shown}
`);
    const env = isolatedEnv(cfg, 'DB_PASSWORD');
    const result = runCli(cfg, ['env', 'api', '--prod'], env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^PLAIN="?shown"?$/m);
    assert.doesNotMatch(result.stdout, /^DATABASE_URL=/m);
    assert.match(result.stderr, /DATABASE_URL is not shown: in export "db\.database_url": .*no env value for DB_PASSWORD/);

    // The development view too, with a key only required, and so without a value.
    await fs.writeFile(path.join(cfg.projectDir, 'portler.yml'), (await fs.readFile(path.join(cfg.projectDir, 'portler.yml'), 'utf8')).replace('required: prod', 'required: true'));
    const dev = runCli(cfg, ['env', 'api'], env);
    assert.equal(dev.status, 0, dev.stderr);
    assert.match(dev.stdout, /^PLAIN="?shown"?$/m);
    assert.match(dev.stderr, /DATABASE_URL is not shown/);
  });

  it('setup --prod refuses before running any step when a service or project requirement is missing', async () => {
    const service = await config(`prod: {setup: ["echo ran >> steps"]}
services:
  api:
    command: echo
    port: 4000
    env: {DATABASE_URL: "postgres://localhost/dev"}
    prod: {env: {DATABASE_URL: ''}}
`);
    const serviceEnv = isolatedEnv(service, 'DATABASE_URL');
    const missing = runCli(service, ['setup', '--prod'], serviceEnv);
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /service api requires DATABASE_URL in production/);
    await assert.rejects(fs.readFile(path.join(service.projectDir, 'steps'), 'utf8'), 'nothing ran without DATABASE_URL');
    serviceEnv.DATABASE_URL = 'postgres://db.internal/app';
    const supplied = runCli(service, ['setup', '--prod'], serviceEnv);
    assert.equal(supplied.status, 0, supplied.stderr);
    assert.equal(await fs.readFile(path.join(service.projectDir, 'steps'), 'utf8'), 'ran\n');

    const project = await config('services: {api: {command: echo, port: 4000}}');
    const write = (top: string) => fs.writeFile(path.join(project.projectDir, 'portler.yml'), `${top}
services:
  api:
    command: echo
    port: 4000
    env: {PUBLIC_URL: "https://api.example.com"}
`);
    const projectEnv = isolatedEnv(project, 'PUBLIC_URL');
    const run = () => runCli(project, ['setup', 'api', '--prod'], projectEnv);
    // api sets PUBLIC_URL itself and there are no top-level steps.
    await write("prod: {env: {PUBLIC_URL: ''}}");
    const overridden = run();
    assert.equal(overridden.status, 0, overridden.stderr);
    await write("prod: {env: {PUBLIC_URL: ''}, setup: ['echo ran >> steps']}");
    const withSteps = run();
    assert.equal(withSteps.status, 1, withSteps.stderr);
    assert.match(withSteps.stderr, /the project requires PUBLIC_URL in production/);
    await assert.rejects(fs.readFile(path.join(project.projectDir, 'steps'), 'utf8'), 'nothing ran without PUBLIC_URL');
    await write('prod: {require: [PUBLIC_URL]}');
    const explicit = run();
    assert.equal(explicit.status, 1, explicit.stderr);
    assert.match(explicit.stderr, /the project requires PUBLIC_URL in production/);
  });

  it('does not hand --prod the cached assignment of a service prod.services leaves out', async () => {
    const cfg = await config(`prod: {services: [api]}
services:
  db: {command: echo, port: 5432}
  api:
    command: echo
    port: 4000
    env: {DB_URL: "\${db.url}"}
    prod:
      setup: node -e "require('fs').writeFileSync('seen', process.env.DB_URL)"
`);
    const env = isolatedEnv(cfg);
    const run = (...args: string[]) => runCli(cfg, args, env);
    // A development run leaves db's assignment in state.json.
    const dev = run('env');
    assert.equal(dev.status, 0, dev.stderr);
    assert.match(dev.stdout, /^PORTLER_DB_URL=/m);
    const prod = run('env', '--prod');
    assert.equal(prod.status, 0, prod.stderr);
    assert.match(prod.stdout, /^PORTLER_API_URL=/m);
    assert.doesNotMatch(prod.stdout, /^PORTLER_DB_/m, 'db is external under --prod');
    const setup = run('setup', '--prod');
    assert.equal(setup.status, 1, 'db.url does not resolve under --prod, as in up --prod');
    assert.match(setup.stderr, /db\.url/);
    await assert.rejects(fs.access(path.join(cfg.projectDir, 'seen')), 'the production setup step did not run');
    assert.match(run('env').stdout, /^PORTLER_DB_URL=/m, 'state.json still holds the development assignment');
  });

  it('validates flag combinations, rejects --prod where it does not apply, and accepts it on volumes', async () => {
    assert.equal(parseArgs(['--no-setup'], 'up').setup, false);
    assert.throws(() => parseArgs(['--setup', '--no-setup'], 'up'), /cannot be combined/);
    await assert.rejects(main(['start', '--setup']), /does not apply/);
    await assert.rejects(main(['down', '--prod']), /does not apply/);
    await assert.rejects(main(['up', 'k8s', '--prod']), /do not apply to k8s/);
    await assert.rejects(main(['volumes', 'list', '--prod', '--file', '/nonexistent/portler.yml']), (error: Error) => !/does not apply/.test(error.message));
  });
});

describe('name: stable identity under --prod', () => {
  it('rejects names Docker would not accept or that contain the volume set separator', async () => {
    for (const bad of ['Todo', 'my app', '-todo', 'todo-', 'todo.', 'a--b', 'x'.repeat(41)]) {
      await assert.rejects(config(`name: ${JSON.stringify(bad)}\nservices:\n  api:\n    command: node -e ""\n    port: 3000\n`), /name must be/, `name ${bad}`);
    }
  });

  it('names the network, containers and volumes after the project under --prod, keeps explicit names, and changes nothing without a name', async () => {
    const cfg = await config(['name: todo', 'services:', '  api:', '    image: example/api', '    volumes: ["@data:/data"]', '  db:', '    image: postgres:16', '    container_name: my-db', ''].join('\n'));
    assert.notEqual(cfg.dockerNetwork, 'portler-todo', 'development keeps the hashed default');
    assert.notEqual(cfg.services.api?.docker?.containerName, 'portler-todo--api');
    assert.equal(volumeScope(cfg).owner, cfg.volumeRoot);

    const prod = applyProduction(cfg, true);
    assert.equal(prod.dockerNetwork, 'portler-todo');
    assert.equal(prod.services.api?.docker?.containerName, 'portler-todo--api');
    assert.equal(prod.services.db?.docker?.containerName, 'my-db', 'an explicit container name is kept');
    assert.deepEqual(volumeScope(prod), { prefix: 'portler-todo--', owner: 'todo' });
    assert.equal(volumeFullName(volumeScope(prod).prefix, 'data', 'migration'), 'portler-todo--data--migration');
    assert.equal(applyProduction(cfg, false).dockerNetwork, cfg.dockerNetwork, 'development is unchanged');

    const explicit = await config('name: todo\ndocker_network: shared\nservices:\n  api:\n    image: example/api\n');
    assert.equal(applyProduction(explicit, true).dockerNetwork, 'shared', 'an explicit docker_network is kept');
    const unnamed = await config('services:\n  api:\n    image: example/api\n');
    const unnamedProd = applyProduction(unnamed, true);
    assert.equal(unnamedProd.dockerNetwork, unnamed.dockerNetwork, 'unnamed: network unchanged');
    assert.equal(unnamedProd.services.api?.docker?.containerName, unnamed.services.api?.docker?.containerName, 'unnamed: container unchanged');
    assert.equal(volumeScope(unnamedProd).owner, unnamed.volumeRoot, 'unnamed: volume owner unchanged');
  });

  it('keeps the project name apart from the service and volume, so two names never share an object', async () => {
    const foo = applyProduction(await config('name: foo\nservices:\n  bar-api:\n    image: example/api\n    volumes: ["@bar-data:/data"]\n'), true);
    const fooBar = applyProduction(await config('name: foo-bar\nservices:\n  api:\n    image: example/api\n    volumes: ["@data:/data"]\n'), true);
    assert.equal(foo.services['bar-api']?.docker?.containerName, 'portler-foo--bar-api');
    assert.equal(fooBar.services.api?.docker?.containerName, 'portler-foo-bar--api');
    assert.notEqual(foo.services['bar-api']?.docker?.containerName, fooBar.services.api?.docker?.containerName);
    const fooVolume = volumeFullName(volumeScope(foo).prefix, 'bar-data');
    const fooBarVolume = volumeFullName(volumeScope(fooBar).prefix, 'data');
    assert.notEqual(fooVolume, fooBarVolume);
    assert.ok(!fooBarVolume.startsWith(volumeScope(foo).prefix), "foo's volume prefix does not cover foo-bar's volumes");
    assert.ok(!fooVolume.startsWith(volumeScope(fooBar).prefix));
  });
});
