import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkoutId, defaultDockerContainer } from '../src/config/naming.ts';
import { buildGeneratedEnv } from '../src/env/generate.ts';
import { fnv1aBase36 } from '../src/util/hash.ts';
import { resolveEnvMap, resolveEnvValue, resolveShellCommand } from '../src/env/resolve.ts';
import { normalizeEnvSpecs } from '../src/config/env-spec.ts';
import { parseDotEnv } from '../src/parse/dotenv.ts';
import { assertProductionRequirements, assertRequiredEnv, buildEffectiveEnv, composeProjectEnv, buildPrintableEnv, buildServiceEnv, maskSecrets, requiredEnvKeys } from '../src/env/service.ts';
import type { Assignments, PortlerConfig, ServiceConfig } from '../src/types/index.ts';

const base = { host: '127.0.0.1', urlHost: 'localhost', protocol: 'http' } as const;

function makeAssignments(): Assignments {
  return {
    api: { ...base, name: 'api', port: 52001, desiredPort: 4000, url: 'http://localhost:52001' },
    'db-main': { ...base, name: 'db-main', port: 52002, url: 'http://localhost:52002', containerName: 'portler-proj-abc-db-main', image: 'postgres:16-alpine' },
  };
}

function withProcessEnv(values: Record<string, string>, run: () => void): void {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('resolveEnvValue', () => {
  const assignments = makeAssignments();

  it('resolves service references and interpolations, and keeps dotted literals', () => {
    const cases: Array<[unknown, string]> = [
      ['api.url', 'http://localhost:52001'],
      ['api.port', '52001'],
      ['api.host', '127.0.0.1'],
      ['api.url_host', 'localhost'],
      ['api.urlHost', 'localhost'],
      ['api.protocol', 'http'],
      ['api.name', 'api'],
      ['api.desired_port', '4000'],
      ['db-main.container', 'portler-proj-abc-db-main'],
      ['db-main.container_name', 'portler-proj-abc-db-main'],
      ['db-main.image', 'postgres:16-alpine'],
      ['db-main.desired_port', ''],
      ['api.container', ''],
      ['api.image', ''],
      ['postgres://app:app@localhost:${db-main.port}/app', 'postgres://app:app@localhost:52002/app'],
      ['${api.url} and ${db-main.port}', 'http://localhost:52001 and 52002'],
      ['example.com', 'example.com'],
      ['file.txt', 'file.txt'],
      ['api.example.com', 'api.example.com'],
      [4000, '4000'],
      [true, 'true'],
      [false, 'false'],
      [null, ''],
      [undefined, ''],
    ];
    for (const [value, expected] of cases) assert.equal(resolveEnvValue(value, assignments), expected, String(value));
  });

  it('in an env value, rejects ${} and an unclosed ${a.b}, keeps them as text escaped with $$, and leaves ${a.b + 1} alone', () => {
    const value = { envValue: true };
    assert.throws(() => resolveEnvValue('${}', assignments, value), { message: '"${}" names no reference; write a service and property, like ${web.port}. If you mean the text "${}" itself, write "$${}".' });
    assert.throws(() => resolveEnvValue('x ${api.port', assignments, value), { message: '"${api.port" has no closing "}"; write ${api.port}. If you mean the text "${api.port" itself, write "$${api.port".' });
    assert.throws(() => resolveEnvValue('${api.', assignments, value), { message: '"${api." names no property; write one and a closing "}", like ${api.port}. If you mean the text "${api." itself, write "$${api.".' });
    // A `}` further on, after another reference, does not close it.
    assert.throws(() => resolveEnvValue('${api.port ${api.port}', assignments, value), /"\$\{api\.port" has no closing "\}"/);
    assert.equal(resolveEnvValue('$${} $${api.port', assignments, value), '${} ${api.port');
    assert.equal(resolveEnvValue('$${api.port ${api.port}', assignments, value), '${api.port 52001');
    assert.equal(resolveEnvValue('$${api.port}', assignments, value), '${api.port}');
    assert.equal(resolveEnvValue('node -e "console.log(`${process.env.PORT} ${a.b + 1}`)" ${api.port}', assignments, value), 'node -e "console.log(`${process.env.PORT} ${a.b + 1}`)" 52001');
    assert.deepEqual(resolveEnvMap({ A: '$${}', B: '${api.port}' }, assignments), { A: '${}', B: '52001' }, 'env maps are env values');
    assert.throws(() => resolveEnvMap({ A: '${}' }, assignments), /names no reference/);
  });

  it('passes ${} and an unclosed ${a.b on as written in a command, where a shell or script may mean them', () => {
    for (const command of ["node -e 'console.log(/[.*+?^${}()|]/)'", 'echo ${api.port', 'echo $${} $${api.port']) {
      assert.equal(resolveEnvValue(command, assignments), command);
      assert.deepEqual(resolveShellCommand(command, assignments), { command, env: {} });
    }
    assert.equal(resolveEnvValue('echo ${api.port} $${api.port}', assignments), 'echo 52001 ${api.port}');
  });

  it('rejects unknown properties and services without assignments, whole or interpolated', () => {
    assert.throws(() => resolveEnvValue('api.prot', assignments), /unknown property "prot" in service reference/);
    assert.throws(() => resolveEnvValue('backnd.port', assignments), /service "backnd" has no assigned port/);
    assert.throws(() => resolveEnvValue('x-${missing.port}-y', assignments), /service "missing" has no assigned port/);
    assert.throws(() => resolveEnvValue('x-${api.bogus}-y', assignments), /unknown property "bogus" in service reference/);
  });

  it('keeps $${a.b} as the text ${a.b}, whether or not it names a service', () => {
    const cases: Array<[string, string]> = [
      ['$${spring.profile}', '${spring.profile}'],
      ['$${api.port}', '${api.port}'],
      ['a $${api.port} b ${api.port} c', 'a ${api.port} b 52001 c'],
      ['$${env.HOME}/x', '${env.HOME}/x'],
      ['$$${api.port}', '$${api.port}'],
      // Only before a reference: other text keeps its $$.
      ['$${HOME}', '$${HOME}'],
      ['echo $$ ${api.port}', 'echo $$ 52001'],
      ['pa$$word', 'pa$$word'],
    ];
    for (const [value, expected] of cases) assert.equal(resolveEnvValue(value, assignments), expected, value);
  });

  it('says how to keep the text when a value only looks like a reference', () => {
    const message = (value: string, options = {}) => {
      try {
        resolveEnvValue(value, assignments, options);
      } catch (error) {
        return (error as Error).message;
      }
      return assert.fail(`${value} resolved`);
    };
    assert.match(message('x-${spring.profile}-y'), /unknown property "profile".* If you mean the text "\$\{spring\.profile\}" itself, write "\$\$\{spring\.profile\}"\.\n  You are on Portler [^\n]*\n  If it still fails on the newest Portler, open an issue at [^\n]*$/);
    assert.match(message('${missing.port}'), /has no assigned port.* write "\$\$\{missing\.port\}"\.$/);
    assert.match(message('${env.HOME}'), /only works inside a service's exports.* write "\$\$\{env\.HOME\}"\.$/);
    assert.match(message('api.json'), /unknown property "json".* A value that is exactly "api\.json" is read as a reference; portler\.yml cannot hold it as text/);
    assert.match(message('mail.host'), /service "mail" has no assigned port.* A value that is exactly "mail\.host" is read as a reference/);

    // The hint names the text that failed, once: inside an export, not the reference that reads the export.
    const config = { services: { api: { name: 'api', exports: { conn: 'x-${spring.profile}' } } } } as unknown as PortlerConfig;
    const nested = message('${api.conn}', { config });
    assert.match(nested, /^in export "api\.conn": cannot resolve "spring\.profile": service "spring" does not exist\./);
    assert.equal(nested.match(/itself, write/g)?.length, 1);
    assert.match(nested, /write "\$\$\{spring\.profile\}"\.$/);
    // A reference that is one, but cannot resolve here, is not text.
    assert.doesNotMatch(message('${self.port}'), /itself, write/);
    const withWorker = { services: { worker: { name: 'worker' } } } as unknown as PortlerConfig;
    assert.match(message('${worker.port}', { config: withWorker }), /service "worker" has no assigned port/);
    assert.doesNotMatch(message('${worker.port}', { config: withWorker }), /itself, write/);
    assert.doesNotMatch(message('worker.port', { config: withWorker }), /read as a reference/);
    assert.doesNotMatch(message('${proxy.url}', { config: { services: {}, proxy: {} } as unknown as PortlerConfig }), /itself, write/);
    assert.match(message('${proxy.url}', { config: { services: {} } as unknown as PortlerConfig }), /itself, write/);
  });
});

describe('the checkout id', () => {
  it('is the hash in the folder\'s container names, different per folder, and under --prod with name: the same in every folder', () => {
    const main = makeConfig({ api: makeService() });
    const worktree = { ...main, projectDir: '/project/.worktrees/feature' };
    assert.equal(checkoutId(main), fnv1aBase36('/project'));
    assert.ok(defaultDockerContainer('/project', 'api').includes(`-${checkoutId(main)}-`));
    assert.notEqual(checkoutId(worktree), checkoutId(main));
    assert.equal(resolveEnvValue('app_${portler.checkout_id}', {}, { config: worktree }), `app_${checkoutId(worktree)}`);
    assert.equal(resolveEnvValue('portler.checkout_id', {}, { config: main }), checkoutId(main), 'a bare reference resolves too');
    assert.equal(checkoutId({ ...main, name: 'shop' }), checkoutId(main), 'name: counts only under --prod');
    assert.equal(checkoutId({ ...worktree, name: 'shop', production: true }), checkoutId({ ...main, name: 'shop', production: true }));
    assert.equal(checkoutId({ ...main, production: true }), checkoutId(main), 'without name:, --prod keeps the folder\'s, as container names do');
    assert.equal(buildGeneratedEnv({}, worktree).PORTLER_CHECKOUT_ID, checkoutId(worktree));
    withProcessEnv({ PORTLER_CHECKOUT_ID: 'old' }, () => {
      for (const config of [worktree, { ...worktree, production: true }]) {
        assert.equal(composeProjectEnv(config, {}, {}).env.PORTLER_CHECKOUT_ID, checkoutId(worktree), 'top-level setup gets the generated value, not the shell\'s');
      }
    });
    assert.throws(() => resolveEnvValue('${portler.checkout}', {}, { config: main }), /unknown property "checkout" in "portler\.checkout"\. Valid properties of portler: checkout_id\./);
    assert.throws(() => resolveEnvValue('${portler.checkout_id}', {}), /cannot resolve "portler\.checkout_id" without the project's portler\.yml/);
    assert.equal(resolveEnvValue('portler.example', {}, { config: main }), 'portler.example', 'other text stays text');
    assert.throws(() => resolveEnvValue('portler.checkot_id', {}, { config: main }), /unknown property "checkot_id" in "portler\.checkot_id" \(did you mean "checkout_id"\?\)/, 'a typo is no text');
    assert.throws(() => resolveEnvValue('portler.port', {}, { config: main }), /unknown property "port" in "portler\.port"/);
    assert.throws(() => resolveEnvValue('portlr.checkout_id', {}, { config: main }), /cannot resolve "portlr\.checkout_id": service "portlr" does not exist \(did you mean "portler"\?\)/);
    assert.equal(resolveEnvValue('stripe.checkout_id', {}, { config: main }), 'stripe.checkout_id', 'another name with that property stays text');
  });
});

describe('buildGeneratedEnv', () => {
  it('exposes PORTLER_* values for every assignment, and omits the ones it lacks', () => {
    const env = buildGeneratedEnv(makeAssignments());
    assert.deepEqual(env, {
      PORTLER_SERVICE_NAMES: 'api,db-main',
      PORTLER_API_PORT: '52001',
      PORTLER_API_URL: 'http://localhost:52001',
      PORTLER_API_HOST: '127.0.0.1',
      PORTLER_API_URL_HOST: 'localhost',
      PORTLER_API_PROTOCOL: 'http',
      PORTLER_API_DESIRED_PORT: '4000',
      PORTLER_DB_MAIN_PORT: '52002',
      PORTLER_DB_MAIN_URL: 'http://localhost:52002',
      PORTLER_DB_MAIN_HOST: '127.0.0.1',
      PORTLER_DB_MAIN_URL_HOST: 'localhost',
      PORTLER_DB_MAIN_PROTOCOL: 'http',
      PORTLER_DB_MAIN_CONTAINER: 'portler-proj-abc-db-main',
      PORTLER_DB_MAIN_IMAGE: 'postgres:16-alpine',
    });
  });
});

function makeConfig(services: Record<string, ServiceConfig>, env: Record<string, unknown> = {}): PortlerConfig {
  return {
    ...base, filePath: '/project/portler.yml', projectDir: '/project', useEnv: [], env, portRange: { start: 22000, end: 22499 },
    preferDeclaredPort: false, dockerNetwork: 'portler-net', volumeRoot: '/project', volumes: [], k8sNamespace: 'portler-test', services,
  };
}

function makeService(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
  return { ...base, name: 'api', command: 'npm run dev', cwd: '.', port: 4000, portEnv: ['PORT'], env: {}, preferDeclaredPort: false, dependsOn: [], ...overrides };
}

describe('buildServiceEnv', () => {
  it('layers base, root, generated, and service env with increasing precedence, generated values on top', () => {
    const service = makeService({ env: { FROM_SERVICE: 'service', SHARED: 'service-wins', PORTLER_API_PORT: '1' } });
    const config = makeConfig({ api: service }, { FROM_ROOT: 'root', SHARED: 'root' });
    const assignments = makeAssignments();
    const generated = buildGeneratedEnv(assignments);

    const { env, explicitKeys } = buildServiceEnv(config, service, { FROM_BASE: 'base', SHARED: 'base' }, generated, assignments);

    assert.equal(env.FROM_BASE, 'base');
    assert.equal(env.FROM_ROOT, 'root');
    assert.equal(env.FROM_SERVICE, 'service');
    assert.equal(env.SHARED, 'service-wins');
    assert.equal(env.PORTLER_SERVICE_NAME, 'api');
    assert.equal(env.PORTLER_API_URL, 'http://localhost:52001');
    assert.equal(env.PORT, '52001');
    assert.equal(env.PORTLER_API_PORT, '52001', 'generated values win over service env');
    assert.equal(buildPrintableEnv(config, service, generated, assignments).PORTLER_API_PORT, '52001', 'and in the printable env');

    for (const key of ['FROM_BASE', 'FROM_ROOT', 'FROM_SERVICE', 'SHARED', 'PORT', 'PORTLER_SERVICE_NAME']) {
      assert.equal(explicitKeys.has(key), true, `expected explicit key ${key}`);
    }
    assert.equal(explicitKeys.has('PATH'), false);
  });

  it('lets the deployment win over portler.yml in production, except for generated values, and forwards only named keys', () => {
    const service = makeService({ env: { FROM_SERVICE: 'service', SHARED: 'service', SHELL_WINS: 'service' }, prod: { env: {}, require: ['TOKEN'] } });
    const config = makeConfig({ api: service }, { FROM_ROOT: 'root', SHARED: 'root' });
    const baseEnv = { SHARED: 'file', SHELL_WINS: 'file', FROM_FILE: 'file', TOKEN: 'file' };
    const assignments = makeAssignments();
    const generated = buildGeneratedEnv(assignments);
    withProcessEnv({ SHELL_WINS: 'shell', PORTLER_API_PORT: 'shell', PORT: '1' }, () => {
      const dev = buildServiceEnv(config, service, baseEnv, generated, assignments);
      assert.equal(dev.env.SHARED, 'service', 'development: config wins');
      assert.equal(dev.env.SHELL_WINS, 'service');

      const prod = buildServiceEnv({ ...config, production: true }, service, baseEnv, generated, assignments);
      assert.equal(prod.env.SHELL_WINS, 'shell', 'production: the process env wins over file and config');
      assert.equal(prod.env.SHARED, 'file', 'production: the use_env file wins over config');
      assert.equal(prod.env.FROM_ROOT, 'root');
      assert.equal(prod.env.FROM_SERVICE, 'service');
      assert.equal(prod.env.FROM_FILE, 'file', 'a key only the file has is still in the local process env');
      assert.equal(prod.env.TOKEN, 'file');
      assert.equal(prod.env.PORTLER_API_PORT, '52001', 'generated values stay Portler\'s');
      assert.equal(prod.env.PORT, '52001', 'port_env stays Portler\'s');
      assert.equal(prod.env.PORTLER_SERVICE_NAME, 'api');
      assert.ok(dev.explicitKeys.has('FROM_FILE'), 'development forwards the env files');
      assert.ok(prod.explicitKeys.has('TOKEN'), 'production forwards prod.require keys');
      assert.deepEqual([...prod.explicitKeys].sort(), [...dev.explicitKeys].filter((key) => key !== 'FROM_FILE').sort(), 'production forwards only named keys');
    });
  });

  it('does not resolve config values the deployment overrides in production', () => {
    const service = makeService({ env: { DB_URL: 'missing.url', KEEP: 'api.url' } });
    const config = makeConfig({ api: service }, { ROOT_URL: 'missing.url' });
    const assignments = makeAssignments();
    const generated = buildGeneratedEnv(assignments);
    assert.throws(() => buildServiceEnv(config, service, { DB_URL: 'file', ROOT_URL: 'file' }, generated, assignments), /cannot resolve|no assigned port/);
    const prod = { ...config, production: true };
    assert.throws(() => buildServiceEnv(prod, service, {}, generated, assignments), /cannot resolve|no assigned port/);
    withProcessEnv({ ROOT_URL: 'shell' }, () => {
      const { env, explicitKeys } = buildServiceEnv(prod, service, { DB_URL: 'file' }, generated, assignments);
      assert.equal(env.DB_URL, 'file', 'the use_env file replaces the unresolvable config value');
      assert.equal(env.ROOT_URL, 'shell', 'the process env replaces the unresolvable config value');
      assert.equal(env.KEEP, 'http://localhost:52001', 'other config values still resolve');
      assert.equal(explicitKeys.has('DB_URL') && explicitKeys.has('ROOT_URL'), true, 'overridden keys still reach containers');
    });
  });

  it('does not resolve a root value the service replaces, in either mode', () => {
    // The root URL is a dangling reference that api's own env (prod.env after applyProduction) replaces.
    const service = makeService({ env: { URL: 'https://api.example' } });
    const config = makeConfig({ api: service }, { URL: 'missing.url', OTHER: 'api.url' });
    const assignments = makeAssignments();
    const generated = buildGeneratedEnv(assignments);
    const dev = buildServiceEnv(config, service, {}, generated, assignments);
    assert.equal(dev.env.URL, 'https://api.example');
    assert.equal(dev.env.OTHER, 'http://localhost:52001', 'other root values still resolve');
    const prod = { ...config, production: true };
    assert.equal(buildServiceEnv(prod, service, {}, generated, assignments).env.URL, 'https://api.example');
    assert.equal(buildPrintableEnv(config, service, generated, assignments).URL, 'https://api.example', 'portler env agrees with up');
    assert.throws(() => buildServiceEnv(config, makeService({}), {}, generated, assignments), /cannot resolve|no assigned port/);
  });

  it('takes a required key from the deployment only, counts a blank prod.env entry as required, and reports the missing ones', () => {
    const service = makeService({ env: { DB: 'missing.url' }, prod: { env: {}, require: ['DB', 'DEPLOY_SECRET'] } });
    const config = { ...makeConfig({ api: service }), production: true };
    const assignments = makeAssignments();
    const generated = buildGeneratedEnv(assignments);
    assert.deepEqual(requiredEnvKeys(config, service), ['DB', 'DEPLOY_SECRET']);
    const without = buildServiceEnv(config, service, {}, generated, assignments);
    assert.equal(without.env.DB, undefined, 'the config value of a required key is not used');
    assert.throws(() => assertRequiredEnv('service api', requiredEnvKeys(config, service), without.env), /service api requires DB, DEPLOY_SECRET in production/);
    const withFile = buildServiceEnv(config, service, { DB: 'postgres://x', DEPLOY_SECRET: '' }, generated, assignments);
    assert.throws(() => assertRequiredEnv('service api', requiredEnvKeys(config, service), withFile.env), /requires DEPLOY_SECRET in production/);
    assert.doesNotThrow(() => assertRequiredEnv('service api', requiredEnvKeys(config, service), { ...withFile.env, DEPLOY_SECRET: 's' }));

    // `prod.env: {KEY: ''}` or a bare `KEY:` (null) means the deployment supplies the key.
    const blank = makeService({ env: { DATABASE_URL: 'postgres://dev' }, prod: { env: { DATABASE_URL: '', TOKEN: null, NODE_ENV: 'production' }, require: [] } });
    assert.deepEqual(requiredEnvKeys(config, blank).sort(), ['DATABASE_URL', 'TOKEN']);
    assert.throws(() => assertRequiredEnv('service api', requiredEnvKeys(config, blank), { NODE_ENV: 'production' }), /requires DATABASE_URL, TOKEN in production/);
  });

  it('requires a blank top-level prod.env entry of the project only while its top-level setup runs', () => {
    const own = makeService({ name: 'own', env: { PUBLIC_URL: 'https://own.example' } });
    const plain = makeService({ name: 'plain' });
    const blank = { ...makeConfig({ own, plain }), production: true, prod: { env: { PUBLIC_URL: '' }, require: [] } };
    assert.doesNotThrow(() => assertProductionRequirements(blank, ['own'], {}));
    assert.throws(() => assertProductionRequirements(blank, ['own', 'plain'], {}), /service plain requires PUBLIC_URL/);
    const withSetup = { ...blank, setup: [{ run: 'echo' }] };
    assert.throws(() => assertProductionRequirements(withSetup, ['own'], {}), /the project requires PUBLIC_URL/);
    assert.doesNotThrow(() => assertProductionRequirements(withSetup, ['own'], {}, { projectSetup: false }));
    const explicit = { ...blank, prod: { env: {}, require: ['PUBLIC_URL'] } };
    assert.throws(() => assertProductionRequirements(explicit, ['own'], {}, { projectSetup: false }), /the project requires PUBLIC_URL/);
  });

  it('masks generic key-like names too, not only the usual suspects', () => {
    const masked = maskSecrets({ SIGNING_KEY: 'a', ENCRYPTION_KEY: 'b', SSH_KEY: 'c', KEY: 'd', PASSPHRASE: 'e', TLS_CERT: 'f', KEYCLOAK_URL: 'http://kc', PUBLIC_PORT: '80' });
    assert.deepEqual(masked, { SIGNING_KEY: '***', ENCRYPTION_KEY: '***', SSH_KEY: '***', KEY: '***', PASSPHRASE: '***', TLS_CERT: '***', KEYCLOAK_URL: 'http://kc', PUBLIC_PORT: '80' });
  });

  it('prints the deployment view with secrets masked', () => {
    const service = makeService({ env: { DATABASE_URL: 'postgres://app:hunter2@db:5432/app', API_TOKEN: 'abc', PLAIN: 'x' } });
    const config = { ...makeConfig({ api: service }, { ROOT_VALUE: 'r' }), production: true };
    const assignments = makeAssignments();
    const generated = buildGeneratedEnv(assignments);
    const effective = buildEffectiveEnv(config, service, { FILE_ONLY: 'f', PLAIN: 'from-file' }, generated, assignments);
    assert.equal(effective.PLAIN, 'from-file', 'the deployment value');
    assert.equal(effective.ROOT_VALUE, 'r');
    assert.equal(effective.FILE_ONLY, undefined, 'only forwarded keys are shown');
    assert.equal(effective.PORTLER_SERVICE_NAME, 'api');
    assert.equal(effective.pnpm_config_verify_deps_before_run, undefined, 'Portler-internal keys are not shown');
    const masked = maskSecrets(effective);
    assert.equal(masked.API_TOKEN, '***');
    assert.equal(masked.DATABASE_URL, 'postgres://app:***@db:5432/app');
    assert.equal(masked.PLAIN, 'from-file');
    assert.equal(maskSecrets(effective, true).API_TOKEN, 'abc');
    const root = buildEffectiveEnv(config, null, { FILE_ONLY: 'f' }, generated, assignments);
    assert.equal(root.ROOT_VALUE, 'r');
    assert.equal(root.FILE_ONLY, undefined);
    assert.ok(root.PORTLER_API_PORT);
  });

});

describe('names that exist on Object.prototype', () => {
  it('are not services or assignments', () => {
    const assignments = makeAssignments();
    assert.equal(resolveEnvValue('toString.txt', assignments), 'toString.txt');
    assert.equal(resolveEnvValue('constructor.js', assignments), 'constructor.js');
    assert.throws(() => resolveEnvValue('${toString.port}', assignments), /toString/);
  });

  it('refuses __proto__ and other invalid env keys instead of dropping them', () => {
    assert.throws(() => resolveEnvMap({ 'BAD-KEY': 'x' }, makeAssignments()), /invalid env key "BAD-KEY"/);
    assert.throws(() => parseDotEnv('__proto__=x\n'), /invalid env key/);
    assert.throws(() => normalizeEnvSpecs(JSON.parse('{"__proto__": {"value": "x"}}') as Record<string, unknown>, 'env'), /env\.__proto__ is not a valid env key/);
  });
});
