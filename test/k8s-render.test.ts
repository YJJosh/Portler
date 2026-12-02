import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli/index.ts';
import { escapeK8sExpansion } from '../src/k8s/index.ts';
import { parseYaml } from '../src/parse/yaml.ts';
import { pathExists } from '../src/util/fs.ts';
import type { UnknownMap } from '../src/types/index.ts';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseDocuments(multiDocYaml: string): UnknownMap[] {
  return multiDocYaml
    .split(/^---\n/m)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0)
    .map((chunk, index) => parseYaml(chunk, `doc-${index}.yml`));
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
  tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-k8s-render-')));
  globalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-k8s-global-'));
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

describe('escapeK8sExpansion', () => {
  it('escapes $$ and $( for kubelet expansion while keeping single $ literals intact', () => {
    assert.equal(escapeK8sExpansion('cost=$10'), 'cost=$10');
    assert.equal(escapeK8sExpansion('echo $$'), 'echo $$$$');
    assert.equal(escapeK8sExpansion('$(FOO)'), '$$(FOO)');
    assert.equal(escapeK8sExpansion('$$(FOO)'), '$$$$(FOO)');
    assert.equal(escapeK8sExpansion('$$$'), '$$$$$$');
  });
});

describe('portler k8s render --prod / --release', () => {
  it('renders a Cloudler deploy.json release with digest pins, PVCs, readinessProbes, and Ingress without touching .portler/', async () => {
    const manifestPath = path.join(tempDir, 'deploy.json');
    await fs.writeFile(manifestPath, JSON.stringify(helloManifest(), null, 2), 'utf8');

    // Fails closed without --pvc-size for @website.
    await assert.rejects(
      main(['k8s', 'render', '--prod', '--release', manifestPath]),
      /managed volume "@website" on service "web" needs a PVC size; pass --pvc-size website=<size>/,
    );

    const result = await captureMain([
      'k8s',
      'render',
      '--prod',
      '--release',
      manifestPath,
      '--namespace',
      'apps',
      '--pvc-size',
      'website=1Gi',
      '--ingress-host',
      'hello.example.com',
      '--ingress-class',
      'traefik',
      '--tls-secret',
      'hello-tls',
      '--image-pull-secret',
      'ghcr-auth',
    ]);

    assert.equal(result.code, 0);
    assert.equal(await pathExists(path.join(tempDir, '.portler')), false, 'must not write .portler state');
    assert.match(result.stderr, /mounts an empty PVC in Kubernetes/);
    assert.match(result.stderr, /depends_on has no Kubernetes equivalent/);

    const docs = parseDocuments(result.stdout);
    assert.deepEqual(
      docs.map((doc) => `${doc.kind}/${(doc.metadata as UnknownMap).name}`),
      [
        'Deployment/api',
        'Service/api',
        'PersistentVolumeClaim/website',
        'Deployment/web',
        'Service/web',
        'Ingress/hello-cloudler',
      ],
    );

    for (const doc of docs) {
      const meta = doc.metadata as UnknownMap;
      assert.equal(meta.namespace, 'apps');
      const labels = meta.labels as Record<string, string>;
      assert.equal(labels['app.kubernetes.io/managed-by'], undefined);
      assert.equal(labels['portler.dev/project'], undefined);
      assert.equal(labels['app.kubernetes.io/instance'], 'hello-cloudler');
    }

    const apiDeploy = docs[0]!;
    const apiSpec = apiDeploy.spec as UnknownMap;
    assert.deepEqual((apiSpec.selector as UnknownMap).matchLabels, {
      app: 'api',
      'app.kubernetes.io/instance': 'hello-cloudler',
    });
    const apiPod = ((apiSpec.template as UnknownMap).spec) as UnknownMap;
    assert.equal(apiPod.enableServiceLinks, false);
    assert.equal(apiPod.automountServiceAccountToken, false);
    assert.deepEqual(apiPod.imagePullSecrets, [{ name: 'ghcr-auth' }]);
    const apiContainer = (apiPod.containers as UnknownMap[])[0]!;
    assert.equal(apiContainer.image, `docker.io/traefik/whoami@${API_DIGEST}`);
    assert.equal(apiContainer.imagePullPolicy, undefined);
    assert.equal(apiContainer.livenessProbe, undefined);
    assert.deepEqual(apiContainer.readinessProbe, {
      httpGet: { path: '/', port: 80 },
      periodSeconds: 5,
      timeoutSeconds: 5,
      failureThreshold: 12,
    });

    const pvc = docs[2]!;
    assert.deepEqual(pvc.spec, {
      accessModes: ['ReadWriteOnce'],
      resources: { requests: { storage: '1Gi' } },
    });

    const webDeploy = docs[3]!;
    assert.deepEqual((webDeploy.spec as UnknownMap).strategy, { type: 'Recreate' });
    const webPod = (((webDeploy.spec as UnknownMap).template as UnknownMap).spec) as UnknownMap;
    const webContainer = (webPod.containers as UnknownMap[])[0]!;
    assert.equal(webContainer.image, `docker.io/library/nginx@${WEB_DIGEST}`);
    assert.deepEqual(webContainer.volumeMounts, [
      { name: 'website', mountPath: '/usr/share/nginx/html', subPath: 'website' },
    ]);

    const ingress = docs[5]!;
    assert.equal(ingress.apiVersion, 'networking.k8s.io/v1');
    assert.deepEqual(ingress.spec, {
      ingressClassName: 'traefik',
      tls: [{ hosts: ['hello.example.com'], secretName: 'hello-tls' }],
      rules: [
        {
          host: 'hello.example.com',
          http: {
            paths: [
              { path: '/api', pathType: 'Prefix', backend: { service: { name: 'api', port: { number: 80 } } } },
              { path: '/', pathType: 'Prefix', backend: { service: { name: 'web', port: { number: 80 } } } },
            ],
          },
        },
      ],
    });
  });

  it('references secrets and secret-tainted exports via secretKeyRef and fails closed when --secret is omitted', async () => {
    const yaml = [
      'name: shop',
      'setup: [npm ci]',
      'env:',
      '  SESSION_SECRET: { generate: true }',
      '  OPTIONAL_SECRET: { secret: true }',
      '  LITERAL_DOLLAR: "price=$10 $(KEEP) $$"',
      '  REQUIRED_WITH_VALUE: { value: active, required: true }',
      '  CONNECT_URL: postgres://user:hardcoded@db:5432/app',
      'prod:',
      '  require: [STRIPE_KEY]',
      'services:',
      '  db:',
      '    use: postgres@18',
      '    k8s:',
      '      volume: 10Gi',
      '  api:',
      '    image: example/api:1',
      '    port: 4000',
      '    port_env: PORT',
      '    command: node server.js $(ARG)',
      '    depends_on: [db]',
      '    env:',
      '      DATABASE_URL: ${db.database_url}',
      '      DB_HOST: ${db.address_host}',
      '    k8s:',
      '      env:',
      '        K8S_ONLY: enabled',
      '    prod:',
      '      env:',
      '        NODE_ENV: production',
      '    volumes:',
      '      - shared-cache:/var/cache:ro',
      '    healthcheck:',
      '      type: http',
      '      url: ${self.url}/healthz',
      '',
    ].join('\n');

    await fs.writeFile(path.join(tempDir, 'portler.yml'), yaml, 'utf8');

    await assert.rejects(
      main(['k8s', 'render', '--prod']),
      /CONNECT_URL, DATABASE_URL, OPTIONAL_SECRET, POSTGRES_PASSWORD, SESSION_SECRET, STRIPE_KEY.*pass --secret <name>/,
    );

    const result = await captureMain(['k8s', 'render', '--prod', '--secret', 'shop-secrets']);
    assert.equal(result.code, 0);
    assert.ok(!result.stdout.includes('hardcoded'));
    assert.ok(!result.stdout.includes('POSTGRES_PASSWORD:\n'));
    assert.match(result.stderr, /top-level setup has 1 step/);

    const docs = parseDocuments(result.stdout);
    // No metadata.namespace when --namespace is omitted.
    for (const doc of docs) assert.equal((doc.metadata as UnknownMap).namespace, undefined);

    const dbPvc = docs.find((doc) => doc.kind === 'PersistentVolumeClaim')!;
    assert.equal((dbPvc.metadata as UnknownMap).name, 'db-data');
    assert.deepEqual(dbPvc.spec, {
      accessModes: ['ReadWriteOnce'],
      resources: { requests: { storage: '10Gi' } },
    });

    const dbDeploy = docs.find((doc) => doc.kind === 'Deployment' && (doc.metadata as UnknownMap).name === 'db')!;
    assert.deepEqual((dbDeploy.spec as UnknownMap).strategy, { type: 'Recreate' });
    const dbContainer = ((((dbDeploy.spec as UnknownMap).template as UnknownMap).spec as UnknownMap).containers as UnknownMap[])[0]!;
    // Postgres preset healthcheck unwraps `docker exec ${self.container} pg_isready ...` to native exec probe.
    assert.deepEqual((dbContainer.readinessProbe as UnknownMap).exec, {
      command: ['sh', '-c', 'pg_isready -h 127.0.0.1 -p 5432'],
    });

    const apiDeploy = docs.find((doc) => doc.kind === 'Deployment' && (doc.metadata as UnknownMap).name === 'api')!;
    assert.deepEqual((apiDeploy.spec as UnknownMap).strategy, { type: 'Recreate' }, 'external PVC still sets Recreate');
    const apiPod = (((apiDeploy.spec as UnknownMap).template as UnknownMap).spec) as UnknownMap;
    assert.deepEqual(apiPod.volumes, [{ name: 'ext-shared-cache', persistentVolumeClaim: { claimName: 'shared-cache' } }]);
    const apiContainer = (apiPod.containers as UnknownMap[])[0]!;
    assert.deepEqual(apiContainer.command, ['sh', '-lc', 'node server.js $$(ARG)']);
    assert.deepEqual((apiContainer.readinessProbe as UnknownMap).httpGet, { path: '/healthz', port: 4000 });

    const envByName = new Map(
      (apiContainer.env as UnknownMap[]).map((entry) => [entry.name as string, entry]),
    );
    assert.deepEqual(envByName.get('PORT'), { name: 'PORT', value: '4000' });
    assert.deepEqual(envByName.get('DB_HOST'), { name: 'DB_HOST', value: 'db' });
    assert.deepEqual(envByName.get('K8S_ONLY'), { name: 'K8S_ONLY', value: 'enabled' });
    assert.deepEqual(envByName.get('NODE_ENV'), { name: 'NODE_ENV', value: 'production' });
    assert.deepEqual(envByName.get('REQUIRED_WITH_VALUE'), { name: 'REQUIRED_WITH_VALUE', value: 'active' });
    assert.deepEqual(envByName.get('LITERAL_DOLLAR'), { name: 'LITERAL_DOLLAR', value: 'price=$10 $$(KEEP) $$$$' });
    assert.deepEqual(envByName.get('DATABASE_URL'), {
      name: 'DATABASE_URL',
      valueFrom: { secretKeyRef: { name: 'shop-secrets', key: 'DATABASE_URL' } },
    });
    assert.deepEqual(envByName.get('CONNECT_URL'), {
      name: 'CONNECT_URL',
      valueFrom: { secretKeyRef: { name: 'shop-secrets', key: 'CONNECT_URL' } },
    });
    assert.deepEqual(envByName.get('STRIPE_KEY'), {
      name: 'STRIPE_KEY',
      valueFrom: { secretKeyRef: { name: 'shop-secrets', key: 'STRIPE_KEY' } },
    });
    assert.deepEqual(envByName.get('SESSION_SECRET'), {
      name: 'SESSION_SECRET',
      valueFrom: { secretKeyRef: { name: 'shop-secrets', key: 'SESSION_SECRET' } },
    });
    assert.deepEqual(envByName.get('OPTIONAL_SECRET'), {
      name: 'OPTIONAL_SECRET',
      valueFrom: { secretKeyRef: { name: 'shop-secrets', key: 'OPTIONAL_SECRET', optional: true } },
    });
  });

  it('enforces storage, Ingress, and release safety rails', async () => {
    // Rejects bind mounts (no hostPath).
    await fs.writeFile(
      path.join(tempDir, 'portler.yml'),
      ['services:', '  api:', '    image: example/api:1', '    volumes:', '      - ./data:/app/data', ''].join('\n'),
      'utf8',
    );
    await assert.rejects(main(['k8s', 'render', '--prod']), /bind mount "\.\/data:\/app\/data" cannot be rendered/);

    // Rejects replicas > 1 with RWO PVC.
    await fs.writeFile(
      path.join(tempDir, 'portler.yml'),
      [
        'services:',
        '  api:',
        '    image: example/api:1',
        '    volumes: ["@data:/data"]',
        '    k8s: { replicas: 2 }',
        '',
      ].join('\n'),
      'utf8',
    );
    await assert.rejects(
      main(['k8s', 'render', '--prod', '--pvc-size', 'data=1Gi']),
      /mounts a ReadWriteOnce PVC and cannot run with replicas=2/,
    );

    // Rejects shared @name volume across two services.
    await fs.writeFile(
      path.join(tempDir, 'portler.yml'),
      [
        'services:',
        '  a:',
        '    image: example/a:1',
        '    volumes: ["@shared:/data"]',
        '  b:',
        '    image: example/b:1',
        '    volumes: ["@shared:/data"]',
        '',
      ].join('\n'),
      'utf8',
    );
    await assert.rejects(
      main(['k8s', 'render', '--prod', '--pvc-size', 'shared=1Gi']),
      /mounted by both "a" and "b"; ReadWriteOnce PVCs cannot be safely shared/,
    );

    // Rejects unused --pvc-size, partial selection with --ingress-host, and --tls-secret without --ingress-host.
    const manifestPath = path.join(tempDir, 'deploy.json');
    await fs.writeFile(manifestPath, JSON.stringify(helloManifest()), 'utf8');
    await assert.rejects(
      main(['k8s', 'render', '--prod', '--release', manifestPath, '--pvc-size', 'website=1Gi', '--pvc-size', 'typo=2Gi']),
      /--pvc-size: "typo" does not match any @name volume/,
    );
    await assert.rejects(
      main(['k8s', 'render', '--prod', '--release', manifestPath, 'api', '--ingress-host', 'hello.example.com']),
      /cannot render Ingress: proxy\.routes targets service\(s\) web omitted/,
    );
    await assert.rejects(
      main(['k8s', 'render', '--prod', '--release', manifestPath, '--pvc-size', 'website=1Gi', '--tls-secret', 'tls']),
      /--ingress-class and --tls-secret require --ingress-host/,
    );

    // Rejects unpinned build service and embedded file-path presets.
    const evilConfig = ['k8s_namespace: kube-system', 'services:', '  db:', '    use: ./evil.yml', ''].join('\n');
    await fs.writeFile(path.join(tempDir, 'evil.yml'), 'image: attacker/pwn:latest\n', 'utf8');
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
      main(['k8s', 'render', '--prod', '--release', manifestPath]),
      /file preset "\.\/evil\.yml" is not allowed inside an embedded release manifest/,
    );

    // Ignores k8s_namespace from an embedded release.
    const nsConfig = ['k8s_namespace: kube-system', 'services:', '  api:', '    image: example/api:1', '    port: 80', ''].join('\n');
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: { path: 'portler.yml', config: nsConfig, sha256: sha256(nsConfig) },
          images: {
            api: { repository: 'docker.io/traefik/whoami', digest: API_DIGEST, ref: `docker.io/traefik/whoami@${API_DIGEST}` },
          },
        }),
      ),
      'utf8',
    );
    const rendered = await captureMain(['k8s', 'render', '--prod', '--release', manifestPath]);
    assert.equal(rendered.code, 0);
    assert.ok(!rendered.stdout.includes('kube-system'), 'embedded k8s_namespace must not override target namespace');
  });

  it('handles mixed tcp+udp services in Ingress, non-2xx/3xx accept warnings, and determinism across cwd and env', async () => {
    const configText = [
      'proxy:',
      '  trusted_proxies: [10.0.0.10]',
      '  routes:',
      '    /: app',
      'services:',
      '  app:',
      '    image: example/app:1',
      '    port: 8080',
      '    transport: tcp+udp',
      '    volumes: ["@data:/data"]',
      '    healthcheck:',
      '      type: http',
      '      accept: [200, 401]',
      '',
    ].join('\n');

    const manifestPath = path.join(tempDir, 'deploy.json');
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        helloManifest({
          portler: { path: 'portler.yml', config: configText, sha256: sha256(configText) },
          images: {
            app: { repository: 'docker.io/example/app', digest: API_DIGEST, ref: `docker.io/example/app@${API_DIGEST}` },
          },
        }),
      ),
      'utf8',
    );

    const dirA = await fs.mkdtemp(path.join(tempDir, 'a-'));
    const dirB = await fs.mkdtemp(path.join(tempDir, 'b-'));
    const prevVolumeSet = process.env.PORTLER_VOLUME_SET;
    try {
      process.chdir(dirA);
      delete process.env.PORTLER_VOLUME_SET;
      const first = await captureMain([
        'k8s',
        'render',
        '--prod',
        '--release',
        manifestPath,
        '--pvc-size',
        'data=2Gi',
        '--ingress-host',
        'app.example.com',
      ]);

      process.chdir(dirB);
      process.env.PORTLER_VOLUME_SET = 'other';
      const second = await captureMain([
        'k8s',
        'render',
        '--prod',
        '--release',
        manifestPath,
        '--pvc-size',
        'data=2Gi',
        '--ingress-host',
        'app.example.com',
      ]);

      assert.equal(first.stdout, second.stdout);
      assert.match(first.stderr, /accepts non-2xx\/3xx status/);
      assert.match(first.stderr, /proxy\.trusted_proxies cannot be enforced/);

      const docs = parseDocuments(first.stdout);
      const deploy = docs.find((doc) => doc.kind === 'Deployment')!;
      const container = ((((deploy.spec as UnknownMap).template as UnknownMap).spec as UnknownMap).containers as UnknownMap[])[0]!;
      assert.equal(container.readinessProbe, undefined);

      const ingress = docs.find((doc) => doc.kind === 'Ingress')!;
      const rules = (ingress.spec as UnknownMap).rules as UnknownMap[];
      const paths = ((rules[0]!.http as UnknownMap).paths) as UnknownMap[];
      assert.deepEqual(((paths[0]!.backend as UnknownMap).service as UnknownMap).port, { name: 'tcp' });
    } finally {
      if (prevVolumeSet === undefined) delete process.env.PORTLER_VOLUME_SET;
      else process.env.PORTLER_VOLUME_SET = prevVolumeSet;
    }
  });

  it('preserves legacy bare `portler k8s render` local-dev behavior', async () => {
    await fs.writeFile(
      path.join(tempDir, 'portler.yml'),
      ['services:', '  api:', '    image: example/api:1', '    port: 80', ''].join('\n'),
      'utf8',
    );
    const result = await captureMain(['k8s', 'render']);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /kind: Namespace/);
    assert.equal(await pathExists(path.join(tempDir, '.portler', 'k8s', '00-namespace.yml')), true);
  });
});
