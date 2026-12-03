import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli/index.ts';
import {
  assertReleaseMinVersion,
  compareSemver,
  parseReleaseManifest,
  renderCompose,
  verifyPortlerConfigSha256,
} from '../src/compose/index.ts';
import { configForRunMode, loadConfigFromText } from '../src/config/index.ts';
import { applyProduction } from '../src/config/production.ts';
import { parseYaml } from '../src/parse/yaml.ts';
import { pathExists } from '../src/util/fs.ts';
import type { UnknownMap } from '../src/types/index.ts';

function sha256(text: string | Uint8Array): string {
  const hash = createHash('sha256');
  if (typeof text === 'string') hash.update(text, 'utf8');
  else hash.update(text);
  return hash.digest('hex');
}

async function captureMain(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;

  try {
    const code = await main(argv);
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

const HELLO_PORTLER_YML = [
  '# A tiny two-service app embedded in deploy.json.',
  'proxy:',
  '  routes:',
  '    /api: api',
  '    /: web',
  '',
  'prod:',
  '  services: [api, web]',
  '',
  'services:',
  '  api:',
  '    image: docker.io/traefik/whoami:v1.11.0',
  '    port: 80',
  '    healthcheck:',
  '      type: http',
  '',
  '  web:',
  '    image: docker.io/library/nginx:1.29-alpine',
  '    port: 80',
  '    depends_on: api',
  '    volumes:',
  "      - '@website:/usr/share/nginx/html'",
  '    healthcheck:',
  '      type: http',
  '',
].join('\n');

const API_DIGEST = 'sha256:200689790a0a0ea48ca45992e0450bc26ccab5307375b41c84dfc4f2475937ab';
const WEB_DIGEST = 'sha256:5616878291a2eed594aee8db4dade5878cf7edcb475e59193904b198d9b830de';

function helloManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'release',
    name: 'hello-cloudler',
    version: 'v1.0.0',
    createdAt: '2026-10-20T00:00:00.000Z',
    source: {
      repository: 'YJJosh/Cloudler',
      ref: 'refs/heads/main',
      commit: '20e601b04285b18dcf2de73a3f3816d4cc1effb3',
      url: 'https://github.com/YJJosh/Cloudler/tree/20e601b04285b18dcf2de73a3f3816d4cc1effb3',
      archiveUrl: 'https://github.com/YJJosh/Cloudler/archive/20e601b04285b18dcf2de73a3f3816d4cc1effb3.tar.gz',
    },
    portler: {
      path: 'examples/hello/portler.yml',
      minVersion: '0.3.0',
      config: HELLO_PORTLER_YML,
      sha256: sha256(HELLO_PORTLER_YML),
    },
    images: {
      api: {
        repository: 'docker.io/traefik/whoami',
        tag: 'v1.11.0',
        digest: API_DIGEST,
        ref: `docker.io/traefik/whoami@${API_DIGEST}`,
      },
      web: {
        repository: 'docker.io/library/nginx',
        tag: '1.29-alpine',
        digest: WEB_DIGEST,
        ref: `docker.io/library/nginx@${WEB_DIGEST}`,
      },
    },
    ...overrides,
  };
}

let tempDir: string;
let globalDir: string;
let previousCwd: string;
let previousGlobalDir: string | undefined;

beforeEach(async () => {
  previousCwd = process.cwd();
  previousGlobalDir = process.env.PORTLER_GLOBAL_DIR;
  tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-compose-test-')));
  globalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-compose-global-'));
  process.env.PORTLER_GLOBAL_DIR = globalDir;
  process.chdir(tempDir);
});

afterEach(async () => {
  process.chdir(previousCwd);
  if (previousGlobalDir === undefined) delete process.env.PORTLER_GLOBAL_DIR;
  else process.env.PORTLER_GLOBAL_DIR = previousGlobalDir;
  await fs.rm(tempDir, { recursive: true, force: true });
  await fs.rm(globalDir, { recursive: true, force: true });
});

describe('release manifest verification', () => {
  it('accepts a valid manifest and verifies embedded portler.config sha256', () => {
    const manifest = parseReleaseManifest(helloManifest());
    assert.equal(manifest.name, 'hello-cloudler');
    assert.equal(manifest.images.api?.ref, `docker.io/traefik/whoami@${API_DIGEST}`);
    assert.doesNotThrow(() => assertReleaseMinVersion(manifest, '0.5.1'));
  });

  it('fails closed on portler.config sha256 mismatch or missing sha256', () => {
    const mismatched = helloManifest({
      portler: {
        path: 'portler.yml',
        config: HELLO_PORTLER_YML,
        sha256: '0'.repeat(64),
      },
    });
    assert.throws(() => parseReleaseManifest(mismatched), /sha256 mismatch/);

    const tampered = helloManifest({
      portler: {
        path: 'portler.yml',
        config: `${HELLO_PORTLER_YML}\n# tampered`,
        sha256: sha256(HELLO_PORTLER_YML),
      },
    });
    assert.throws(() => parseReleaseManifest(tampered), /sha256 mismatch/);

    const missingHash = helloManifest({
      portler: {
        path: 'portler.yml',
        config: HELLO_PORTLER_YML,
      },
    });
    assert.throws(() => parseReleaseManifest(missingHash), /portler\.sha256 is required/);
    assert.throws(() => verifyPortlerConfigSha256('abc', 'not-hex'), /64-character lowercase hex/);
  });

  it('rejects unsupported schemaVersion, bad image digests, bare digest refs, $ in refs, and unsatisfied minVersion', () => {
    assert.throws(() => parseReleaseManifest(helloManifest({ schemaVersion: 2 })), /unsupported schemaVersion 2/);

    const badRef = helloManifest({
      images: {
        api: {
          repository: 'docker.io/traefik/whoami',
          digest: API_DIGEST,
          ref: 'docker.io/traefik/whoami:v1.11.0',
        },
      },
    });
    assert.throws(() => parseReleaseManifest(badRef), /must end with "@sha256:/);

    const bareDigest = helloManifest({
      images: {
        api: {
          digest: API_DIGEST,
          ref: `@${API_DIGEST}`,
        },
      },
    });
    assert.throws(() => parseReleaseManifest(bareDigest), /must include an image repository/);

    const interpolatedRef = helloManifest({
      images: {
        api: {
          digest: API_DIGEST,
          ref: `\${EVIL}/whoami@${API_DIGEST}`,
        },
      },
    });
    assert.throws(() => parseReleaseManifest(interpolatedRef), /without whitespace or "\$"/);

    const mismatchedRepo = helloManifest({
      images: {
        api: {
          repository: 'docker.io/other/repo',
          digest: API_DIGEST,
          ref: `docker.io/traefik/whoami@${API_DIGEST}`,
        },
      },
    });
    assert.throws(() => parseReleaseManifest(mismatchedRepo), /must equal/);

    const futureMin = parseReleaseManifest(
      helloManifest({
        portler: {
          path: 'portler.yml',
          minVersion: '99.0.0',
          config: HELLO_PORTLER_YML,
          sha256: sha256(HELLO_PORTLER_YML),
        },
      }),
    );
    assert.throws(() => assertReleaseMinVersion(futureMin, '0.5.1'), /requires Portler >= 99\.0\.0/);

    assert.equal(compareSemver('0.5.1', '0.3.0'), 1);
    assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0'), -1);
    assert.equal(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10'), -1);
  });
});

describe('compose mapping and secrets', () => {
  it('maps ports, port_env, env, secrets, exports, depends_on, volumes, healthchecks and proxy labels', async () => {
    const yaml = [
      'name: shop',
      'proxy:',
      '  port: 8080',
      '  allowed_hosts: [shop.example]',
      '  trusted_proxies: [10.0.0.10]',
      '  routes:',
      '    /api/$tenant: api',
      '    /api: api',
      '    /: web',
      'env:',
      '  SHARED_LITERAL: "cost=$10"',
      '  SESSION_SECRET: { generate: true }',
      '  API_KEY: { value: dev-only-secret, secret: true }',
      '  OPTIONAL_SECRET: { secret: true }',
      '  PUBLIC_KEY: { value: visible-key, secret: false }',
      '  REQUIRED_MISSING: { required: true }',
      '  REQUIRED_WITH_VALUE: { value: active, required: true }',
      '  REQUIRED_WITH_DEFAULT: { default: fallback, required: true }',
      'services:',
      '  db:',
      '    use: postgres@18',
      '  dns:',
      '    image: coredns/coredns:1.11',
      '    port: 53',
      '    transport: tcp+udp',
      '    healthcheck: none',
      '  api:',
      '    build:',
      '      context: ./$dir',
      '      dockerfile: apps/api/Dockerfile',
      '      target: prod',
      '      args:',
      '        APP_COST: "$5"',
      '    port: 4000',
      '    port_env: [PORT, APP_PORT]',
      '    command: node server.js --port $PORT',
      '    depends_on:',
      '      db: ready',
      '      dns: ready',
      '    env:',
      '      DATABASE_URL: ${db.database_url}',
      '      DB_CONTAINER: ${db.container}',
      '      OPTIONAL_FLAG: { default: on }',
      `      JSON_DEFAULT: { default: '{"a":1}' }`,
      `      UNBALANCED_DEFAULT: { default: 'x}y' }`,
      '    volumes:',
      '      - ./config:/etc/app:ro',
      '      - shared-cache:/var/cache',
      '    healthcheck:',
      '      command: test -f /tmp/ready',
      '      interval_ms: 10000',
      '      timeout_ms: 30000',
      '  web:',
      '    image: nginx:1.29-alpine',
      '    port: 80',
      '    depends_on:',
      '      api: started',
      '    healthcheck:',
      '      type: tcp',
      '',
    ].join('\n');

    const loaded = await loadConfigFromText(yaml, path.join(tempDir, 'portler.yml'), tempDir);
    const dockerConfig = configForRunMode(loaded, 'docker');
    const rendered = renderCompose(dockerConfig, ['db', 'dns', 'api', 'web']);
    const parsed = parseYaml(rendered.yaml, 'compose.yaml');
    const services = parsed.services as Record<string, UnknownMap>;

    // Secrets are never printed.
    assert.ok(!rendered.yaml.includes('dev-only-secret'), 'secret: true value must not be printed');
    assert.ok(!rendered.yaml.includes('POSTGRES_PASSWORD: postgres'), 'preset secret default must not be printed');

    // Preset postgres unwraps `docker exec ${self.container}` and requires secret password.
    const db = services.db!;
    assert.equal(db.image, 'postgres:18-alpine');
    assert.deepEqual(db.expose, ['5432']);
    assert.equal(db.ports, undefined);
    const dbEnv = db.environment as Record<string, string>;
    assert.equal(dbEnv.POSTGRES_USER, '${POSTGRES_USER:-postgres}');
    assert.equal(dbEnv.POSTGRES_PASSWORD, '${POSTGRES_PASSWORD:?required}');
    assert.equal(dbEnv.POSTGRES_DB, '${POSTGRES_DB:-app}');
    const dbHc = db.healthcheck as UnknownMap;
    assert.deepEqual(dbHc.test, ['CMD-SHELL', `sh -c 'PGPASSWORD="$$POSTGRES_PASSWORD" psql -w -h 127.0.0.1 -p 5432 -U "$$POSTGRES_USER" -d "$$POSTGRES_DB" -qtAc "select 1" >/dev/null'`]);
    assert.equal(dbHc.interval, '5s');
    assert.equal(dbHc.retries, 24);

    // UDP/TCP expose + healthcheck: none.
    assert.deepEqual(services.dns!.expose, ['53', '53/udp']);
    assert.deepEqual(services.dns!.healthcheck, { disable: true });

    // API build ($ escaped), command escaping, env, secrets, exports, depends_on, command healthcheck, proxy labels.
    const api = services.api!;
    assert.equal(api.image, undefined, 'implicit default image is omitted when build: is present');
    assert.deepEqual(api.build, {
      context: './$$dir',
      dockerfile: 'apps/api/Dockerfile',
      target: 'prod',
      args: { APP_COST: '$$5' },
    });
    assert.deepEqual(api.command, ['sh', '-lc', 'node server.js --port $$PORT']);
    assert.deepEqual(api.expose, ['4000']);
    const apiEnv = api.environment as Record<string, string>;
    assert.equal(apiEnv.PORT, '4000');
    assert.equal(apiEnv.APP_PORT, '4000');
    assert.equal(apiEnv.SHARED_LITERAL, 'cost=$$10');
    assert.equal(apiEnv.API_KEY, '${API_KEY:?required}');
    assert.equal(apiEnv.OPTIONAL_SECRET, '${OPTIONAL_SECRET}');
    assert.equal(apiEnv.SESSION_SECRET, '${SESSION_SECRET:?required}');
    assert.equal(apiEnv.PUBLIC_KEY, 'visible-key');
    assert.equal(apiEnv.REQUIRED_MISSING, '${REQUIRED_MISSING:?required}');
    assert.equal(apiEnv.REQUIRED_WITH_VALUE, 'active');
    assert.equal(apiEnv.REQUIRED_WITH_DEFAULT, '${REQUIRED_WITH_DEFAULT:-fallback}');
    assert.equal(apiEnv.OPTIONAL_FLAG, '${OPTIONAL_FLAG:-on}');
    assert.equal(apiEnv.JSON_DEFAULT, '${JSON_DEFAULT:-{"a":1}}');
    assert.equal(apiEnv.UNBALANCED_DEFAULT, 'x}y');
    assert.equal(apiEnv.DB_CONTAINER, 'db');
    assert.equal(
      apiEnv.DATABASE_URL,
      'postgres://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:?required}@db:5432/${POSTGRES_DB:-app}',
    );
    assert.deepEqual(api.depends_on, {
      db: { condition: 'service_healthy' },
      dns: { condition: 'service_started' },
    });
    assert.deepEqual(api.volumes, ['./config:/etc/app:ro', 'shared-cache:/var/cache']);
    const apiHc = api.healthcheck as UnknownMap;
    assert.equal(apiHc.interval, '10s');
    assert.equal(apiHc.timeout, '5s');
    assert.equal(apiHc.retries, 3);
    assert.deepEqual(apiHc.test, ['CMD-SHELL', 'test -f /tmp/ready']);

    const apiLabels = api.labels as Record<string, string>;
    assert.deepEqual(JSON.parse(apiLabels['portler.proxy.routes']!), ['/api/$$tenant', '/api']);
    assert.equal(apiLabels['portler.proxy.target_port'], '4000');
    assert.equal(apiLabels['portler.proxy.port'], '8080');
    assert.deepEqual(JSON.parse(apiLabels['portler.proxy.allowed_hosts']!), ['shop.example']);
    assert.deepEqual(JSON.parse(apiLabels['portler.proxy.trusted_proxies']!), ['10.0.0.10']);

    // Web depends_on started; tcp healthcheck omitted with a warning.
    assert.deepEqual(services.web!.depends_on, { api: { condition: 'service_started' } });
    assert.equal(services.web!.healthcheck, undefined);
    assert.ok(rendered.warnings.some((w) => w.includes('tcp healthcheck runs from the host')));
    assert.ok(rendered.warnings.some((w) => w.includes('healthcheck.command runs inside the container')));
    assert.ok(rendered.warnings.some((w) => w.includes('UNBALANCED_DEFAULT')));

    // Top-level volumes: managed db-data (project-scoped) + plain shared-cache marked external with literal engine name.
    const volumes = parsed.volumes as Record<string, UnknownMap>;
    assert.ok(volumes['db-data']);
    assert.match(String(volumes['db-data']!.name), /^portler-.*-db-data$/);
    assert.deepEqual(volumes['shared-cache'], { name: 'shared-cache', external: true });
  });

  it('applies --prod overrides, withholds URL passwords and secret-looking names unless secret: false, omits setup with warnings, and uses stable named volumes', async () => {
    const yaml = [
      'name: myapp',
      'setup:',
      '  - npm ci',
      'env:',
      '  NODE_ENV: development',
      '  TOKEN_TTL: "3600"',
      '  SESSION_TOKEN_TTL: {value: "60", secret: false}',
      '  CONNECT_URL: postgres://app:literal-secret@db:5432/app',
      'prod:',
      '  services: [api]',
      '  require: [STRIPE_SECRET]',
      '  env:',
      '    NODE_ENV: production',
      '    DATABASE_URL: ""',
      'services:',
      '  db:',
      '    use: postgres@18',
      '  api:',
      '    image: example/api:1',
      '    port: 4000',
      '    port_env: PORT',
      '    command: npm run dev',
      '    depends_on: [db]',
      '    volumes:',
      '      - "@uploads:/app/uploads"',
      '    setup:',
      '      - npm run migrate',
      '    prod:',
      '      command: npm start',
      '      env:',
      '        LOG_LEVEL: info',
      '',
    ].join('\n');

    await fs.writeFile(path.join(tempDir, 'portler.yml'), yaml, 'utf8');
    const result = await captureMain(['compose', 'render', '--prod']);
    assert.equal(result.code, 0);

    assert.match(result.stderr, /top-level setup has 1 step that Docker Compose cannot run; omitted/);
    assert.match(result.stderr, /service "api" has 1 setup step that Docker Compose cannot run; omitted/);

    const parsed = parseYaml(result.stdout, 'compose.yaml');
    const services = parsed.services as Record<string, UnknownMap>;
    assert.deepEqual(Object.keys(services), ['api']);

    const api = services.api!;
    assert.deepEqual(api.command, ['sh', '-lc', 'npm start']);
    assert.equal(api.depends_on, undefined, 'dependency on excluded prod service is dropped');

    const apiEnv = api.environment as Record<string, string>;
    assert.equal(apiEnv.NODE_ENV, 'production');
    assert.equal(apiEnv.LOG_LEVEL, 'info');
    assert.equal(apiEnv.PORT, '4000');
    assert.equal(apiEnv.TOKEN_TTL, '${TOKEN_TTL:?required}', 'a secret-looking name is withheld under --prod, like k8s render --prod');
    assert.equal(apiEnv.SESSION_TOKEN_TTL, '60', 'secret: false keeps a secret-looking name');
    assert.equal(apiEnv.CONNECT_URL, '${CONNECT_URL:?required}', 'literal URL password withheld under --prod');
    assert.equal(apiEnv.DATABASE_URL, '${DATABASE_URL:?required}');
    assert.equal(apiEnv.STRIPE_SECRET, '${STRIPE_SECRET:?required}');
    assert.ok(!result.stdout.includes('literal-secret'));

    const volumes = parsed.volumes as Record<string, UnknownMap>;
    assert.deepEqual(volumes.uploads, {
      name: 'portler-myapp--uploads',
      labels: { 'portler.project': 'myapp', 'portler.volume': 'uploads' },
    });
  });

  it('suppresses setup warnings when prod.setup is empty and warns on host-only docker exec healthchecks', async () => {
    const yaml = [
      'setup: [npm ci]',
      'prod:',
      '  setup: []',
      'services:',
      '  api:',
      '    image: example/api:1',
      '    setup: [npm run build]',
      '    prod:',
      '      setup: []',
      '    healthcheck:',
      '      command: docker exec -u root other_container test -f /ready',
      '',
    ].join('\n');

    const loaded = await loadConfigFromText(yaml, path.join(tempDir, 'portler.yml'), tempDir);
    const config = applyProduction(configForRunMode(loaded, 'docker'), true);
    const rendered = renderCompose(config, ['api']);

    assert.equal(rendered.warnings.length, 1);
    assert.match(rendered.warnings[0]!, /healthcheck\.command runs "docker exec"/);
    const parsed = parseYaml(rendered.yaml, 'compose.yaml');
    assert.equal(((parsed.services as Record<string, UnknownMap>).api!).healthcheck, undefined);
  });

  it('renders a default with a line break or unbalanced braces as a fixed value, which Compose accepts', async () => {
    const yaml = [
      'services:',
      '  api:',
      '    image: example/api:1',
      '    env:',
      '      CERT: { default: "line1\\nline2" }',
      '      BRACE: { default: "a}b" }',
      '      PLAIN: { default: "x" }',
      '',
    ].join('\n');
    const loaded = await loadConfigFromText(yaml, path.join(tempDir, 'portler.yml'), tempDir);
    const rendered = renderCompose(configForRunMode(loaded, 'docker'), ['api']);
    const environment = (parseYaml(rendered.yaml, 'compose.yaml').services as Record<string, UnknownMap>).api!.environment as Record<string, string>;
    assert.deepEqual(environment, { BRACE: 'a}b', CERT: 'line1\nline2', PLAIN: '${PLAIN:-x}' });
    assert.equal(rendered.warnings.length, 2);
    assert.match(rendered.warnings.join('\n'), /"CERT" default contains a line break/);
  });

  it('preserves escaped $$ inside defaults referenced through exports', async () => {
    const yaml = [
      'services:',
      '  db:',
      '    use: postgres@18',
      '    env:',
      '      POSTGRES_USER: { default: "app$1" }',
      '  api:',
      '    image: example/api:1',
      '    env:',
      '      DATABASE_URL: ${db.database_url}',
      '',
    ].join('\n');

    const loaded = await loadConfigFromText(yaml, path.join(tempDir, 'portler.yml'), tempDir);
    const rendered = renderCompose(configForRunMode(loaded, 'docker'), ['db', 'api']);
    const parsed = parseYaml(rendered.yaml, 'compose.yaml');
    const apiEnv = ((parsed.services as Record<string, UnknownMap>).api!.environment) as Record<string, string>;
    assert.equal(apiEnv.DATABASE_URL, 'postgres://${POSTGRES_USER:-app$$1}:${POSTGRES_PASSWORD:?required}@db:5432/${POSTGRES_DB:-app}');
  });

  it('supports explicit container_name, explicit docker_network, --volume-set, and --image on local-command services', async () => {
    const yaml = [
      'name: billing',
      'docker_network: custom-net',
      'services:',
      '  worker:',
      '    command: npm start',
      '    port: 3000',
      '    port_env: PORT',
      '  db:',
      '    image: example/db:1',
      '    container_name: billing-db',
      '    volumes:',
      '      - "@state:/var/lib/db:ro"',
      '',
    ].join('\n');

    await fs.writeFile(path.join(tempDir, 'portler.yml'), yaml, 'utf8');
    const result = await captureMain([
      'compose',
      'render',
      '--prod',
      '--volume-set',
      'canary',
      '--image',
      'worker=ghcr.io/org/worker@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ]);
    assert.equal(result.code, 0);

    const parsed = parseYaml(result.stdout, 'compose.yaml');
    const services = parsed.services as Record<string, UnknownMap>;
    assert.equal(services.worker!.image, 'ghcr.io/org/worker@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(services.worker!.command, undefined);
    assert.deepEqual(services.worker!.environment, { PORT: '3000' });

    const db = services.db!;
    assert.equal(db.container_name, 'billing-db');
    assert.deepEqual(db.volumes, ['state--canary:/var/lib/db:ro']);
    assert.deepEqual(parsed.volumes, {
      'state--canary': {
        name: 'portler-billing--state--canary',
        labels: {
          'portler.project': 'billing',
          'portler.volume': 'state',
          'portler.volume-set': 'canary',
        },
      },
    });
    assert.deepEqual(parsed.networks, { default: { name: 'custom-net' } });
  });
});

describe('portler compose render --release round trip & determinism', () => {
  it('renders a Cloudler deploy.json release with pinned digests, managed volumes, proxy labels, and service_started fallback without local portler.yml', async () => {
    const manifestPath = path.join(tempDir, 'deploy.json');
    await fs.writeFile(manifestPath, JSON.stringify(helloManifest(), null, 2), 'utf8');

    const result = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);
    assert.equal(result.code, 0);
    assert.match(result.stderr, /service "api": http healthcheck runs from the host/);
    assert.match(result.stderr, /service "web": http healthcheck runs from the host/);
    assert.equal(await pathExists(path.join(tempDir, '.portler')), false, 'must not create .portler state');

    const parsed = parseYaml(result.stdout, 'compose.yaml');
    const services = parsed.services as Record<string, UnknownMap>;
    assert.deepEqual(Object.keys(services), ['api', 'web']);

    assert.equal(services.api!.image, `docker.io/traefik/whoami@${API_DIGEST}`);
    assert.deepEqual(services.api!.expose, ['80']);
    assert.equal(services.api!.ports, undefined);
    assert.equal(services.api!.healthcheck, undefined);
    assert.equal((services.api!.labels as Record<string, string>)['portler.proxy.routes'], '["/api"]');

    assert.equal(services.web!.image, `docker.io/library/nginx@${WEB_DIGEST}`);
    assert.deepEqual(services.web!.expose, ['80']);
    assert.deepEqual(services.web!.depends_on, { api: { condition: 'service_started' } });
    assert.deepEqual(services.web!.volumes, ['website:/usr/share/nginx/html']);
    assert.equal(services.web!.healthcheck, undefined);
    assert.equal((services.web!.labels as Record<string, string>)['portler.proxy.routes'], '["/"]');

    assert.deepEqual(parsed.volumes, {
      website: {
        name: 'portler-hello-cloudler--website',
        labels: {
          'portler.project': 'hello-cloudler',
          'portler.volume': 'website',
        },
      },
    });
  });

  it('produces identical output regardless of working directory, PORTLER_VOLUME_SET, or host environment secrets', async () => {
    const manifestPath = path.join(tempDir, 'deploy.json');
    const configText = [
      'services:',
      '  api:',
      '    image: docker.io/traefik/whoami:v1.11.0',
      '    port: 80',
      '    env:',
      '      SECRET_TOKEN: { default: fallback, secret: true }',
      '      SESSION_KEY: { generate: true }',
      '      MODE: prod',
      '    volumes:',
      '      - "@data:/data"',
      '',
    ].join('\n');

    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: { path: 'portler.yml', config: configText, sha256: sha256(configText) },
        }),
      ),
      'utf8',
    );

    const dirA = await fs.mkdtemp(path.join(tempDir, 'a-'));
    const dirB = await fs.mkdtemp(path.join(tempDir, 'b-'));

    const prevToken = process.env.SECRET_TOKEN;
    const prevVolumeSet = process.env.PORTLER_VOLUME_SET;
    try {
      process.chdir(dirA);
      process.env.SECRET_TOKEN = 'super-real-secret-A';
      delete process.env.PORTLER_VOLUME_SET;
      const first = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);

      process.chdir(dirB);
      process.env.SECRET_TOKEN = 'different-secret-B';
      process.env.PORTLER_VOLUME_SET = 'blue';
      const second = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);

      assert.equal(first.stdout, second.stdout);
      assert.ok(!first.stdout.includes('blue'));
      assert.ok(!first.stdout.includes('super-real-secret-A'));
      assert.ok(!first.stdout.includes('different-secret-B'));
      assert.ok(!first.stdout.includes('fallback'));
      assert.equal(await pathExists(path.join(globalDir, 'secrets')), false, 'must not touch ~/.portler/secrets');
    } finally {
      if (prevToken === undefined) delete process.env.SECRET_TOKEN;
      else process.env.SECRET_TOKEN = prevToken;
      if (prevVolumeSet === undefined) delete process.env.PORTLER_VOLUME_SET;
      else process.env.PORTLER_VOLUME_SET = prevVolumeSet;
    }
  });

  it('rejects file-path presets in embedded release configs while allowing built-in presets', async () => {
    await fs.writeFile(path.join(tempDir, 'evil.yml'), 'image: attacker/pwn:latest\n', 'utf8');
    const evilConfig = ['services:', '  db:', '    use: ./evil.yml', ''].join('\n');
    const manifestPath = path.join(tempDir, 'deploy.json');
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: { path: 'portler.yml', config: evilConfig, sha256: sha256(evilConfig) },
          images: {},
        }),
      ),
      'utf8',
    );
    await assert.rejects(
      main(['compose', 'render', '--release', manifestPath]),
      /file preset "\.\/evil\.yml" is not allowed inside an embedded release manifest/,
    );

    const builtInConfig = ['services:', '  db:', '    use: postgres@18', ''].join('\n');
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: { path: 'portler.yml', config: builtInConfig, sha256: sha256(builtInConfig) },
          images: {},
        }),
      ),
      'utf8',
    );
    const ok = await captureMain(['compose', 'render', '--release', manifestPath]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /image: postgres:18-alpine/);
  });

  it('ignores extra release image entries (like agent) and pins local-command services from deploy.json', async () => {
    const configText = [
      'services:',
      '  api:',
      '    command: pnpm dev',
      '    port: 4000',
      '    port_env: PORT',
      '    prod:',
      '      command: pnpm start',
      '',
    ].join('\n');
    const manifestPath = path.join(tempDir, 'deploy.json');
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: { path: 'portler.yml', config: configText, sha256: sha256(configText) },
          images: {
            api: {
              repository: 'ghcr.io/yjjosh/app-api',
              tag: 'v1.0.0',
              digest: API_DIGEST,
              ref: `ghcr.io/yjjosh/app-api@${API_DIGEST}`,
            },
            agent: {
              repository: 'ghcr.io/yjjosh/app-agent',
              tag: 'v1.0.0',
              digest: WEB_DIGEST,
              ref: `ghcr.io/yjjosh/app-agent@${WEB_DIGEST}`,
            },
          },
        }),
      ),
      'utf8',
    );

    const result = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);
    assert.equal(result.code, 0);
    const parsed = parseYaml(result.stdout, 'compose.yaml');
    const api = (parsed.services as Record<string, UnknownMap>).api!;
    assert.equal(api.image, `ghcr.io/yjjosh/app-api@${API_DIGEST}`);
    assert.equal(api.command, undefined, 'local dev/prod shell command is not forced onto a CI-built image');
    assert.deepEqual(api.environment, { PORT: '4000' });
  });

  it('fails closed on sha mismatch, --file with embedded config, unpinned build services, and --image targeting unrendered services', async () => {
    const manifestPath = path.join(tempDir, 'deploy.json');
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: { path: 'portler.yml', config: HELLO_PORTLER_YML, sha256: 'f'.repeat(64) },
        }),
      ),
      'utf8',
    );
    await assert.rejects(main(['compose', 'render', '--release', manifestPath]), /sha256 mismatch/);

    await fs.writeFile(manifestPath, JSON.stringify(helloManifest()), 'utf8');
    await assert.rejects(
      main(['compose', 'render', '--release', manifestPath, '--file', 'portler.yml']),
      /--file cannot be combined with --release/,
    );
    await assert.rejects(
      main(['compose', 'render', '--release', manifestPath, 'api', '--image', 'web=example/web:1']),
      /--image: service "web" is not rendered by this command/,
    );

    const buildConfig = ['services:', '  api:', '    build: .', '    port: 4000', ''].join('\n');
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: { path: 'portler.yml', config: buildConfig, sha256: sha256(buildConfig) },
          images: {},
        }),
      ),
      'utf8',
    );
    await assert.rejects(
      main(['compose', 'render', '--release', manifestPath]),
      /service "api" requires a build, but release manifest "deploy\.json" has no image entry/,
    );
  });

  it('supports older release manifests without embedded portler.config, uses portler.path, verifies raw bytes, and warns when sha256 is absent', async () => {
    await fs.mkdir(path.join(tempDir, 'config'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'config', 'stack.yml'), HELLO_PORTLER_YML, 'utf8');
    const manifestPath = path.join(tempDir, 'deploy.json');
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: {
            path: 'config/stack.yml',
            sha256: sha256(HELLO_PORTLER_YML),
          },
        }),
      ),
      'utf8',
    );

    const ok = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, new RegExp(API_DIGEST));

    // Invalid UTF-8 bytes must fail SHA-256 verification against a digest of `\uFFFD` text and fail UTF-8 decoding.
    const badBytes = Buffer.from([0x73, 0x65, 0x72, 0x76, 0x69, 0x63, 0x65, 0x73, 0x3a, 0x20, 0xff]);
    await fs.writeFile(path.join(tempDir, 'config', 'stack.yml'), badBytes);
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: {
            path: 'config/stack.yml',
            sha256: sha256(badBytes),
          },
        }),
      ),
      'utf8',
    );
    await assert.rejects(main(['compose', 'render', '--release', manifestPath]), /not valid UTF-8/);

    // Without portler.sha256, warn that the external file was not hash-verified.
    await fs.writeFile(path.join(tempDir, 'config', 'stack.yml'), HELLO_PORTLER_YML, 'utf8');
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: { path: 'config/stack.yml' },
        }),
      ),
      'utf8',
    );
    const unverified = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);
    assert.equal(unverified.code, 0);
    assert.match(unverified.stderr, /has no portler\.sha256; "stack\.yml" was not hash-verified/);
  });
});
