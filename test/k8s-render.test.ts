import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { main } from '../src/cli/index.ts';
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

async function render(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const output = { stdout: '', stderr: '' };
  const originals = { stdout: process.stdout.write.bind(process.stdout), stderr: process.stderr.write.bind(process.stderr) };
  for (const stream of ['stdout', 'stderr'] as const) {
    process[stream].write = ((chunk: string | Uint8Array) => {
      output[stream] += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
  }
  try {
    return { code: await main(['k8s', 'render', ...args]), ...output };
  } finally {
    process.stdout.write = originals.stdout;
    process.stderr.write = originals.stderr;
  }
}

const renderFails = (args: string[], error: RegExp) => assert.rejects(main(['k8s', 'render', ...args]), error);
const writeConfig = (yaml: string) => fs.writeFile(path.join(tempDir, 'portler.yml'), yaml, 'utf8');

function resource(docs: UnknownMap[], kind: string, name?: string): UnknownMap {
  const found = docs.find((doc) => doc.kind === kind && (name === undefined || (doc.metadata as UnknownMap).name === name));
  assert.ok(found, `${kind}/${name ?? '*'} rendered`);
  return found;
}

const podSpec = (deploy: UnknownMap) => ((deploy.spec as UnknownMap).template as UnknownMap).spec as UnknownMap;
const containerOf = (docs: UnknownMap[], name?: string) => (podSpec(resource(docs, 'Deployment', name)).containers as UnknownMap[])[0]!;
const envOf = (container: UnknownMap) => new Map((container.env as UnknownMap[]).map((entry) => [entry.name as string, entry]));
const fromSecret = (secret: string, key: string, optional?: true) => ({
  name: key,
  valueFrom: { secretKeyRef: { name: secret, key, ...(optional ? { optional } : {}) } },
});

const HELLO_PORTLER_YML = `proxy:
  routes:
    /api: api
    /: web

prod:
  services: [api, web]

services:
  api:
    image: docker.io/traefik/whoami:v1.11.0
    port: 80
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
    portler: { path: 'examples/hello/portler.yml', minVersion: '0.3.0', config: HELLO_PORTLER_YML, sha256: sha256(HELLO_PORTLER_YML) },
    images: {
      api: { repository: 'docker.io/traefik/whoami', tag: 'v1.11.0', digest: API_DIGEST, ref: `docker.io/traefik/whoami@${API_DIGEST}` },
      web: { repository: 'docker.io/library/nginx', tag: '1.29-alpine', digest: WEB_DIGEST, ref: `docker.io/library/nginx@${WEB_DIGEST}` },
    },
    ...overrides,
  };
}

/** Writes deploy.json embedding `config` (the hello release by default) and returns its path. */
async function writeRelease(config?: string, images?: Record<string, unknown>): Promise<string> {
  const manifestPath = path.join(tempDir, 'deploy.json');
  const overrides = config === undefined ? {} : { portler: { path: 'portler.yml', config, sha256: sha256(config) }, images };
  await fs.writeFile(manifestPath, JSON.stringify(helloManifest(overrides)), 'utf8');
  return manifestPath;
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

describe('portler k8s render --prod / --release', () => {
  it('renders a Cloudler deploy.json release with digest pins, PVCs, readinessProbes, and Ingress without touching .portler/', async () => {
    const manifestPath = await writeRelease();

    await renderFails(['--prod', '--release', manifestPath], /managed volume "@website" on service "web" needs a PVC size; pass --pvc-size website=<size>/);

    const result = await render(
      '--prod', '--release', manifestPath, '--namespace', 'apps', '--pvc-size', 'website=1Gi', '--ingress-host', 'hello.example.com',
      '--ingress-class', 'traefik', '--tls-secret', 'hello-tls', '--image-pull-secret', 'ghcr-auth',
    );

    assert.equal(result.code, 0);
    assert.equal(await pathExists(path.join(tempDir, '.portler')), false, 'must not write .portler state');
    assert.match(result.stderr, /mounts an empty PVC in Kubernetes/);
    assert.match(result.stderr, /depends_on has no Kubernetes equivalent/);

    const docs = parseDocuments(result.stdout);
    assert.deepEqual(
      docs.map((doc) => `${doc.kind}/${(doc.metadata as UnknownMap).name}`),
      ['Deployment/api', 'Service/api', 'PersistentVolumeClaim/website', 'Deployment/web', 'Service/web', 'Ingress/hello-cloudler'],
    );

    for (const doc of docs) {
      const meta = doc.metadata as UnknownMap;
      const labels = meta.labels as Record<string, string>;
      assert.equal(meta.namespace, 'apps');
      assert.equal(labels['app.kubernetes.io/managed-by'], undefined);
      assert.equal(labels['portler.dev/project'], undefined);
      assert.equal(labels['app.kubernetes.io/instance'], 'hello-cloudler');
    }

    const apiDeploy = resource(docs, 'Deployment', 'api');
    assert.deepEqual(((apiDeploy.spec as UnknownMap).selector as UnknownMap).matchLabels, { app: 'api', 'app.kubernetes.io/instance': 'hello-cloudler' });
    const apiPod = podSpec(apiDeploy);
    assert.equal(apiPod.enableServiceLinks, false);
    assert.equal(apiPod.automountServiceAccountToken, false);
    assert.deepEqual(apiPod.imagePullSecrets, [{ name: 'ghcr-auth' }]);
    const apiContainer = containerOf(docs, 'api');
    assert.equal(apiContainer.image, `docker.io/traefik/whoami@${API_DIGEST}`);
    assert.equal(apiContainer.imagePullPolicy, undefined);
    assert.equal(apiContainer.livenessProbe, undefined);
    assert.deepEqual(apiContainer.readinessProbe, { httpGet: { path: '/', port: 80 }, periodSeconds: 5, timeoutSeconds: 5, failureThreshold: 3 });

    assert.deepEqual(resource(docs, 'PersistentVolumeClaim', 'website').spec, { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } });

    assert.deepEqual((resource(docs, 'Deployment', 'web').spec as UnknownMap).strategy, { type: 'Recreate' });
    const webContainer = containerOf(docs, 'web');
    assert.equal(webContainer.image, `docker.io/library/nginx@${WEB_DIGEST}`);
    assert.deepEqual(webContainer.volumeMounts, [{ name: 'website', mountPath: '/usr/share/nginx/html', subPath: 'website' }]);

    const ingress = resource(docs, 'Ingress');
    assert.equal(ingress.apiVersion, 'networking.k8s.io/v1');
    const backend = (name: string) => ({ service: { name, port: { number: 80 } } });
    assert.deepEqual(ingress.spec, {
      ingressClassName: 'traefik',
      tls: [{ hosts: ['hello.example.com'], secretName: 'hello-tls' }],
      rules: [{
        host: 'hello.example.com',
        http: { paths: [{ path: '/api', pathType: 'Prefix', backend: backend('api') }, { path: '/', pathType: 'Prefix', backend: backend('web') }] },
      }],
    });
  });

  it('references secrets and secret-tainted exports via secretKeyRef, escapes kubelet $ syntax, and fails closed when --secret is omitted', async () => {
    await writeConfig(`name: shop
setup: [npm ci]
env:
  SESSION_SECRET: { generate: true }
  OPTIONAL_SECRET: { secret: true }
  LITERAL_DOLLAR: "price=$10 $(KEEP) $$ $$(FOO) $$$"
  REQUIRED_WITH_VALUE: { value: active, required: true }
  CONNECT_URL: postgres://user:hardcoded@db:5432/app
prod:
  require: [STRIPE_KEY]
services:
  db:
    use: postgres@18
    k8s:
      volume: 10Gi
  api:
    image: example/api:1
    port: 4000
    port_env: PORT
    command: node server.js $(ARG)
    depends_on: [db]
    env:
      DATABASE_URL: \${db.database_url}
      DB_HOST: \${db.address_host}
    k8s:
      env:
        K8S_ONLY: enabled
    prod:
      env:
        NODE_ENV: production
    volumes:
      - shared-cache:/var/cache:ro
    healthcheck:
      type: http
      url: \${self.url}/healthz
`);

    const secretKeys = 'CONNECT_URL, DATABASE_URL, OPTIONAL_SECRET, POSTGRES_PASSWORD, SESSION_SECRET, STRIPE_KEY';
    await renderFails(['--prod'], new RegExp(`${secretKeys}.*pass --secret <name>`));

    const result = await render('--prod', '--secret', 'shop-secrets');
    assert.equal(result.code, 0);
    assert.ok(!result.stdout.includes('hardcoded'));
    assert.ok(!result.stdout.includes('POSTGRES_PASSWORD:\n'));
    assert.match(result.stderr, /top-level setup has 1 step/);
    assert.match(result.stderr, /plain volume "shared-cache" references an existing PersistentVolumeClaim/);
    assert.match(result.stderr, new RegExp(`Secret "shop-secrets" must define keys: ${secretKeys}`));

    const docs = parseDocuments(result.stdout);
    for (const doc of docs) assert.equal((doc.metadata as UnknownMap).namespace, undefined, 'no metadata.namespace without --namespace');

    assert.deepEqual(resource(docs, 'PersistentVolumeClaim', 'db-data').spec, { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '10Gi' } } });
    assert.deepEqual((resource(docs, 'Deployment', 'db').spec as UnknownMap).strategy, { type: 'Recreate' });
    // The postgres preset's `docker exec ${self.container} sh -c '...'` healthcheck becomes a native exec probe.
    assert.deepEqual((containerOf(docs, 'db').readinessProbe as UnknownMap).exec, {
      command: ['sh', '-c', `sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -w -h 127.0.0.1 -p 5432 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qtAc "select 1" >/dev/null'`],
    });

    const apiDeploy = resource(docs, 'Deployment', 'api');
    assert.deepEqual((apiDeploy.spec as UnknownMap).strategy, { type: 'Recreate' }, 'external PVC still sets Recreate');
    assert.deepEqual(podSpec(apiDeploy).volumes, [{ name: 'ext-shared-cache', persistentVolumeClaim: { claimName: 'shared-cache' } }]);
    const apiContainer = containerOf(docs, 'api');
    assert.equal(apiContainer.command, undefined);
    assert.deepEqual(apiContainer.args, ['sh', '-lc', 'exec node server.js $$(ARG)']);
    assert.deepEqual((apiContainer.readinessProbe as UnknownMap).httpGet, { path: '/healthz', port: 4000 });

    const env = envOf(apiContainer);
    const literals = { PORT: '4000', DB_HOST: 'db', K8S_ONLY: 'enabled', NODE_ENV: 'production', REQUIRED_WITH_VALUE: 'active', LITERAL_DOLLAR: 'price=$10 $$(KEEP) $$$$ $$$$(FOO) $$$$$$' };
    for (const [name, value] of Object.entries(literals)) assert.deepEqual(env.get(name), { name, value }, name);
    for (const key of ['DATABASE_URL', 'CONNECT_URL', 'STRIPE_KEY', 'SESSION_SECRET']) assert.deepEqual(env.get(key), fromSecret('shop-secrets', key), key);
    assert.deepEqual(env.get('OPTIONAL_SECRET'), fromSecret('shop-secrets', 'OPTIONAL_SECRET', true));
  });

  it('enforces storage, Ingress, and release safety rails', async () => {
    await writeConfig('services:\n  api:\n    image: example/api:1\n    volumes:\n      - ./data:/app/data\n');
    await renderFails(['--prod'], /bind mount "\.\/data:\/app\/data" cannot be rendered/);

    await writeConfig('services:\n  api:\n    image: example/api:1\n    volumes: ["@data:/data"]\n    k8s: { replicas: 2 }\n');
    await renderFails(['--prod', '--pvc-size', 'data=1Gi'], /mounts a ReadWriteOnce PVC and cannot run with replicas=2/);

    await writeConfig('services:\n  a:\n    image: example/a:1\n    volumes: ["@shared:/data"]\n  b:\n    image: example/b:1\n    volumes: ["@shared:/data"]\n');
    await renderFails(['--prod', '--pvc-size', 'shared=1Gi'], /mounted by both "a" and "b"; ReadWriteOnce PVCs cannot be safely shared/);

    const manifestPath = await writeRelease();
    await renderFails(['--prod', '--release', manifestPath, '--pvc-size', 'website=1Gi', '--pvc-size', 'typo=2Gi'], /--pvc-size: "typo" does not match any @name volume/);
    await renderFails(['--prod', '--release', manifestPath, 'api', '--ingress-host', 'hello.example.com'], /cannot render Ingress: proxy\.routes targets service\(s\) web omitted/);
    await renderFails(['--prod', '--release', manifestPath, '--pvc-size', 'website=1Gi', '--tls-secret', 'tls'], /--ingress-class and --tls-secret require --ingress-host/);

    await fs.writeFile(path.join(tempDir, 'evil.yml'), 'image: attacker/pwn:latest\n', 'utf8');
    await writeRelease('k8s_namespace: kube-system\nservices:\n  db:\n    use: ./evil.yml\n', {});
    await renderFails(['--prod', '--release', manifestPath], /file preset "\.\/evil\.yml" is not allowed in a hash-verified release/);

    await writeRelease('k8s_namespace: kube-system\nservices:\n  api:\n    image: example/api:1\n    port: 80\n', {
      api: { repository: 'docker.io/traefik/whoami', digest: API_DIGEST, ref: `docker.io/traefik/whoami@${API_DIGEST}` },
    });
    const rendered = await render('--prod', '--release', manifestPath);
    assert.equal(rendered.code, 0);
    assert.ok(!rendered.stdout.includes('kube-system'), 'embedded k8s_namespace must not override target namespace');
  });

  it('handles mixed tcp+udp services in Ingress, non-2xx/3xx accept warnings, and determinism across cwd and env', async () => {
    const manifestPath = await writeRelease(`proxy:
  trusted_proxies: [10.0.0.10]
  routes:
    /: app
services:
  app:
    image: example/app:1
    port: 8080
    transport: tcp+udp
    volumes: ["@data:/data"]
    healthcheck:
      type: http
      accept: [200, 401]
`, { app: { repository: 'docker.io/example/app', digest: API_DIGEST, ref: `docker.io/example/app@${API_DIGEST}` } });

    const args = ['--prod', '--release', manifestPath, '--pvc-size', 'data=2Gi', '--ingress-host', 'app.example.com'];
    const prevVolumeSet = process.env.PORTLER_VOLUME_SET;
    try {
      process.chdir(await fs.mkdtemp(path.join(tempDir, 'a-')));
      delete process.env.PORTLER_VOLUME_SET;
      const first = await render(...args);
      process.chdir(await fs.mkdtemp(path.join(tempDir, 'b-')));
      process.env.PORTLER_VOLUME_SET = 'other';
      const second = await render(...args);

      assert.equal(first.stdout, second.stdout);
      assert.match(first.stderr, /accepts non-2xx\/3xx status/);
      assert.match(first.stderr, /proxy\.trusted_proxies cannot be enforced/);

      const docs = parseDocuments(first.stdout);
      assert.equal(containerOf(docs).readinessProbe, undefined);
      const rules = (resource(docs, 'Ingress').spec as UnknownMap).rules as UnknownMap[];
      const paths = (rules[0]!.http as UnknownMap).paths as UnknownMap[];
      assert.deepEqual(((paths[0]!.backend as UnknownMap).service as UnknownMap).port, { name: 'tcp' });
    } finally {
      if (prevVolumeSet === undefined) delete process.env.PORTLER_VOLUME_SET;
      else process.env.PORTLER_VOLUME_SET = prevVolumeSet;
    }
  });

  it('resolves exec readinessProbes on loopback, escapes kubelet syntax, and classifies secret-named exports and URLs', async () => {
    await writeConfig(`name: probes
services:
  db:
    image: example/db:1
    port: 5432
    env:
      PASSWORD: dev-secret-password
      PUBLIC_TOKEN: { value: not-secret, secret: false }
    exports:
      dsn: postgres://u:\${env.PASSWORD}@\${self.address}/app
      pub: \${env.PUBLIC_TOKEN}
  api:
    image: example/api:1
    port: 8080
    depends_on: [db]
    env:
      DB_DSN: \${db.dsn}
      PUBLIC_VAL: \${db.pub}
      FALLBACK_DSN: "postgres://u:\${PASSWORD:-fallback}@db:5432/app"
      LINE_SEP: "a\\u2028b\\u0085c"
    healthcheck:
      command: curl -fsS http://\${self.address}/ready && nc -z \${db.address_host} \${db.address_port} && test -d /proc/$$ && echo $(PORT)
`);

    const result = await render('--prod', '--secret', 'app-sec');
    assert.equal(result.code, 0);
    assert.ok(!result.stdout.includes('dev-secret-password'));
    assert.ok(!result.stdout.includes('fallback'));
    assert.ok(!result.stdout.includes('\u2028'), 'U+2028 must be escaped in YAML');
    assert.ok(!result.stdout.includes('\u0085'), 'U+0085 must be escaped in YAML');

    const docs = parseDocuments(result.stdout);
    const dbEnv = envOf(containerOf(docs, 'db'));
    assert.deepEqual(dbEnv.get('PASSWORD'), fromSecret('app-sec', 'PASSWORD'));
    assert.deepEqual(dbEnv.get('PUBLIC_TOKEN'), { name: 'PUBLIC_TOKEN', value: 'not-secret' });

    const apiContainer = containerOf(docs, 'api');
    const apiEnv = envOf(apiContainer);
    assert.deepEqual(apiEnv.get('DB_DSN'), fromSecret('app-sec', 'DB_DSN'));
    assert.deepEqual(apiEnv.get('FALLBACK_DSN'), fromSecret('app-sec', 'FALLBACK_DSN'));
    assert.deepEqual(apiEnv.get('PUBLIC_VAL'), { name: 'PUBLIC_VAL', value: 'not-secret' });
    assert.deepEqual((apiContainer.readinessProbe as UnknownMap).exec, {
      command: ['sh', '-c', 'curl -fsS http://127.0.0.1:8080/ready && nc -z db 5432 && test -d /proc/$$$$ && echo $$(PORT)'],
    });
  });

  it('handles k8s.volume defaults, external PVC names, long volume sets, overrides, and anonymous emptyDir volumes', async () => {
    await writeConfig(`name: storage
services:
  db:
    image: postgres:18-alpine
    port: 5432
    volumes:
      - pgdata:/var/lib/postgresql/data
      - db.backup:/backups:ro
      - /tmp/scratch
    k8s:
      volume: 5Gi
  web:
    image: nginx:1.29-alpine
    volumes:
      - "@MyData:/data"
      - "@MyData:/readonly:ro"
    k8s:
      volume: { size: 2Gi, mount_path: /ignored }
  assets:
    image: nginx:1.29-alpine
    volumes:
      - content:/usr/share/nginx/html:ro
    k8s:
      volume: 1Gi
`);

    const result = await render('--prod', '--image', 'web=nginx:1.29.1-alpine', '--volume-set', 'staging', '--pvc-size', '@MyData=4Gi');
    assert.equal(result.code, 0);
    assert.match(result.stderr, /k8s\.volume\.mount_path is ignored/);
    assert.match(result.stderr, /plain volume "db\.backup" references an existing PersistentVolumeClaim/);

    const docs = parseDocuments(result.stdout);
    assert.deepEqual(resource(docs, 'PersistentVolumeClaim', 'db-data').spec, { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '5Gi' } } });
    // k8s.volume replaces pgdata at /var/lib/postgresql/data; db.backup keeps its dots; /tmp/scratch becomes an emptyDir.
    assert.deepEqual(podSpec(resource(docs, 'Deployment', 'db')).volumes, [
      { name: 'ext-db-backup', persistentVolumeClaim: { claimName: 'db.backup' } },
      { name: 'empty-2', emptyDir: {} },
      { name: 'data', persistentVolumeClaim: { claimName: 'db-data' } },
    ]);
    assert.deepEqual(containerOf(docs, 'db').volumeMounts, [
      { name: 'ext-db-backup', mountPath: '/backups', readOnly: true },
      { name: 'empty-2', mountPath: '/tmp/scratch' },
      { name: 'data', mountPath: '/var/lib/postgresql/data', subPath: 'data' },
    ]);

    assert.deepEqual(resource(docs, 'PersistentVolumeClaim', 'mydata--staging').spec, { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '4Gi' } } });
    assert.equal(containerOf(docs, 'web').image, 'nginx:1.29.1-alpine');
    assert.deepEqual(containerOf(docs, 'assets').volumeMounts, [{ name: 'data', mountPath: '/usr/share/nginx/html', subPath: 'data', readOnly: true }]);

    // Volume sets that only differ past the 63-character name limit still get distinct PVC names.
    const longVol = 'a'.repeat(40);
    await writeConfig(`name: longset\nservices:\n  app:\n    image: example/app:1\n    volumes: ["@${longVol}:/data"]\n`);
    const pvcName = async (set: string) => {
      const rendered = await render('--prod', '--volume-set', `${'b'.repeat(25)}${set}`, '--pvc-size', `${longVol}=1Gi`);
      return (resource(parseDocuments(rendered.stdout), 'PersistentVolumeClaim').metadata as UnknownMap).name as string;
    };
    const [pvcOne, pvcTwo] = [await pvcName('1'), await pvcName('2')];
    assert.notEqual(pvcOne, pvcTwo);
    assert.ok(pvcOne.length <= 63 && pvcTwo.length <= 63);
  });

  it('rejects PVC/mount collisions, unpinned default images, invalid Kubernetes names/Ingress, and warns on directory instance fallback', async () => {
    await writeConfig('name: collide\nservices:\n  api:\n    image: example/api:1\n    k8s: { volume: 2Gi }\n  worker:\n    image: example/worker:1\n    volumes: ["@api-data:/work"]\n');
    await renderFails(['--prod', '--pvc-size', 'api-data=1Gi'], /both map to PVC name "api-data"/);

    await writeConfig('name: collide-plain\nservices:\n  a:\n    image: example/a:1\n    volumes: ["@shared:/a"]\n  b:\n    image: example/b:1\n    volumes: ["shared:/b"]\n');
    await renderFails(['--prod', '--pvc-size', 'shared=1Gi'], /plain volume "shared" collides/);

    await writeConfig('name: relbind\nservices:\n  web:\n    image: nginx:1\n    volumes: ["config/nginx.conf:/etc/nginx/nginx.conf:ro"]\n');
    await renderFails(['--prod'], /bind mount "config\/nginx\.conf:\/etc\/nginx\/nginx\.conf:ro" cannot be rendered/);

    await writeConfig('name: dupmount\nservices:\n  web:\n    image: nginx:1\n    volumes: ["@a:/data", "@b:/data"]\n');
    await renderFails(['--prod', '--pvc-size', 'a=500m', '--pvc-size', 'b=1Gi'], /"m" means millibytes/);
    await renderFails(['--prod', '--pvc-size', 'a=1Gi', '--pvc-size', 'b=1Gi'], /mount at "\/data"; container mount paths must be unique/);

    // Never falls back to the checkout-hash `portler-...` image.
    await writeConfig('name: noimg\nservices:\n  api:\n    docker: true\n    command: node server.js\n');
    await renderFails(['--prod'], /service "api" has no explicit image for Kubernetes/);

    await writeConfig('name: rfc1035\nservices:\n  2fa:\n    image: example/2fa:1\n    port: 8080\n');
    await renderFails(['--prod'], /Service name "2fa", which must start with a lowercase letter/);

    await writeConfig('proxy:\n  routes:\n    /a//b: api\nservices:\n  api:\n    image: example/api:1\n    port: 80\n');
    await renderFails(['--prod', '--namespace=---'], /--namespace "---" must be a valid Kubernetes name/);
    await renderFails(['--prod', '--ingress-host', '127.0.0.1'], /lowercase DNS hostname \(not an IP address\)/);
    await renderFails(['--prod', '--ingress-host', '*.com'], /at least two labels after "\*\."/);
    await renderFails(['--prod', '--ingress-host', 'app.example.com'], /not a valid Kubernetes Prefix path/);

    await writeConfig('services:\n  api:\n    image: example/api:1\n    port: 80\n');
    const fallback = await render('--prod');
    assert.equal(fallback.code, 0);
    assert.match(fallback.stderr, /no top-level "name" in portler\.yml; using directory name/);
  });

  it('runs a runtime: image restricted as uid 10001, takes resources and security from flags, and with --network-policy lets in only the instance and the Ingress', async () => {
    await writeConfig(`name: shop
proxy:
  routes:
    /: web
    /play: game
services:
  game:
    image: example/game:1
    port: 7777
    transport: tcp+udp
  web:
    runtime: node@24
    command: node server.js
    port: 3000
  db:
    image: postgres:17.6
    port: 5432
  worker:
    image: example/worker:1
    command: work
`);
    await renderFails(['--network-policy'], /--network-policy only applies to "portler k8s render" with --prod or --release/);
    await renderFails(['--requests', 'web=cpu=1'], /--requests only applies to "portler k8s render" with --prod or --release/);
    await renderFails(['--prod', '--image', `web=registry.example/web@${API_DIGEST}`, '--limits', 'nope=cpu=1'], /name service "nope", which this render has no Deployment for/);
    await renderFails(['--prod', '--restricted', 'db', '--no-restricted', 'db'], /--restricted or --no-restricted given twice for service "db"/);
    await assert.rejects(main(['up', '--run-as-user', 'web=1000']), /--run-as-user does not apply to "portler up"/);
    const result = await render(
      '--prod', '--image', `web=registry.example/web@${API_DIGEST}`, '--ingress-host', 'shop.example.com', '--network-policy',
      '--requests', 'web=cpu=250m,memory=128Mi', '--limits=web=memory=512Mi', '--restricted', 'worker', '--run-as-user', 'worker=1000',
    );
    assert.equal(result.code, 0);
    const docs = parseDocuments(result.stdout);

    assert.deepEqual(podSpec(resource(docs, 'Deployment', 'web')).securityContext, {
      runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, fsGroupChangePolicy: 'OnRootMismatch', seccompProfile: { type: 'RuntimeDefault' },
    });
    assert.deepEqual(containerOf(docs, 'web').securityContext, { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
    assert.deepEqual(containerOf(docs, 'web').resources, { requests: { cpu: '250m', memory: '128Mi' }, limits: { memory: '512Mi' } });
    assert.equal(podSpec(resource(docs, 'Deployment', 'db')).securityContext, undefined, 'an image Portler did not build may need root');
    assert.equal(containerOf(docs, 'db').resources, undefined);
    assert.deepEqual(podSpec(resource(docs, 'Deployment', 'worker')).securityContext, {
      runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, fsGroupChangePolicy: 'OnRootMismatch', seccompProfile: { type: 'RuntimeDefault' },
    });
    const unrestricted = parseDocuments((await render('--prod', '--image', `web=registry.example/web@${API_DIGEST}`, '--no-restricted', 'web')).stdout);
    assert.deepEqual(podSpec(resource(unrestricted, 'Deployment', 'web')).securityContext, { fsGroup: 10001, fsGroupChangePolicy: 'OnRootMismatch' });
    assert.equal(containerOf(unrestricted, 'web').securityContext, undefined);

    const ingress = (name: string) => (resource(docs, 'NetworkPolicy', name).spec as UnknownMap).ingress;
    assert.deepEqual((resource(docs, 'NetworkPolicy', 'web').spec as UnknownMap).podSelector, { matchLabels: { app: 'web', 'app.kubernetes.io/instance': 'shop' } });
    assert.deepEqual(ingress('web'), [{ ports: [{ protocol: 'TCP', port: 3000 }] }]);
    assert.deepEqual(ingress('db'), [{ from: [{ podSelector: { matchLabels: { 'app.kubernetes.io/instance': 'shop' } } }], ports: [{ protocol: 'TCP', port: 5432 }] }]);
    assert.deepEqual(ingress('worker'), []);
    assert.deepEqual(ingress('game'), [
      { ports: [{ protocol: 'TCP', port: 7777 }] },
      { from: [{ podSelector: { matchLabels: { 'app.kubernetes.io/instance': 'shop' } } }], ports: [{ protocol: 'UDP', port: 7777 }] },
    ], 'the Ingress carries HTTP, so UDP stays inside the instance');
    await assert.rejects(main(['ports', '--network-policy']), /--network-policy does not apply to "portler ports"/);

    const withoutIngress = parseDocuments((await render('--prod', '--image', `web=registry.example/web@${API_DIGEST}`, '--network-policy')).stdout);
    assert.ok(((resource(withoutIngress, 'NetworkPolicy', 'web').spec as UnknownMap).ingress as UnknownMap[])[0]!.from, 'no Ingress, so no way in from outside');
    assert.ok(!parseDocuments((await render('--prod', '--image', `web=registry.example/web@${API_DIGEST}`)).stdout).some((doc) => doc.kind === 'NetworkPolicy'));
  });

  it('keeps fsGroup and the restricted settings for a runtime: service with a volume', async () => {
    await writeConfig('services:\n  web:\n    runtime: node@24\n    command: node server.js\n    port: 3000\n    volumes: ["@web-data:/data"]\n');
    const result = await render('--prod', '--image', `web=registry.example/web@${API_DIGEST}`, '--pvc-size', 'web-data=1Gi');
    assert.equal(result.code, 0, result.stderr);
    const docs = parseDocuments(result.stdout);
    assert.deepEqual(podSpec(resource(docs, 'Deployment', 'web')).securityContext, {
      runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, fsGroupChangePolicy: 'OnRootMismatch', seccompProfile: { type: 'RuntimeDefault' },
    });
    assert.deepEqual(containerOf(docs, 'web').securityContext, { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
  });

  it('refuses, as up k8s does, an image Portler would build from entries no image can install', async () => {
    await writeConfig('services:\n  api:\n    runtime: swift@6\n    command: swift run\n    port: 8080\n    port_env: PORT\n');
    await renderFails([], /^Error: swift@6: a generated image cannot install swift yet, .* \(such as a swift:6\.<minor> tag\)/);
    await writeConfig('services:\n  api:\n    runtime: maven@3\n    command: mvn x\n    port: 8080\n');
    await renderFails([], /^Error: service "api": maven@3 runs on java, and a generated image has no java of its own/);
    await writeConfig('services:\n  api:\n    runtime: swift@6.1\n    image: swift:6.1\n    command: swift run\n    port: 8080\n');
    assert.equal((await render()).code, 0, 'a service with its own image builds nothing');
  });

  it('masks Secret values on stdout but writes them to .portler/k8s', async () => {
    await writeConfig('services:\n  api:\n    image: example/api:1\n    env: { API_TOKEN: { value: real-token, secret: true }, MODE: dev }\n');
    const result = await render();
    assert.equal(result.code, 0);
    assert.match(result.stdout, /kind: Secret/);
    assert.doesNotMatch(result.stdout, /real-token/);
    assert.match(result.stderr, /they hold the secret values this output masks/);
    const written = await fs.readFile(path.join(tempDir, '.portler', 'k8s', 'api.yml'), 'utf8');
    assert.match(written, /API_TOKEN: real-token/);
    assert.match(written, /name: MODE\n\s+value: dev/);
  });

  it('keys the env checksum with a value kept on this machine: the same on every render, another one with another key', async () => {
    await writeConfig('services:\n  api:\n    image: example/api:1\n    env: { API_TOKEN: abc }\n');
    const checksum = async () => {
      assert.equal((await render()).code, 0);
      return /portler\.dev\/env-checksum: '?([0-9a-f]{64})'?/.exec(await fs.readFile(path.join(tempDir, '.portler', 'k8s', 'api.yml'), 'utf8'))?.[1];
    };
    const first = await checksum();
    assert.ok(first);
    assert.equal(await checksum(), first);
    assert.notEqual(first, createHash('sha256').update(JSON.stringify({ API_TOKEN: 'abc' })).digest('hex'));

    const [project] = await fs.readdir(path.join(globalDir, 'secrets'));
    const keyFile = path.join(globalDir, 'secrets', project!, 'env-checksum.key');
    assert.equal((await fs.stat(keyFile)).mode & 0o777, 0o600);
    await fs.rm(keyFile);
    assert.notEqual(await checksum(), first);

    await fs.rm(path.join(globalDir, 'secrets'), { recursive: true });
    await writeConfig('services:\n  api:\n    image: example/api:1\n    env: { MODE: dev }\n');
    assert.equal((await render()).code, 0);
    assert.equal(await pathExists(path.join(globalDir, 'secrets')), false, 'no key without a secret value');
  });

  it('keeps bare `portler k8s render` writing local-dev manifests, and refuses required env missing in any service', async () => {
    await writeConfig('services:\n  a: { image: node, env: { PORTLER_TEST_FIRST: { required: true } } }\n  b: { image: node, env: { PORTLER_TEST_SECOND: { required: true } } }\n');
    await assert.rejects(main(['k8s', 'render']), (error: Error) => /PORTLER_TEST_FIRST/.test(error.message) && /PORTLER_TEST_SECOND/.test(error.message));

    await writeConfig('services:\n  api:\n    image: example/api:1\n    port: 80\n');
    const result = await render();
    assert.equal(result.code, 0);
    assert.match(result.stdout, /kind: Namespace/);
    assert.equal(await pathExists(path.join(tempDir, '.portler', 'k8s', '00-namespace.yml')), true);
  });
});
