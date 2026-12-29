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
import { fnv1aBase36 } from '../src/util/hash.ts';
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

const HELLO_PORTLER_YML = `# A tiny two-service app embedded in deploy.json.
proxy:
  routes:
    /api: api
    /: web

prod:
  services: [api, web]

services:
  api:
    image: docker.io/traefik/whoami:v1.11.0
    port: 80
    env:
      SECRET_TOKEN: { default: fallback, secret: true }
      SESSION_KEY: { generate: true }
    healthcheck:
      type: http

  web:
    image: docker.io/library/nginx:1.29-alpine
    port: 80
    depends_on: api
    volumes:
      - '@website:/usr/share/nginx/html'
    healthcheck:
      type: http
`;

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

// `config` replaces the embedded portler.yml and gets its correct sha256.
async function writeManifest(overrides: Record<string, unknown> = {}, config?: string): Promise<string> {
  const manifestPath = path.join(tempDir, 'deploy.json');
  const portler = config === undefined ? {} : { portler: { path: 'portler.yml', config, sha256: sha256(config) } };
  await fs.writeFile(manifestPath, JSON.stringify(helloManifest({ ...portler, ...overrides })), 'utf8');
  return manifestPath;
}

function composeServices(yaml: string): Record<string, UnknownMap> {
  return parseYaml(yaml, 'compose.yaml').services as Record<string, UnknownMap>;
}

describe('release manifest verification', () => {
  it('accepts the valid manifest and fails closed on each config hash, schema, image ref and minVersion problem derived from it', () => {
    assert.doesNotThrow(() => assertReleaseMinVersion(parseReleaseManifest(helloManifest()), '0.5.1'));
    const image = (fields: Record<string, string>) => ({ images: { api: { digest: API_DIGEST, ...fields } } });
    for (const [label, overrides, error] of [
      ['tampered config', { portler: { path: 'portler.yml', config: `${HELLO_PORTLER_YML}\n# tampered`, sha256: sha256(HELLO_PORTLER_YML) } }, /sha256 mismatch/],
      ['missing sha256', { portler: { path: 'portler.yml', config: HELLO_PORTLER_YML } }, /portler\.sha256 is required/],
      ['schemaVersion 2', { schemaVersion: 2 }, /unsupported schemaVersion 2/],
      ['tag ref', image({ repository: 'docker.io/traefik/whoami', ref: 'docker.io/traefik/whoami:v1.11.0' }), /must end with "@sha256:/],
      ['bare digest ref', image({ ref: `@${API_DIGEST}` }), /must include an image repository/],
      ['$ in ref', image({ ref: `\${EVIL}/whoami@${API_DIGEST}` }), /without whitespace or "\$"/],
      ['repository mismatch', image({ repository: 'docker.io/other/repo', ref: `docker.io/traefik/whoami@${API_DIGEST}` }), /must equal/],
    ] as const) {
      assert.throws(() => parseReleaseManifest(helloManifest(overrides)), error, label);
    }
    assert.throws(() => verifyPortlerConfigSha256('abc', 'not-hex'), /64-character lowercase hex/);

    const futureMin = parseReleaseManifest(
      helloManifest({ portler: { path: 'portler.yml', minVersion: '99.0.0', config: HELLO_PORTLER_YML, sha256: sha256(HELLO_PORTLER_YML) } }),
    );
    assert.throws(() => assertReleaseMinVersion(futureMin, '0.5.1'), /requires Portler >= 99\.0\.0/);
    assert.equal(compareSemver('0.5.1', '0.3.0'), 1);
    assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0'), -1);
    assert.equal(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10'), -1);
  });
});

describe('compose mapping and secrets', () => {
  it('maps ports, port_env, env, secrets, exports, defaults, depends_on, volumes, healthchecks and proxy labels', async () => {
    const loaded = await loadConfigFromText(
      `name: shop
proxy:
  port: 8080
  allowed_hosts: [shop.example]
  trusted_proxies: [10.0.0.10]
  routes:
    /api/$tenant: api
    /api: api
    /: web
env:
  SHARED_LITERAL: "cost=$10"
  SESSION_SECRET: { generate: true }
  API_KEY: { value: dev-only-secret, secret: true }
  OPTIONAL_SECRET: { secret: true }
  PUBLIC_KEY: { value: visible-key, secret: false }
  REQUIRED_MISSING: { required: true }
  REQUIRED_WITH_VALUE: { value: active, required: true }
  REQUIRED_WITH_DEFAULT: { default: fallback, required: true }
services:
  db:
    use: postgres@18
    env:
      POSTGRES_USER: { default: "app$1" }
  dns:
    image: coredns/coredns:1.11
    port: 53
    transport: tcp+udp
    healthcheck: none
  api:
    build:
      context: ./$dir
      dockerfile: apps/api/Dockerfile
      target: prod
      args:
        APP_COST: "$5"
    port: 4000
    port_env: [PORT, APP_PORT]
    command: node server.js --port $PORT
    depends_on:
      db: ready
      dns: ready
    env:
      DATABASE_URL: \${db.database_url}
      DB_CONTAINER: \${db.container}
      OPTIONAL_FLAG: { default: on }
      JSON_DEFAULT: { default: '{"a":1}' }
      UNBALANCED_DEFAULT: { default: 'x}y' }
      CERT: { default: "line1\\nline2" }
    volumes:
      - ./config:/etc/app:ro
      - shared-cache:/var/cache
    healthcheck:
      command: test -f /tmp/ready
      interval_ms: 10000
      timeout_ms: 30000
  web:
    image: nginx:1.29-alpine
    port: 80
    depends_on:
      api: started
    healthcheck:
      type: tcp
`,
      path.join(tempDir, 'portler.yml'),
      tempDir,
    );
    const rendered = renderCompose(configForRunMode(loaded, 'docker'), ['db', 'dns', 'api', 'web']);
    const parsed = parseYaml(rendered.yaml, 'compose.yaml');
    const services = parsed.services as Record<string, UnknownMap>;

    // Secrets are never printed.
    assert.ok(!rendered.yaml.includes('dev-only-secret'), 'secret: true value must not be printed');
    assert.ok(!rendered.yaml.includes('POSTGRES_PASSWORD: postgres'), 'preset secret default must not be printed');

    // Preset postgres unwraps `docker exec ${self.container}` and requires secret password.
    const db = services.db!;
    assert.equal(db.image, 'postgres:18-alpine');
    assert.deepEqual(db.expose, ['5432']);
    assert.ok(db.restart === undefined && db.logging === undefined, 'a development render sets neither');
    assert.equal(db.ports, undefined);
    const dbEnv = db.environment as Record<string, string>;
    assert.equal(dbEnv.POSTGRES_USER, '${POSTGRES_USER:-app$$1}');
    assert.equal(dbEnv.POSTGRES_PASSWORD, '${POSTGRES_PASSWORD:?required}');
    assert.equal(dbEnv.POSTGRES_DB, '${POSTGRES_DB:-app}');
    const dbHc = db.healthcheck as UnknownMap;
    assert.deepEqual(dbHc.test, ['CMD-SHELL', `sh -c 'PGPASSWORD="$$POSTGRES_PASSWORD" psql -w -h 127.0.0.1 -p 5432 -U "$$POSTGRES_USER" -d "$$POSTGRES_DB" -qtAc "select 1" >/dev/null'`]);
    assert.equal(dbHc.interval, '5s');
    assert.equal(dbHc.retries, 24);

    assert.deepEqual(services.dns!.expose, ['53', '53/udp']);
    assert.deepEqual(services.dns!.healthcheck, { disable: true });

    const api = services.api!;
    assert.equal(api.image, undefined, 'implicit default image is omitted when build: is present');
    assert.deepEqual(api.build, { context: './$$dir', dockerfile: 'apps/api/Dockerfile', target: 'prod', args: { APP_COST: '$$5' } });
    assert.deepEqual(api.command, ['sh', '-lc', 'exec node server.js --port $$PORT']);
    assert.deepEqual(api.expose, ['4000']);
    assert.deepEqual(api.environment, {
      PORT: '4000',
      APP_PORT: '4000',
      SHARED_LITERAL: 'cost=$$10',
      API_KEY: '${API_KEY:?required}',
      OPTIONAL_SECRET: '${OPTIONAL_SECRET}',
      SESSION_SECRET: '${SESSION_SECRET:?required}',
      PUBLIC_KEY: 'visible-key',
      REQUIRED_MISSING: '${REQUIRED_MISSING:?required}',
      REQUIRED_WITH_VALUE: 'active',
      REQUIRED_WITH_DEFAULT: '${REQUIRED_WITH_DEFAULT:-fallback}',
      OPTIONAL_FLAG: '${OPTIONAL_FLAG:-on}',
      JSON_DEFAULT: '${JSON_DEFAULT:-{"a":1}}',
      // Compose cannot read a default with a line break or an unbalanced brace, so these are fixed values.
      UNBALANCED_DEFAULT: 'x}y',
      CERT: 'line1\nline2',
      DB_CONTAINER: 'db',
      // The escaped $$ in the export's default survives.
      DATABASE_URL: 'postgres://${POSTGRES_USER:-app$$1}:${POSTGRES_PASSWORD:?required}@db:5432/${POSTGRES_DB:-app}',
    });
    assert.deepEqual(api.depends_on, { db: { condition: 'service_healthy' }, dns: { condition: 'service_started' } });
    assert.deepEqual(api.volumes, ['./config:/etc/app:ro', 'shared-cache:/var/cache']);
    assert.deepEqual(api.healthcheck, { test: ['CMD-SHELL', 'test -f /tmp/ready'], interval: '10s', timeout: '5s', retries: 3 });

    const apiLabels = api.labels as Record<string, string>;
    assert.deepEqual(JSON.parse(apiLabels['portler.proxy.routes']!), ['/api/$$tenant', '/api']);
    assert.equal(apiLabels['portler.proxy.target_port'], '4000');
    assert.equal(apiLabels['portler.proxy.port'], '8080');
    assert.deepEqual(JSON.parse(apiLabels['portler.proxy.allowed_hosts']!), ['shop.example']);
    assert.deepEqual(JSON.parse(apiLabels['portler.proxy.trusted_proxies']!), ['10.0.0.10']);

    assert.deepEqual(services.web!.depends_on, { api: { condition: 'service_started' } });
    assert.equal(services.web!.healthcheck, undefined);
    for (const warning of [/tcp healthcheck runs from the host/, /healthcheck\.command runs inside the container/, /UNBALANCED_DEFAULT/, /"CERT" default contains a line break/]) {
      assert.ok(rendered.warnings.some((w) => warning.test(w)), `warning ${warning}`);
    }

    // Top-level volumes: managed db-data (project-scoped) + plain shared-cache marked external with literal engine name.
    const volumes = parsed.volumes as Record<string, UnknownMap>;
    assert.match(String(volumes['db-data']?.name), /^portler-.*-db-data$/);
    assert.deepEqual(volumes['shared-cache'], { name: 'shared-cache', external: true });
  });

  it('applies --prod overrides, withholds URL passwords and secret-looking names unless secret: false, omits setup with warnings, and uses stable named volumes', async () => {
    await fs.writeFile(
      path.join(tempDir, 'portler.yml'),
      `name: myapp
setup:
  - npm ci
env:
  NODE_ENV: development
  TOKEN_TTL: "3600"
  SESSION_TOKEN_TTL: {value: "60", secret: false}
  CONNECT_URL: postgres://app:literal-secret@db:5432/app
prod:
  services: [api]
  require: [STRIPE_SECRET]
  env:
    NODE_ENV: production
    DATABASE_URL: ""
services:
  db:
    use: postgres@18
  api:
    image: example/api:1
    port: 4000
    port_env: PORT
    command: npm run dev
    depends_on: [db]
    volumes:
      - "@uploads:/app/uploads"
    setup:
      - npm run migrate
    prod:
      command: npm start
      env:
        LOG_LEVEL: info
`,
      'utf8',
    );
    const result = await captureMain(['compose', 'render', '--prod']);
    assert.equal(result.code, 0);
    assert.match(result.stderr, /top-level setup has 1 step .*omitted/);
    assert.match(result.stderr, /service "api" has 1 setup step .*omitted/);

    const parsed = parseYaml(result.stdout, 'compose.yaml');
    const services = parsed.services as Record<string, UnknownMap>;
    assert.deepEqual(Object.keys(services), ['api']);
    const api = services.api!;
    assert.deepEqual(api.command, ['sh', '-lc', 'exec npm start']);
    assert.equal(api.depends_on, undefined, 'dependency on excluded prod service is dropped');
    assert.equal(api.restart, 'unless-stopped');
    assert.deepEqual(api.logging, { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } });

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

    assert.deepEqual((parsed.volumes as Record<string, UnknownMap>).uploads, {
      name: 'portler-myapp--uploads',
      labels: { 'portler.project': 'myapp', 'portler.volume': 'uploads' },
    });
  });

  it('warns when --prod names managed volumes after the folder because portler.yml has no name', async () => {
    const warnings = async (yaml: string, prod: boolean, releaseName?: string) => {
      const loaded = await loadConfigFromText(yaml, path.join(tempDir, 'portler.yml'), tempDir);
      return renderCompose(applyProduction(configForRunMode(loaded, 'docker'), prod), ['db'], releaseName === undefined ? {} : { releaseName }).warnings;
    };
    const withVolume = 'services:\n  db:\n    image: example/db:1\n    volumes: ["@data:/data"]\n';

    const unnamed = await warnings(withVolume, true);
    assert.equal(unnamed.length, 1);
    assert.match(unnamed[0]!, /no top-level "name" in portler\.yml; the managed volumes are named and labelled after this folder's path \("portler-[^"]+\.\.\." for /);
    assert.ok(unnamed[0]!.includes(tempDir));
    assert.match(unnamed[0]!, /Set "name:" in portler\.yml .* that renames them too, so move the data of an existing deployment first\.$/);

    assert.deepEqual(await warnings(`name: shop\n${withVolume}`, true), []);
    assert.deepEqual(await warnings(withVolume, true, 'shop-release'), [], 'a release names them');
    assert.deepEqual(await warnings(withVolume, false), [], 'a development render is for this checkout');
    assert.deepEqual(await warnings('services:\n  db:\n    image: example/db:1\n    volumes: ["plain:/data", "./local:/local"]\n', true), [], 'no managed volume, no path in the file');
  });

  it('passes ${} and an unclosed ${a.b on as written in a healthcheck command, which a shell or script may mean', async () => {
    const loaded = await loadConfigFromText(
      `services:
  api:
    image: node:24-alpine
    port: 3000
    healthcheck:
      command: "node -e 'console.log(/[.*+?^\${}()|]/)' && echo \${api.port"
`,
      path.join(tempDir, 'portler.yml'),
      tempDir,
    );
    const rendered = renderCompose(configForRunMode(loaded, 'docker'), ['api']);
    const api = (parseYaml(rendered.yaml, 'compose.yaml').services as Record<string, UnknownMap>).api!;
    // Compose reads `$$` as one `$`.
    assert.deepEqual((api.healthcheck as UnknownMap).test, ['CMD-SHELL', "node -e 'console.log(/[.*+?^$${}()|]/)' && echo $${api.port"]);
  });

  it('suppresses setup warnings when prod.setup is empty and warns on host-only docker exec healthchecks', async () => {
    const loaded = await loadConfigFromText(
      `setup: [npm ci]
prod:
  setup: []
services:
  api:
    image: example/api:1
    setup: [npm run build]
    prod:
      setup: []
    healthcheck:
      command: docker exec -u root other_container test -f /ready
`,
      path.join(tempDir, 'portler.yml'),
      tempDir,
    );
    const rendered = renderCompose(applyProduction(configForRunMode(loaded, 'docker'), true), ['api']);

    assert.equal(rendered.warnings.length, 1);
    assert.match(rendered.warnings[0]!, /healthcheck\.command runs "docker exec"/);
    assert.equal(composeServices(rendered.yaml).api!.healthcheck, undefined);
  });

  it('supports explicit container_name, explicit docker_network, --volume-set, and --image on local-command services', async () => {
    await fs.writeFile(
      path.join(tempDir, 'portler.yml'),
      `name: billing
docker_network: custom-net
services:
  worker:
    command: npm start
    port: 3000
    port_env: PORT
  db:
    image: example/db:1
    container_name: billing-db
    volumes:
      - "@state:/var/lib/db:ro"
`,
      'utf8',
    );
    const pinned = `ghcr.io/org/worker@sha256:${'a'.repeat(64)}`;
    const result = await captureMain(['compose', 'render', '--prod', '--volume-set', 'canary', '--image', `worker=${pinned}`]);
    assert.equal(result.code, 0);

    const parsed = parseYaml(result.stdout, 'compose.yaml');
    const services = parsed.services as Record<string, UnknownMap>;
    assert.equal(services.worker!.image, pinned);
    assert.equal(services.worker!.command, undefined);
    assert.deepEqual(services.worker!.environment, { PORT: '3000' });
    assert.equal(services.db!.container_name, 'billing-db');
    assert.deepEqual(services.db!.volumes, ['state--canary:/var/lib/db:ro']);
    assert.deepEqual(parsed.volumes, {
      'state--canary': {
        name: 'portler-billing--state--canary',
        labels: { 'portler.project': 'billing', 'portler.volume': 'state', 'portler.volume-set': 'canary' },
      },
    });
    assert.deepEqual(parsed.networks, { default: { name: 'custom-net' } });
  });
});

describe('portler compose render --release round trip & determinism', () => {
  it('renders a Cloudler deploy.json release with pinned digests, managed volumes and proxy labels, identically across directories, PORTLER_VOLUME_SET and host secrets, without touching state', async () => {
    const manifestPath = await writeManifest();
    const dirA = await fs.mkdtemp(path.join(tempDir, 'a-'));
    const dirB = await fs.mkdtemp(path.join(tempDir, 'b-'));
    const prevToken = process.env.SECRET_TOKEN;
    const prevVolumeSet = process.env.PORTLER_VOLUME_SET;
    let first: Awaited<ReturnType<typeof captureMain>>;
    let second: Awaited<ReturnType<typeof captureMain>>;
    try {
      process.chdir(dirA);
      process.env.SECRET_TOKEN = 'super-real-secret-A';
      delete process.env.PORTLER_VOLUME_SET;
      first = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);
      process.chdir(dirB);
      process.env.SECRET_TOKEN = 'different-secret-B';
      process.env.PORTLER_VOLUME_SET = 'blue';
      second = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);
    } finally {
      if (prevToken === undefined) delete process.env.SECRET_TOKEN;
      else process.env.SECRET_TOKEN = prevToken;
      if (prevVolumeSet === undefined) delete process.env.PORTLER_VOLUME_SET;
      else process.env.PORTLER_VOLUME_SET = prevVolumeSet;
    }
    assert.equal(first.code, 0, first.stderr);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(first.stdout, second.stdout);
    for (const sentinel of ['blue', 'super-real-secret-A', 'different-secret-B', 'fallback']) assert.ok(!first.stdout.includes(sentinel), sentinel);
    for (const dir of [tempDir, dirA, dirB]) assert.equal(await pathExists(path.join(dir, '.portler')), false, `no .portler state in ${dir}`);
    assert.equal(await pathExists(path.join(globalDir, 'secrets')), false, 'must not touch ~/.portler/secrets');
    assert.match(first.stderr, /service "api": http healthcheck runs from the host/);
    assert.match(first.stderr, /service "web": http healthcheck runs from the host/);

    const parsed = parseYaml(first.stdout, 'compose.yaml');
    const services = parsed.services as Record<string, UnknownMap>;
    assert.deepEqual(Object.keys(services), ['api', 'web']);
    assert.equal(services.api!.image, `docker.io/traefik/whoami@${API_DIGEST}`);
    assert.deepEqual(services.api!.expose, ['80']);
    for (const service of [services.api!, services.web!]) {
      assert.equal(service.restart, 'unless-stopped');
      assert.deepEqual(service.logging, { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } });
    }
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
      website: { name: 'portler-hello-cloudler--website', labels: { 'portler.project': 'hello-cloudler', 'portler.volume': 'website' } },
    });
  });

  it('gives a release render, with or without --prod, the checkout id of the name its volumes carry, in any folder', async () => {
    const config = HELLO_PORTLER_YML.replace('    env:\n      SECRET_TOKEN:', '    env:\n      DB_NAME: app_${portler.checkout_id}\n      SECRET_TOKEN:');
    const manifestPath = await writeManifest({}, config);
    const rendered: string[] = [];
    for (const prefix of ['a-', 'b-']) {
      process.chdir(await fs.mkdtemp(path.join(tempDir, prefix)));
      for (const args of [[], ['--prod']]) {
        const result = await captureMain(['compose', 'render', ...args, '--release', manifestPath]);
        assert.equal(result.code, 0, result.stderr);
        rendered.push((composeServices(result.stdout).api!.environment as Record<string, string>).DB_NAME!);
      }
    }
    assert.deepEqual(rendered, Array(4).fill(`app_${fnv1aBase36('hello-cloudler')}`));
  });

  it('ignores extra release image entries (like agent) and pins local-command services from deploy.json', async () => {
    const manifestPath = await writeManifest(
      {
        images: {
          api: { repository: 'ghcr.io/yjjosh/app-api', tag: 'v1.0.0', digest: API_DIGEST, ref: `ghcr.io/yjjosh/app-api@${API_DIGEST}` },
          agent: { repository: 'ghcr.io/yjjosh/app-agent', tag: 'v1.0.0', digest: WEB_DIGEST, ref: `ghcr.io/yjjosh/app-agent@${WEB_DIGEST}` },
        },
      },
      'services:\n  api:\n    command: pnpm dev\n    port: 4000\n    port_env: PORT\n    prod:\n      command: pnpm start\n',
    );
    const result = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);
    assert.equal(result.code, 0);
    const api = composeServices(result.stdout).api!;
    assert.equal(api.image, `ghcr.io/yjjosh/app-api@${API_DIGEST}`);
    assert.equal(api.command, undefined, 'local dev/prod shell command is not forced onto a CI-built image');
    assert.deepEqual(api.environment, { PORT: '4000' });
  });

  it('fails closed on sha mismatch, --file with --release, file presets, unpinned builds and --image for unrendered services, and allows built-in presets', async () => {
    let manifestPath = await writeManifest({ portler: { path: 'portler.yml', config: HELLO_PORTLER_YML, sha256: 'f'.repeat(64) } });
    await assert.rejects(main(['compose', 'render', '--release', manifestPath]), /sha256 mismatch/);

    manifestPath = await writeManifest();
    await assert.rejects(main(['compose', 'render', '--release', manifestPath, '--file', 'portler.yml']), /--file cannot be combined with --release/);
    await assert.rejects(
      main(['compose', 'render', '--release', manifestPath, 'api', '--image', 'web=example/web:1']),
      /--image: service "web" is not rendered by this command/,
    );

    await fs.writeFile(path.join(tempDir, 'evil.yml'), 'image: attacker/pwn:latest\n', 'utf8');
    manifestPath = await writeManifest({ images: {} }, 'services:\n  db:\n    use: ./evil.yml\n');
    await assert.rejects(main(['compose', 'render', '--release', manifestPath]), /file preset "\.\/evil\.yml" is not allowed in a hash-verified release/);

    manifestPath = await writeManifest({ images: {} }, 'services:\n  api:\n    build: .\n    port: 4000\n');
    await assert.rejects(
      main(['compose', 'render', '--release', manifestPath]),
      /service "api" requires a build, but release manifest "deploy\.json" has no image entry/,
    );

    manifestPath = await writeManifest({ images: {} }, 'services:\n  db:\n    use: postgres@18\n');
    const builtIn = await captureMain(['compose', 'render', '--release', manifestPath]);
    assert.equal(builtIn.code, 0);
    assert.match(builtIn.stdout, /image: postgres:18-alpine/);
  });

  it('refuses file presets in a hash-verified external portler.yml, and never reads portler.path from outside the folder', async () => {
    await fs.writeFile(path.join(tempDir, 'preset.yml'), 'image: alpine:3.21\n', 'utf8');
    const external = 'services:\n  api:\n    use: ./preset.yml\n';
    await fs.writeFile(path.join(tempDir, 'portler.yml'), external, 'utf8');
    let manifestPath = await writeManifest({ portler: { path: 'portler.yml', sha256: sha256(external) } });
    await assert.rejects(main(['compose', 'render', '--release', manifestPath]), /file preset "\.\/preset\.yml" is not allowed in a hash-verified release/);

    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-compose-outside-')));
    try {
      await fs.writeFile(path.join(outside, 'portler.yml'), 'services:\n  api:\n    image: example/from-outside:1\n', 'utf8');
      await fs.writeFile(path.join(tempDir, 'portler.yml'), 'services:\n  api:\n    image: example/local:1\n', 'utf8');
      await fs.symlink(path.join(outside, 'portler.yml'), path.join(tempDir, 'linked.yml'));
      await fs.mkdir(path.join(tempDir, 'adir'));
      for (const portlerPath of [path.relative(tempDir, path.join(outside, 'portler.yml')), 'linked.yml', 'adir', 'missing.yml']) {
        const result = await captureMain(['compose', 'render', '--release', await writeManifest({ images: {}, portler: { path: portlerPath } })]);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(composeServices(result.stdout).api!.image, 'example/local:1', portlerPath);
      }
      await fs.writeFile(path.join(tempDir, '..stack.yml'), 'services:\n  api:\n    image: example/dotdot:1\n', 'utf8');
      const dotted = await captureMain(['compose', 'render', '--release', await writeManifest({ images: {}, portler: { path: '..stack.yml' } })]);
      assert.equal(dotted.code, 0, dotted.stderr);
      assert.equal(composeServices(dotted.stdout).api!.image, 'example/dotdot:1', 'a name that starts with two dots is inside the folder');
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('withholds secret-looking names and URL passwords from a release render without --prod, as k8s render does', async () => {
    const config =
      'env:\n  API_KEY: dev-hardcoded-key\n  PUBLIC_DB_URL: postgres://devuser:devpass@localhost:5432/devdb\nservices:\n  api:\n    image: alpine:3.21\n    port: 3000\n';
    const result = await captureMain(['compose', 'render', '--release', await writeManifest({}, config)]);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.stdout.includes('dev-hardcoded-key'), result.stdout);
    assert.ok(!result.stdout.includes('devpass'), result.stdout);
    assert.match(result.stdout, /API_KEY: '\$\{API_KEY:\?required\}'/);

    const withHealthcheck =
      'services:\n  api:\n    image: alpine:3.21\n    port: 3000\n    env:\n      API_TOKEN: abc123secret\n    exports:\n      token: ${env.API_TOKEN}\n' +
      '    healthcheck:\n      command: "test -n ${self.token}"\n    build:\n      context: .\n      args:\n        TOKEN: ${self.token}\n';
    const rendered = await captureMain(['compose', 'render', '--release', await writeManifest({}, withHealthcheck)]);
    assert.equal(rendered.code, 0, rendered.stderr);
    assert.ok(!rendered.stdout.includes('abc123secret'), rendered.stdout);

    // An unpinned build keeps its args, which the release render withholds too.
    const unpinned = configForRunMode(await loadConfigFromText(withHealthcheck, path.join(tempDir, 'portler.yml'), tempDir), 'docker');
    const built = renderCompose(unpinned, ['api'], { releaseName: 'hello' });
    const args = ((built.document.services as Record<string, UnknownMap>).api!.build as UnknownMap).args as Record<string, string>;
    assert.equal(args.TOKEN, '${API_TOKEN:?required}');
  });

  it('does not call the setup steps of a service built from runtime: omitted, since its image build ran them', async () => {
    await fs.writeFile(
      path.join(tempDir, 'portler.yml'),
      'runtime: go@1.27\nservices:\n  api:\n    command: go run .\n    port: 8080\n    port_env: PORT\n    setup:\n      - run: go mod download\n' +
        '  worker:\n    image: example/worker:1\n    setup:\n      - ./prepare.sh\n',
      'utf8',
    );
    const image = `example/api@sha256:${'a'.repeat(64)}`;
    for (const command of ['compose', 'k8s']) {
      const result = await captureMain([command, 'render', '--prod', '--image', `api=${image}`]);
      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /service "api" has 1 setup step/, command);
      assert.match(result.stderr, /service "worker" has 1 setup step .*cannot run; omitted/, `${command}: another service's steps still are`);
    }
  });

  it('does not warn about top-level setup when every service that could run it builds from runtime:, and still does for one with its own build', async () => {
    const base =
      'runtime: go@1.27\nsetup:\n  - go mod download\nservices:\n  db:\n    use: postgres@18\n' +
      '  api:\n    command: go run .\n    port: 8080\n    port_env: PORT\n  stats:\n    command: go run ./stats\n';
    const image = `example/api@sha256:${'a'.repeat(64)}`;
    const pins = ['--image', `api=${image}`, '--image', `stats=${image}`];
    const extra = (command: string) => (command === 'k8s' ? ['--pvc-size', 'db-data=1Gi', '--secret', 'app-secrets'] : []);
    await fs.writeFile(path.join(tempDir, 'portler.yml'), base, 'utf8');
    for (const command of ['compose', 'k8s']) {
      const result = await captureMain([command, 'render', '--prod', ...pins, ...extra(command)]);
      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /top-level setup/, `${command}: the runtime: image builds ran it`);
    }
    await fs.writeFile(path.join(tempDir, 'portler.yml'), `${base}  web:\n    build: .\n    port: 80\n`, 'utf8');
    const result = await captureMain(['compose', 'render', '--prod', ...pins]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /top-level setup has 1 step .*cannot run; omitted/, 'a service with its own Dockerfile does not run it');
    for (const command of ['compose', 'k8s']) {
      const pinned = await captureMain([command, 'render', '--prod', ...pins, ...extra(command), '--image', `web=${image}`]);
      assert.equal(pinned.code, 0, pinned.stderr);
      assert.match(pinned.stderr, /top-level setup has 1 step .*cannot run; omitted/, `${command}: nor does a pinned image of it`);
    }
    await fs.writeFile(path.join(tempDir, 'portler.yml'), `${base}  web:\n    image: nginx:1.29\n    volumes: [./dist:/usr/share/nginx/html]\n`, 'utf8');
    const mounted = await captureMain(['compose', 'render', '--prod', ...pins]);
    assert.equal(mounted.code, 0, mounted.stderr);
    assert.match(mounted.stderr, /top-level setup has 1 step .*cannot run; omitted/, 'a plain image that mounts a project folder may need what the steps make');
  });

  it('labels only the services that run the release image with its name, version and commit, and leaves volumes and other services as they were', async () => {
    const config =
      'name: shop\nproxy:\n  routes:\n    /: web\nservices:\n  api:\n    build: .\n    port: 80\n  web:\n    image: docker.io/library/nginx:1.29-alpine\n    port: 80\n    depends_on: [api, db]\n' +
      '  db:\n    image: docker.io/library/postgres:17\n    volumes:\n      - "@data:/var/lib/postgresql/data"\n';
    const render = async (overrides: Record<string, unknown>, extra: string[] = []) => {
      const result = await captureMain(['compose', 'render', '--release', await writeManifest(overrides, config), ...extra]);
      assert.equal(result.code, 0, result.stderr);
      return { ...result, parsed: parseYaml(result.stdout, 'compose.yaml') };
    };

    const v1 = await render({});
    const services = v1.parsed.services as Record<string, UnknownMap>;
    const release = {
      'portler.release.name': 'hello-cloudler',
      'portler.release.version': 'v1.0.0',
      'portler.release.commit': '20e601b04285b18dcf2de73a3f3816d4cc1effb3',
    };
    assert.deepEqual(services.api!.labels, release);
    assert.deepEqual(services.web!.labels, { 'portler.proxy.routes': '["/"]', 'portler.proxy.target_port': '80', ...release });
    assert.equal(services.db!.labels, undefined, 'a service the release does not pin gets no labels');
    for (const service of Object.values(services)) {
      assert.ok(service.restart === 'unless-stopped' && service.logging, 'a release render restarts and limits logs without --prod');
    }
    assert.deepEqual(v1.parsed.volumes, { data: { name: 'portler-shop--data', labels: { 'portler.project': 'shop', 'portler.volume': 'data' } } });
    assert.equal(v1.parsed.networks, undefined);
    assert.equal(v1.stderr.includes('portler.release'), false, v1.stderr);

    const v2 = await render({ name: '@acme/shop 2', version: '1.10', source: { commit: '1234E56' } });
    const next = v2.parsed.services as Record<string, UnknownMap>;
    assert.deepEqual(next.api!.labels, { 'portler.release.name': '@acme/shop 2', 'portler.release.version': '1.10', 'portler.release.commit': '1234e56' });
    assert.match(v2.stdout, /portler\.release\.version: '1\.10'/, 'a version that looks like a number stays a string');
    assert.deepEqual(next.db, services.db, 'a new release leaves an unpinned service as it was');
    assert.deepEqual(v2.parsed.volumes, v1.parsed.volumes);

    const longest = await render({ name: 'n'.repeat(128), version: 'v'.repeat(128) });
    assert.equal(Object.keys((longest.parsed.services as Record<string, UnknownMap>).api!.labels as object).length, 3, '128 characters still fit');

    const bare = await render({ version: undefined, source: undefined });
    assert.deepEqual((bare.parsed.services as Record<string, UnknownMap>).api!.labels, { 'portler.release.name': 'hello-cloudler' });
    assert.equal(bare.stderr.includes('portler.release'), false, 'a missing field is no warning');

    const overridden = await render({}, ['--image', 'api=example/api:dev']);
    assert.equal((overridden.parsed.services as Record<string, UnknownMap>).api!.labels, undefined, '--image replaces the release image, so the labels would be wrong');

    const nothingPinned = await render({ images: {}, version: 'bad ${X}' }, ['--image', 'api=example/api:dev']);
    assert.equal(nothingPinned.stdout.includes('portler.release'), false);
    assert.equal(nothingPinned.stderr.includes('release manifest version'), false, 'no warning for a label no service would get');
  });

  it('treats a renderCompose call with only release as a release render, and gives a service that still builds no release labels', async () => {
    const config =
      'services:\n  api:\n    image: docker.io/traefik/whoami:v1.11.0\n    env:\n      DB_PASSWORD: demo123\n    volumes:\n      - "@data:/data"\n' +
      '  web:\n    image: docker.io/library/nginx:1.29-alpine\n    build: .\n';
    const loaded = configForRunMode(await loadConfigFromText(config, path.join(tempDir, 'portler.yml'), tempDir), 'docker');
    const manifest = helloManifest();
    const images = manifest.images as Record<string, { ref: string }>;
    const pinned = {
      ...loaded,
      services: {
        ...loaded.services,
        api: { ...loaded.services.api!, docker: { ...loaded.services.api!.docker!, image: images.api!.ref } },
        web: { ...loaded.services.web!, docker: { ...loaded.services.web!.docker!, image: images.web!.ref } },
      },
    };
    const release = parseReleaseManifest(manifest);
    const rendered = renderCompose(pinned, ['api', 'web'], { release });
    const services = rendered.document.services as Record<string, UnknownMap>;
    assert.equal((services.api!.environment as Record<string, string>).DB_PASSWORD, '${DB_PASSWORD:?required}');
    assert.deepEqual(rendered.document.volumes, {
      data: { name: 'portler-hello-cloudler--data', labels: { 'portler.project': 'hello-cloudler', 'portler.volume': 'data' } },
    });
    assert.equal((services.api!.labels as Record<string, string>)['portler.release.name'], 'hello-cloudler');
    assert.equal(services.web!.labels, undefined, 'Compose builds web, so it does not run the release image');
  });

  it('omits a release label whose value is not a plain identifier, with a warning that never prints the value', async () => {
    const config = 'services:\n  api:\n    image: docker.io/traefik/whoami:v1.11.0\n';
    const images = { api: (helloManifest().images as Record<string, unknown>).api };
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ name: 'shop\nportler.project: other' }, 'name', 'portler.project: other'],
      [{ name: 'https://deploy:hunter2@example.com/shop' }, 'name', 'hunter2'],
      [{ version: '1.0.0-${HOME}' }, 'version', '${HOME}'],
      [{ version: '1.0.0\u001b]8;;evil\u0007' }, 'version', 'evil'],
      [{ version: `1.${'0'.repeat(200)}` }, 'version', '0'.repeat(200)],
      [{ version: 'ghp_token with space' }, 'version', 'ghp_token'],
      [{ source: { commit: 'main; rm -rf /' } }, 'source.commit', 'rm -rf'],
      [{ source: { commit: 'f00d' } }, 'source.commit', 'f00d'],
      [{ name: 'shop ' }, 'name', 'shop '],
      [{ name: '@/x' }, 'name', '@/x'],
      [{ name: `s${'h'.repeat(128)}` }, 'name', 'h'.repeat(128)],
    ];
    for (const [overrides, field, sentinel] of cases) {
      const result = await captureMain(['compose', 'render', '--release', await writeManifest({ images, ...overrides }, config)]);
      assert.equal(result.code, 0, result.stderr);
      const labels = composeServices(result.stdout).api!.labels as Record<string, string>;
      const label = field === 'source.commit' ? 'portler.release.commit' : `portler.release.${field}`;
      assert.equal(Object.hasOwn(labels, label), false, `${field}: ${JSON.stringify(overrides)}`);
      assert.equal(Object.keys(labels).length, 2, 'the other two labels stay');
      assert.ok(result.stderr.includes(`release manifest ${field} is not`), result.stderr);
      assert.equal(result.stdout.includes(sentinel), false, result.stdout);
      assert.equal(result.stderr.includes(sentinel), false, result.stderr);
    }
  });

  it('supports older release manifests without embedded portler.config, uses portler.path, verifies raw bytes, and warns when sha256 is absent', async () => {
    const stack = path.join(tempDir, 'config', 'stack.yml');
    await fs.mkdir(path.dirname(stack), { recursive: true });
    await fs.writeFile(stack, HELLO_PORTLER_YML, 'utf8');
    let manifestPath = await writeManifest({ portler: { path: 'config/stack.yml', sha256: sha256(HELLO_PORTLER_YML) } });
    const ok = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, new RegExp(API_DIGEST));

    // Invalid UTF-8 bytes must fail SHA-256 verification against a digest of `\uFFFD` text and fail UTF-8 decoding.
    const badBytes = Buffer.from([0x73, 0x65, 0x72, 0x76, 0x69, 0x63, 0x65, 0x73, 0x3a, 0x20, 0xff]);
    await fs.writeFile(stack, badBytes);
    manifestPath = await writeManifest({ portler: { path: 'config/stack.yml', sha256: sha256(badBytes) } });
    await assert.rejects(main(['compose', 'render', '--release', manifestPath]), /not valid UTF-8/);

    await fs.writeFile(stack, HELLO_PORTLER_YML, 'utf8');
    manifestPath = await writeManifest({ portler: { path: 'config/stack.yml' } });
    const unverified = await captureMain(['compose', 'render', '--prod', '--release', manifestPath]);
    assert.equal(unverified.code, 0);
    assert.match(unverified.stderr, /has no portler\.sha256; "stack\.yml" was not hash-verified/);
  });
});
