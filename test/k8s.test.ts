import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { configForRunMode, loadConfig } from '../src/config/index.ts';
import {
  checkEndpointLocality,
  classifyApiEndpoint,
  classifyContext,
  CONTEXT_OVERRIDE_ENV,
  type ClusterInfo,
  ENDPOINT_OVERRIDE_ENV,
  resolveCluster,
} from '../src/k8s/cluster.ts';
import { isForwardSpec, portForwardArgs } from '../src/k8s/forward-supervisor.ts';
import {
  deleteK8sResources,
  deleteResourceKinds,
  deleteSelector,
  ensureNamespace,
  ensureNamespaceClaimable,
  followPodLogs,
  getNamespacePhase,
  isNamespaceNotFound,
  namespaceOwnership,
  K8S_FORWARD_COMMAND,
  parseNamespaceRead,
  podLogRetryMs,
  portForwardPidInfo,
  readNamespace,
} from '../src/k8s/kubectl.ts';
import { checkDevVolumes, containerEnvEntries, k8sServiceNames, MANAGED_BY_LABEL, PROJECT_LABEL, projectLabels, serviceManifests } from '../src/k8s/manifests.ts';
import { applyPodSettings, parseResourceAmounts, parseRunAsUser, type PodSettings } from '../src/k8s/security.ts';
import { normalizeK8sConfig } from '../src/config/k8s.ts';
import { validateK8sMode } from '../src/cli/commands/up-k8s.ts';
import type { CommandResult, CommandRunner } from '../src/util/exec.ts';
import type { PortlerConfig, ServiceConfig, UnknownMap } from '../src/types/index.ts';

const PROJECT_DIR = '/home/dev/myapp';
const CLUSTER: ClusterInfo = { type: 'kind', context: 'kind-dev', name: 'dev' };

// Scripted kubectl: records argv, answers from a queue of command outcomes.
function fakeKubectl(outcomes: CommandResult[]): { run: CommandRunner; calls: string[][]; stdin: (string | undefined)[] } {
  const calls: string[][] = [];
  const stdin: (string | undefined)[] = [];
  const run: CommandRunner = async (command, args, input) => {
    calls.push([command, ...args]);
    stdin.push(input);
    return outcomes[calls.length - 1] ?? OK;
  };
  return { run, calls, stdin };
}

const OK: CommandResult = { code: 0, stdout: '', stderr: '' };
const failed = (stderr: string): CommandResult => ({ code: 1, stdout: '', stderr });
const NS_NOT_FOUND = failed('Error from server (NotFound): namespaces "portler-myapp-abc" not found');
const API_DOWN = failed('The connection to the server 127.0.0.1:6443 was refused - did you specify the right host or port?');
const FORBIDDEN = failed('Error from server (Forbidden): namespaces "portler-myapp-abc" is forbidden: User cannot get resource');
const ALREADY_EXISTS = failed('Error from server (AlreadyExists): namespaces "portler-myapp-abc" already exists');

function namespaceJson(labels: Record<string, string>): CommandResult {
  return { code: 0, stdout: JSON.stringify({ kind: 'Namespace', metadata: { name: 'portler-myapp-abc', labels } }), stderr: '' };
}

function makeConfig(services: Record<string, ServiceConfig> = {}): PortlerConfig {
  return {
    filePath: `${PROJECT_DIR}/portler.yml`, projectDir: PROJECT_DIR, useEnv: [], env: {},
    host: '127.0.0.1', urlHost: 'localhost', protocol: 'http',
    portRange: { start: 23000, end: 23499 }, preferDeclaredPort: false,
    dockerNetwork: 'portler-net', volumeRoot: PROJECT_DIR, volumes: [],
    k8sNamespace: 'portler-myapp-abc', services,
  };
}

describe('containerEnvEntries', () => {
  it('keeps composed PORTLER values but excludes inherited host controls, secrets, and internal defaults', () => {
    const env = {
      APP_KEY: 'project-value',
      PORTLER_API_URL: 'http://localhost:52001',
      PORTLER_DECLARED_FLAG: 'kept',
      PORTLER_SERVICE_NAME: 'api',
      PORTLER_GLOBAL_DIR: '/host/private/.portler',
      PORTLER_HOME: '/host/private/portler-home',
      PORTLER_ALLOW_K8S_CONTEXT: 'private-context',
      PORTLER_ALLOW_K8S_ENDPOINT: 'https://cluster.example:6443',
      PORTLER_INHERITED_SECRET: 'must-not-leak',
      PATH: '/usr/bin',
      pnpm_config_verify_deps_before_run: 'false',
    };
    const explicitKeys = new Set([
      'APP_KEY',
      'PORTLER_API_URL',
      'PORTLER_DECLARED_FLAG',
      'PORTLER_SERVICE_NAME',
      // Excluded even when buildServiceEnv records injecting it into the composed env.
      'pnpm_config_verify_deps_before_run',
    ]);

    assert.deepEqual(containerEnvEntries(env, explicitKeys), [
      { name: 'APP_KEY', value: 'project-value' },
      { name: 'PORTLER_API_URL', value: 'http://localhost:52001' },
      { name: 'PORTLER_DECLARED_FLAG', value: 'kept' },
      { name: 'PORTLER_SERVICE_NAME', value: 'api' },
    ]);
  });
});

function devManifests(service: Partial<ServiceConfig>, env: Record<string, string> = {}, secret: (key: string) => boolean = () => false, checksumKey: string | undefined = 'key-1') {
  const full = { name: 'api', dependsOn: [], env: {}, docker: { image: 'api:1', containerName: 'api', volumes: [], env: {} }, ...service } as ServiceConfig;
  const manifests = serviceManifests(makeConfig({ api: full }), full, 'api', containerEnvEntries(env, new Set(Object.keys(env)), secret), undefined, checksumKey);
  const deployment = manifests.find((manifest) => manifest.kind === 'Deployment') as any;
  return { manifests, pod: deployment.spec.template.spec, container: deployment.spec.template.spec.containers[0] };
}

describe('development manifests and kubelet expansion', () => {
  it('escapes $(VAR) and $$ so the container gets the value Portler resolved', () => {
    const { container } = devManifests({}, { PASSWORD: 'pa$$w0rd', REF: '$(HOME)/x', PRICE: '$10' });
    assert.deepEqual(container.env, [
      { name: 'PASSWORD', value: 'pa$$$$w0rd' },
      { name: 'PRICE', value: '$10' },
      { name: 'REF', value: '$$(HOME)/x' },
    ]);
  });

  it('puts secret values in a Secret, as written, and reads them with secretKeyRef', () => {
    const { manifests, container } = devManifests({}, { TOKEN: 'a$$b', PLAIN: 'x', EMPTY: '', 'odd key': 'y' }, (key) => key !== 'PLAIN');
    const secret = manifests.find((manifest) => manifest.kind === 'Secret') as any;
    assert.deepEqual(manifests.map((manifest) => manifest.kind), ['Secret', 'Deployment']);
    assert.equal(secret.metadata.name, 'api-env');
    assert.equal(secret.metadata.labels.app, 'api');
    assert.equal(secret.metadata.labels[PROJECT_LABEL], projectLabels(makeConfig())[PROJECT_LABEL]);
    assert.deepEqual(secret.stringData, { TOKEN: 'a$$b', 'x-6f6464206b6579': 'y' });
    assert.deepEqual(container.env, [
      { name: 'EMPTY', value: '' },
      { name: 'odd key', valueFrom: { secretKeyRef: { name: 'api-env', key: 'x-6f6464206b6579' } } },
      { name: 'PLAIN', value: 'x' },
      { name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'api-env', key: 'TOKEN' } } },
    ]);
    assert.ok(!devManifests({}, { PLAIN: 'x' }).manifests.some((manifest) => manifest.kind === 'Secret'));
    const full = { name: 'api', dependsOn: [], env: {}, docker: { image: 'api:1', containerName: 'api', volumes: [], env: {} } } as unknown as ServiceConfig;
    const ofRun = serviceManifests(makeConfig({ api: full }), full, 'api', containerEnvEntries({ TOKEN: 'a' }, new Set(['TOKEN']), () => true), 'r1', 'key-1');
    assert.deepEqual(ofRun.map((manifest) => (manifest.metadata as any).labels['portler.dev/run']), ['r1', 'r1'], 'a foreground teardown deletes its Secret with its Deployment');
    const clash = devManifests({}, { 'odd key': 'a', 'x-6f6464206b6579': 'b' }, () => true).manifests.find((manifest) => manifest.kind === 'Secret') as any;
    assert.deepEqual(clash.stringData, { 'x-6f6464206b6579': 'a', 'x-782d3666363436343230366236353739': 'b' });

    const checksum = (value: string, key?: string) => (devManifests({}, { TOKEN: value }, () => true, key).manifests.find((manifest) => manifest.kind === 'Deployment') as any)
      .spec.template.metadata.annotations['portler.dev/env-checksum'];
    assert.notEqual(checksum('one'), checksum('two'), 'a new secret value restarts the pods');
    assert.equal(checksum('one'), checksum('one'));
  });

  it('keys the env checksum, so it cannot be compared with a hash of guessed values', () => {
    const annotation = (key: string | undefined) => (devManifests({}, { TOKEN: 'one' }, () => true, key).manifests.find((manifest) => manifest.kind === 'Deployment') as any)
      .spec.template.metadata.annotations['portler.dev/env-checksum'];
    assert.match(annotation('key-1'), /^[0-9a-f]{64}$/);
    assert.notEqual(annotation('key-1'), annotation('key-2'));
    assert.notEqual(annotation('key-1'), createHash('sha256').update(JSON.stringify({ TOKEN: 'one' })).digest('hex'));
    const other = { name: 'web', dependsOn: [], env: {}, docker: { image: 'web:1', containerName: 'web', volumes: [], env: {} } } as unknown as ServiceConfig;
    const ofWeb = (serviceManifests(makeConfig({ web: other }), other, 'web', containerEnvEntries({ TOKEN: 'one' }, new Set(['TOKEN']), () => true), undefined, 'key-1')
      .find((manifest) => manifest.kind === 'Deployment') as any).spec.template.metadata.annotations['portler.dev/env-checksum'];
    assert.notEqual(ofWeb, annotation('key-1'), 'two services with the same values do not show it');
    assert.throws(() => devManifests({}, { TOKEN: 'one' }, () => true, ''), /needs an env checksum key/);
    assert.doesNotThrow(() => devManifests({}, { PLAIN: 'x' }, () => false, ''));
  });

  it('runs an image built from runtime: restricted as uid 10001 and other images as they are, in dev and with the render flags', () => {
    const fromRuntime: Partial<ServiceConfig> = { docker: { image: 'api:1', containerName: 'api', volumes: [], env: {}, fromRuntime: true } };
    const generated = devManifests(fromRuntime);
    assert.deepEqual(generated.pod.securityContext, { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, fsGroupChangePolicy: 'OnRootMismatch', seccompProfile: { type: 'RuntimeDefault' } });
    assert.deepEqual(generated.container.securityContext, { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
    assert.equal(generated.pod.automountServiceAccountToken, false);
    assert.equal(generated.pod.enableServiceLinks, false);

    const plain = devManifests({});
    assert.equal(plain.pod.securityContext, undefined);
    assert.equal(plain.container.securityContext, undefined);
    assert.equal(plain.container.resources, undefined);

    const settings = (pod: UnknownMap, container: UnknownMap, service: Partial<ServiceConfig>, given: PodSettings) => {
      applyPodSettings({ name: 'api', ...service } as ServiceConfig, pod, container, given);
      return { pod, container };
    };
    const tuned = settings({}, {}, {}, { restricted: true, runAsUser: 1000, requests: { cpu: '0.5', memory: '128Mi' }, limits: { memory: '1Gi' } });
    assert.deepEqual(tuned.pod.securityContext, { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, fsGroupChangePolicy: 'OnRootMismatch', seccompProfile: { type: 'RuntimeDefault' } });
    assert.deepEqual(tuned.container.resources, { requests: { cpu: '0.5', memory: '128Mi' }, limits: { memory: '1Gi' } });
    const off = settings({}, {}, fromRuntime, { restricted: false });
    assert.deepEqual(off.pod.securityContext, { fsGroup: 10001, fsGroupChangePolicy: 'OnRootMismatch' }, 'the image runs as its own user, volumes stay writable for it');
    assert.equal(off.container.securityContext, undefined);
  });

  it('refuses resources, restricted and run_as_user in portler.yml and names the k8s render flag', () => {
    for (const [key, flag] of [['resources', '--requests/--limits'], ['restricted', '--restricted/--no-restricted'], ['run_as_user', '--run-as-user']] as const) {
      assert.throws(() => normalizeK8sConfig({ k8s: { [key]: 1 } }, 'api'), new RegExp(`services\\.api\\.k8s\\.${key} is not a portler\\.yml key: .*pass ${flag.replace('/', '\\/')}`));
    }
  });

  it('refuses bad resource amounts and user ids', () => {
    for (const [text, message] of [
      ['memory=256m', /--requests api: memory must be a Kubernetes memory amount such as 256Mi/],
      ['cpu=1 core', /cpu must be a Kubernetes CPU amount/],
      ['gpu=1', /expects cpu=<amount>,memory=<amount>, got "gpu=1"/],
      ['cpu=0m', /cpu must be a Kubernetes CPU amount/],
      ['memory=0Mi', /memory must be a Kubernetes memory amount/],
      ['cpu=1,cpu=2', /names cpu twice/],
    ] as const) {
      assert.throws(() => parseResourceAmounts(text, '--requests api'), message, text);
    }
    assert.deepEqual(parseResourceAmounts('cpu=250m,memory=1Gi', '--limits api'), { cpu: '250m', memory: '1Gi' });
    for (const text of ['0', '-1', '1.5', 'root', '2147483648']) assert.throws(() => parseRunAsUser(text, '--run-as-user api'), /must be a user id from 1 to 2147483647/, text);
    assert.equal(parseRunAsUser('1000', '--run-as-user api'), 1000);
  });
});

describe('classifyContext', () => {
  it('recognizes local cluster flavors and nothing that only looks like one', () => {
    const rows: [string, string | null][] = [
      ['kind-dev', 'kind'],
      ['k3d-dev', 'k3d'],
      ['minikube', 'minikube'],
      ['docker-desktop', 'docker-desktop'],
      ['rancher-desktop', 'rancher-desktop'],
      ['orbstack', 'orbstack'],
      ['colima', 'colima'],
      ['prod-eks', null],
      ['arn:aws:eks:us-east-1:1234:cluster/prod', null],
      ['gke_acme-prod_us-central1_main', null],
      ['not-kind-really', null],
      ['minikube-prod', null],
    ];
    for (const [context, type] of rows) assert.equal(classifyContext(context)?.type ?? null, type, context);
    assert.deepEqual(classifyContext('kind-dev'), { type: 'kind', context: 'kind-dev', name: 'dev' });
    assert.deepEqual(classifyContext('minikube'), { type: 'minikube', context: 'minikube', name: 'minikube' });
  });
});

describe('resolveCluster', () => {
  it('accepts a local context or one the override names exactly, and refuses any other naming the override env', () => {
    assert.equal(resolveCluster('kind-dev', undefined).type, 'kind');
    assert.deepEqual(resolveCluster('my-lab-cluster', 'my-lab-cluster'), { type: 'allowed', context: 'my-lab-cluster' });
    for (const override of [undefined, 'my-lab-cluster', 'true', '']) {
      assert.throws(() => resolveCluster('prod-eks', override), /refusing to use kubectl context "prod-eks"/, `override ${override}`);
    }
    assert.throws(() => resolveCluster('prod-eks', undefined), new RegExp(CONTEXT_OVERRIDE_ENV));
  });
});

describe('namespaceOwnership', () => {
  it('refuses a namespace managed by another tool or by another Portler project', () => {
    const config = makeConfig();
    assert.equal(namespaceOwnership({ [MANAGED_BY_LABEL]: 'helm' }, config), 'foreign', 'helm');
    const otherProject = { ...projectLabels(config), [PROJECT_LABEL]: 'someotherhash' };
    assert.equal(namespaceOwnership(otherProject, config), 'foreign', 'other project');
  });
});

describe('reading a namespace (kubectl output, not a guess)', () => {
  const config = makeConfig();

  it('asks for -o json, because jsonpath does NOT print JSON', async () => {
    // `-o jsonpath={.metadata.labels}` prints a Go map (`map[a:b]`), not JSON.
    const kubectl = fakeKubectl([namespaceJson(projectLabels(config))]);
    const read = await readNamespace(CLUSTER, 'portler-myapp-abc', kubectl.run);
    assert.deepEqual(kubectl.calls[0], ['kubectl', '--context', 'kind-dev', 'get', 'namespace', 'portler-myapp-abc', '-o', 'json']);
    assert.equal(read.status, 'found');
    assert.equal(namespaceOwnership(read.status === 'found' ? read.labels : null, config), 'owned');
  });

  it('parses a Go map like the old jsonpath output as an ERROR, not as "no labels"', () => {
    assert.equal(parseNamespaceRead(0, 'map[portler.project:abc]', '').status, 'error');
  });

  it('reads an unlabelled namespace as found-with-no-labels (hence foreign)', () => {
    const read = parseNamespaceRead(0, JSON.stringify({ metadata: { name: 'shared' } }), '');
    assert.deepEqual(read, { status: 'found', labels: {} });
    assert.equal(namespaceOwnership(read.status === 'found' ? read.labels : null, config), 'foreign');
  });

  it('distinguishes NotFound from an unreachable API server', () => {
    assert.deepEqual(parseNamespaceRead(1, '', NS_NOT_FOUND.stderr), { status: 'absent' });
    assert.equal(parseNamespaceRead(1, '', API_DOWN.stderr).status, 'error');
    assert.equal(parseNamespaceRead(1, '', FORBIDDEN.stderr).status, 'error');
  });
});

describe('ensureNamespaceClaimable', () => {
  const config = makeConfig();

  it('refuses a foreign namespace', async () => {
    const kubectl = fakeKubectl([namespaceJson({})]);
    await assert.rejects(ensureNamespaceClaimable(CLUSTER, config, kubectl.run), /not managed by this Portler project/);
  });

  it('FAILS when ownership cannot be read, instead of assuming absent', async () => {
    for (const outcome of [FORBIDDEN, API_DOWN]) {
      await assert.rejects(ensureNamespaceClaimable(CLUSTER, config, fakeKubectl([outcome]).run), /could not determine whether namespace/, outcome.stderr);
    }
  });
});

describe('ensureNamespace (create, never apply)', () => {
  const config = makeConfig();

  it('creates an absent namespace with kubectl create -f - and the labelled manifest', async () => {
    const kubectl = fakeKubectl([NS_NOT_FOUND, OK]);
    await ensureNamespace(CLUSTER, config, kubectl.run);
    assert.deepEqual(kubectl.calls[1], ['kubectl', '--context', 'kind-dev', 'create', '-f', '-']);
    assert.ok(!kubectl.calls.some((call) => call.includes('apply')), 'apply would ADOPT a raced foreign namespace');

    const manifest = kubectl.stdin[1] ?? '';
    assert.match(manifest, /kind: Namespace/);
    assert.match(manifest, new RegExp(MANAGED_BY_LABEL.replace('.', '\\.')));
  });

  it('does nothing when the namespace is already ours', async () => {
    const kubectl = fakeKubectl([namespaceJson(projectLabels(config))]);
    await ensureNamespace(CLUSTER, config, kubectl.run);
    assert.equal(kubectl.calls.length, 1, 'no create for a namespace we already own');
  });

  it('re-reads after AlreadyExists and ACCEPTS a namespace that turns out to be ours', async () => {
    // Two `portler up k8s` runs race in one project and this one loses the create.
    const kubectl = fakeKubectl([NS_NOT_FOUND, ALREADY_EXISTS, namespaceJson(projectLabels(config))]);
    await ensureNamespace(CLUSTER, config, kubectl.run);
    assert.equal(kubectl.calls.length, 3);
    assert.deepEqual(kubectl.calls[2]?.slice(3), ['get', 'namespace', 'portler-myapp-abc', '-o', 'json']);
  });

  it('re-reads after AlreadyExists and REFUSES a namespace raced in by someone else', async () => {
    // Our check says absent, a foreign namespace appears, our create loses.
    const kubectl = fakeKubectl([NS_NOT_FOUND, ALREADY_EXISTS, namespaceJson({ 'app.kubernetes.io/managed-by': 'helm' })]);
    await assert.rejects(ensureNamespace(CLUSTER, config, kubectl.run), /not managed by this Portler project/);
  });

  it('propagates a create failure that is not AlreadyExists', async () => {
    const kubectl = fakeKubectl([NS_NOT_FOUND, failed('Error from server (Forbidden): cannot create')]);
    await assert.rejects(ensureNamespace(CLUSTER, config, kubectl.run), /could not create namespace/);
  });
});

describe('deleteK8sResources', () => {
  const config = makeConfig();

  it('deletes only labelled resources in an owned namespace', async () => {
    const kubectl = fakeKubectl([namespaceJson(projectLabels(config)), OK]);
    await deleteK8sResources(CLUSTER, config, {}, kubectl.run);
    const deleteCall = kubectl.calls[1]!;
    assert.deepEqual(deleteCall.slice(0, 5), ['kubectl', '--context', 'kind-dev', 'delete', 'deployment,service,secret']);
    assert.equal(deleteCall[deleteCall.indexOf('--selector') + 1], deleteSelector(config));
  });

  it('does nothing for an absent namespace', async () => {
    const kubectl = fakeKubectl([NS_NOT_FOUND]);
    assert.deepEqual(await deleteK8sResources(CLUSTER, config, {}, kubectl.run), { deleted: false, services: [] });
    assert.equal(kubectl.calls.length, 1, 'no delete is issued');
  });

  it('reports the services whose Deployment kubectl deleted, and nothing when none was there', async () => {
    // --ignore-not-found makes the delete succeed either way; `-o name` lists what it removed.
    const deleted = fakeKubectl([namespaceJson(projectLabels(config)), { ...OK, stdout: 'deployment.apps/api\nservice/api\nservice/db\n' }]);
    const result = await deleteK8sResources(CLUSTER, config, { serviceNames: ['api', 'db', 'cache'] }, deleted.run);
    assert.deepEqual(result, { deleted: true, services: ['api'] });
    assert.deepEqual(deleted.calls[1]!.slice(-2), ['-o', 'name']);

    // Real kubectl prints this on stdout when nothing matches.
    const nothing = fakeKubectl([namespaceJson(projectLabels(config)), { ...OK, stdout: 'No resources found\n' }]);
    assert.deepEqual(await deleteK8sResources(CLUSTER, config, { serviceNames: ['db'] }, nothing.run), { deleted: false, services: [] });
  });

  it('refuses to delete inside a foreign namespace', async () => {
    const kubectl = fakeKubectl([namespaceJson({})]);
    await assert.rejects(deleteK8sResources(CLUSTER, config, {}, kubectl.run), /not managed by this Portler project/);
    assert.equal(kubectl.calls.length, 1);
  });

  it('THROWS when the namespace cannot be read, instead of reporting success', async () => {
    await assert.rejects(deleteK8sResources(CLUSTER, config, {}, fakeKubectl([API_DOWN]).run), /could not determine whether namespace/);
  });

  it('THROWS when the delete itself fails, instead of warning and returning', async () => {
    const kubectl = fakeKubectl([namespaceJson(projectLabels(config)), failed('error: failed to delete: connection refused')]);
    await assert.rejects(deleteK8sResources(CLUSTER, config, {}, kubectl.run), /could not delete Kubernetes resources/);
  });

  it('THROWS when a namespace delete fails on the --volumes path', async () => {
    const kubectl = fakeKubectl([namespaceJson(projectLabels(config)), failed('error: namespace delete forbidden')]);
    await assert.rejects(deleteK8sResources(CLUSTER, config, { deleteVolumes: true }, kubectl.run), /could not delete Kubernetes namespace/);
  });
});

describe('classifyApiEndpoint', () => {
  it('classifies the endpoints local flavors publish as local, real clusters and 127-prefixed DNS names as remote', () => {
    const rows: [string | undefined, string][] = [
      ['https://127.0.0.1:6443', 'loopback'], // kind, k3d, colima, rancher
      ['https://kubernetes.docker.internal:6443', 'loopback'], // docker desktop
      ['https://0.0.0.0:26443', 'loopback'], // orbstack
      ['https://[::1]:6443', 'loopback'],
      ['https://192.168.49.2:8443', 'private'], // minikube VM
      ['https://10.0.2.15:6443', 'private'],
      ['https://[fe80::1]:6443', 'private'],
      ['https://[febf::1]:6443', 'private'],
      ['https://[fd12::1]:6443', 'private'],
      ['https://ABC123.gr7.us-east-1.eks.amazonaws.com', 'remote'],
      ['https://k8s.internal.corp.example.com:6443', 'remote'],
      ['https://34.120.0.1:443', 'remote'],
      ['https://127.production.example.com:6443', 'remote'],
      ['https://127.0.0.1.attacker.example:6443', 'remote'],
      [undefined, 'unknown'],
      ['', 'unknown'],
      ['not a url', 'unknown'],
    ];
    for (const [endpoint, expected] of rows) assert.equal(classifyApiEndpoint(endpoint), expected, String(endpoint));
  });
});

describe('checkEndpointLocality', () => {
  it('accepts, without a prompt, only endpoints that are certainly on this machine', () => {
    const local = [['kind-dev', 'https://127.0.0.1:6443'], ['docker-desktop', 'https://kubernetes.docker.internal:6443'], ['orbstack', 'https://0.0.0.0:26443'], ['k3d-dev', 'https://[::1]:6443']];
    for (const [context, endpoint] of local) assert.doesNotThrow(() => checkEndpointLocality(context!, endpoint!, undefined), endpoint);
  });

  it('refuses a remote endpoint even when the context name looks local', () => {
    assert.throws(() => checkEndpointLocality('minikube', 'https://prod.eks.amazonaws.com', undefined), new RegExp(ENDPOINT_OVERRIDE_ENV));
  });

  it('refuses a PRIVATE/LAN endpoint too, unless the override names it exactly', () => {
    // minikube's VM, an office LAN cluster and one over a VPN can all be 192.168.49.2.
    const minikube = 'https://192.168.49.2:8443';
    assert.throws(() => checkEndpointLocality('minikube', minikube, undefined), /private\/LAN address/);
    assert.throws(() => checkEndpointLocality('minikube', minikube, undefined), new RegExp(ENDPOINT_OVERRIDE_ENV));
    assert.throws(() => checkEndpointLocality('kind-dev', 'https://10.4.0.9:6443', undefined), /refusing to use kubectl context/);

    assert.doesNotThrow(() => checkEndpointLocality('minikube', minikube, minikube));
    assert.throws(() => checkEndpointLocality('minikube', minikube, 'https://192.168.49.3:8443'), /refusing to use/);
  });

  it('allows a remote endpoint only when the override names it EXACTLY', () => {
    const server = 'https://kube.internal.example.com:6443';
    assert.doesNotThrow(() => checkEndpointLocality('kind-dev', server, server));
    assert.throws(() => checkEndpointLocality('kind-dev', server, 'https://something.else'), /refusing to use kubectl context/);
  });

  it('FAILS CLOSED, with no override, when the endpoint is unreadable, unparseable or empty', () => {
    for (const endpoint of [null, '', '   ']) {
      assert.throws(() => checkEndpointLocality('kind-dev', endpoint, undefined), /cannot tell which cluster it points at/, `${endpoint}`);
    }
    assert.throws(() => checkEndpointLocality('kind-dev', 'not a url', undefined), /could not be parsed/);
    assert.throws(() => checkEndpointLocality('kind-dev', null, 'https://127.0.0.1:6443'), /has no override/);
    assert.throws(() => checkEndpointLocality('kind-dev', 'not a url', 'not a url'), /has no override/);
  });
});

describe('isNamespaceNotFound', () => {
  it('matches the API server\'s own NotFound answer for a namespace', () => {
    assert.equal(isNamespaceNotFound('Error from server (NotFound): namespaces "portler-app" not found'), true);
    assert.equal(isNamespaceNotFound('namespaces "portler-app" not found'), true);
  });

  it('does NOT treat a missing binary or credential helper as an absent namespace', () => {
    const operational = [
      'bash: kubectl: command not found',
      'Unable to connect to the server: getting credentials: exec: executable gke-gcloud-auth-plugin not found',
      'error: open /home/dev/.kube/config: no such file or directory',
      'Error from server (Forbidden): namespaces "x" is forbidden',
      'Unable to connect to the server: dial tcp: lookup api: no such host',
      '',
    ];
    for (const stderr of operational) assert.equal(isNamespaceNotFound(stderr), false, stderr);
  });

  it('keeps a credential-helper failure an operational error all the way up', async () => {
    const missingPlugin = failed('Unable to connect to the server: getting credentials: exec: executable aws-iam-authenticator not found');
    assert.equal(parseNamespaceRead(missingPlugin.code, missingPlugin.stdout, missingPlugin.stderr).status, 'error');
    const config = makeConfig();
    await assert.rejects(ensureNamespaceClaimable(CLUSTER, config, fakeKubectl([missingPlugin]).run), /could not determine whether namespace/);
    await assert.rejects(getNamespacePhase(CLUSTER, config.k8sNamespace, fakeKubectl([missingPlugin]).run), /could not read namespace/);
  });

  it('still reports a genuinely absent namespace as absent', async () => {
    assert.equal(await ensureNamespaceClaimable(CLUSTER, makeConfig(), fakeKubectl([NS_NOT_FOUND]).run), 'absent');
    assert.equal(await getNamespacePhase(CLUSTER, 'portler-myapp-abc', fakeKubectl([NS_NOT_FOUND]).run), null);
  });
});

describe('project ownership label', () => {
  it('is a 128-bit digest of the project directory, stable for one and different for another', () => {
    const config = makeConfig();
    const value = projectLabels(config)[PROJECT_LABEL]!;
    assert.match(value, /^[0-9a-f]{32}$/, 'a 128-bit hex digest, within the 63-character Kubernetes label limit');
    assert.equal(projectLabels(makeConfig())[PROJECT_LABEL], value);
    assert.notEqual(projectLabels({ ...config, projectDir: '/home/dev/other' })[PROJECT_LABEL], value);
  });
});

describe('Kubernetes service-name mapping', () => {
  it('validates the whole project even when this invocation selects only one colliding service', () => {
    const service = (name: string) => ({ name, docker: { image: `example/${name}` } }) as ServiceConfig;
    const config = makeConfig({ foo_bar: service('foo_bar'), 'foo-bar': service('foo-bar') });

    assert.throws(() => validateK8sMode(config, ['foo_bar']), /both map to Kubernetes name "foo-bar"/);
  });
});

describe('deleteSelector', () => {
  it('scopes a full delete to this project, and a partial one to the named services too', () => {
    const config = makeConfig();
    const projectScope = `${MANAGED_BY_LABEL}=portler,${PROJECT_LABEL}=${projectLabels(config)[PROJECT_LABEL]}`;
    assert.equal(deleteSelector(config), projectScope);
    const partial = deleteSelector(config, ['api', 'web']);
    assert.ok(partial.startsWith(projectScope) && partial.includes('app in (api,web)'), partial);
  });
});

describe('deleteResourceKinds', () => {
  it('deletes PVCs only when volume deletion is explicit', () => {
    assert.ok(deleteResourceKinds(true).includes('persistentvolumeclaim'));
    assert.ok(!deleteResourceKinds(false).includes('persistentvolumeclaim'));
  });
});

describe('port-forward supervisor spec', () => {
  const spec = {
    serviceName: 'api',
    k8sName: 'api',
    namespace: 'portler-myapp-abc',
    localPort: 52001,
    targetPort: 8080,
    address: '127.0.0.1',
    context: 'kind-dev',
  };

  it('pins the kubectl context on the port-forward, and rejects a spec with an empty or missing one', () => {
    const args = portForwardArgs(spec);
    assert.deepEqual(args.slice(0, 2), ['--context', 'kind-dev']);
    assert.ok(args.includes('port-forward'));
    assert.equal(isForwardSpec(spec), true);
    assert.equal(isForwardSpec({ ...spec, context: '' }), false);
    const { context: _dropped, ...withoutContext } = spec;
    assert.equal(isForwardSpec(withoutContext), false);
  });
});

describe('followPodLogs', () => {
  it('retries every 2 s for five quick ends, then doubles up to 16 s', () => {
    assert.deepEqual([0, 1, 5, 6, 7, 8, 9, 50].map(podLogRetryMs), [2_000, 2_000, 2_000, 4_000, 8_000, 16_000, 16_000, 16_000]);
  });

  it('keeps --since-time when a run read nothing, backs off on quick ends and says why once', { timeout: 40_000 }, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-k8s-logs-'));
    const calls = path.join(dir, 'calls');
    // Call 1 reads nothing, call 2 reads a line, later calls fail as a crash-looping pod does.
    await fs.writeFile(path.join(dir, 'kubectl'), [
      '#!/bin/sh',
      `echo "$*" >> ${JSON.stringify(calls)}`,
      `n=$(wc -l < ${JSON.stringify(calls)})`,
      '[ "$n" -eq 2 ] && { echo hello-from-pod; exit 0; }',
      // Two writes, so the error line reaches Portler in two chunks.
      'printf "error: container api is waiting to start: " >&2; sleep 0.05; echo CrashLoopBackOff >&2',
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${originalPath}`;
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (chunk: string, ...rest: never[]) => String(chunk).includes('hello-from-pod') || write(chunk, ...rest));
    const logged: string[] = [];
    t.mock.method(process.stderr, 'write', (chunk: string) => logged.push(String(chunk)) > 0);
    const config = makeConfig({ api: { name: 'api', command: 'node server.js', port: 3000 } as ServiceConfig });
    const stop = followPodLogs(CLUSTER, config, 'api');
    const readCalls = async () => (await fs.readFile(calls, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    const slower = (line: string) => line.includes('[portler] api: kubectl logs keeps ending (error: container api is waiting to start: CrashLoopBackOff)');
    try {
      const deadline = Date.now() + 30_000;
      while (!logged.some(slower)) {
        assert.ok(Date.now() < deadline, 'no message about the slower retries');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const started = (await readCalls()).length;
      assert.ok(started >= 6, `${started} runs before the backoff`);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      assert.equal((await readCalls()).length, started, 'the next run waits 4 s');
      assert.equal(logged.filter(slower).length, 1);

      const sinceOf = (line: string) => /--since-time=(\S+)/.exec(line)?.[1];
      const lines = await readCalls();
      assert.equal(sinceOf(lines[1]!), undefined, 'a run that read nothing keeps the cursor');
      assert.ok(sinceOf(lines[2]!), 'a run that read logs moves it');
      assert.deepEqual(new Set(lines.slice(2).map(sinceOf)).size, 1, 'failed runs do not move it');
    } finally {
      stop();
      process.env.PATH = originalPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('portForwardPidInfo', () => {
  it('records the entry as a Kubernetes one, so restart can refuse it, with an --image pin only when given', async () => {
    const service = { name: 'api', command: 'node server.js', port: 3000 } as ServiceConfig;
    const config = makeConfig({ api: service });
    const assignment = { name: 'api', port: 53000, host: '127.0.0.1', urlHost: 'localhost', protocol: 'http', url: 'http://localhost:53000' };
    const child = { pid: process.pid } as unknown as ChildProcess;
    const info = await portForwardPidInfo(config, service, child, assignment);
    assert.equal(info.runMode, 'k8s');
    assert.ok(info.command.startsWith(`${K8S_FORWARD_COMMAND} `), info.command);
    assert.equal('image' in info, false, 'no pin, no image field');

    const pinned = await portForwardPidInfo(config, service, child, assignment, 'example/api@sha256:pinned');
    assert.equal(pinned.image, 'example/api@sha256:pinned');
  });
});

describe('k8s.env array form', () => {
  it('accepts KEY=value list entries like other env blocks', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-k8s-env-'));
    try {
      await fs.writeFile(
        path.join(dir, 'portler.yml'),
        'services:\n  api:\n    image: alpine:3.20\n    k8s:\n      env:\n        - FOO=bar\n        - BAZ=123\n',
      );
      const loaded = await loadConfig(dir);
      assert.deepEqual(loaded.services.api?.k8s?.env, { FOO: 'bar', BAZ: '123' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('managed volumes in up k8s', () => {
  async function manifestsFor(yml: string): Promise<{ config: PortlerConfig; byService: (name: string) => Array<Record<string, any>> }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-k8s-pvc-'));
    await fs.writeFile(path.join(dir, 'portler.yml'), yml);
    const config = configForRunMode(await loadConfig(dir), 'k8s');
    await fs.rm(dir, { recursive: true, force: true });
    return { config, byService: (name) => serviceManifests(config, config.services[name]!, name, []) as Array<Record<string, any>> };
  }

  it('keeps the k8s.volume PVC whole at its path, and gives each other @name volume a 1Gi PVC', async () => {
    const { byService } = await manifestsFor(
      'services:\n  db:\n    use: postgres@18\n    k8s: {volume: {size: 5Gi}}\n  files:\n    image: alpine:3.20\n    volumes: ["@uploads:/srv/uploads", "@cache:/srv/cache:ro"]\n',
    );
    const db = byService('db');
    const pvc = db.find((manifest) => manifest.kind === 'PersistentVolumeClaim')!;
    assert.equal(pvc.metadata.name, 'db-data');
    assert.equal(pvc.spec.resources.requests.storage, '5Gi');
    const deployment = db.find((manifest) => manifest.kind === 'Deployment')!;
    assert.deepEqual(deployment.spec.strategy, { type: 'Recreate', rollingUpdate: null });
    const pod = deployment.spec.template.spec;
    assert.deepEqual(pod.containers[0].volumeMounts, [{ name: 'data', mountPath: '/var/lib/postgresql' }]);
    assert.deepEqual(pod.volumes, [{ name: 'data', persistentVolumeClaim: { claimName: 'db-data' } }]);

    const files = byService('files');
    assert.deepEqual(files.filter((manifest) => manifest.kind === 'PersistentVolumeClaim').map((pvc) => [pvc.metadata.name, pvc.spec.resources.requests.storage]), [['uploads', '1Gi'], ['cache', '1Gi']]);
    const mounts = files.find((manifest) => manifest.kind === 'Deployment')!.spec.template.spec.containers[0].volumeMounts;
    assert.deepEqual(mounts[1], { name: 'data-1', mountPath: '/srv/cache', subPath: 'cache', readOnly: true });
  });

  it('suffixes PVC names with the volume set, and warns about each volume: empty, not mounted, or shared', async () => {
    const { config } = await manifestsFor('services:\n  api:\n    image: alpine:3.20\n    volumes: ["@data:/data", "./src:/app", "named:/named"]\n');
    assert.deepEqual(checkDevVolumes(config, ['api']), [
      'service "api": volume "@data:/data" mounts a PVC that starts empty: unlike Docker, files the image has at /data are not copied in',
      'service "api": volume "./src:/app" is not mounted in Kubernetes mode; use an "@name" volume or k8s.volume for data that must persist',
      'service "api": volume "named:/named" is not mounted in Kubernetes mode; use an "@name" volume or k8s.volume for data that must persist',
    ]);
    const withSet = { ...config, volumeSet: 'feature' };
    const pvc = serviceManifests(withSet, withSet.services.api!, 'api', []).find((manifest) => manifest.kind === 'PersistentVolumeClaim') as Record<string, any>;
    assert.equal(pvc.metadata.name, 'data--feature');

    const notShared = /volume "@[^"]+" is not mounted in Kubernetes mode: another service or volume name would use its PVC too/;
    const shared = await manifestsFor('services:\n  a:\n    image: alpine:3.20\n    volumes: ["@data:/data"]\n  b:\n    image: alpine:3.20\n    volumes: ["@data:/data"]\n');
    assert.match(checkDevVolumes(shared.config, ['a'])[0]!, notShared);
    assert.deepEqual(shared.byService('a').map((manifest) => manifest.kind), ['Deployment']);

    const sharedWithLegacy = await manifestsFor('services:\n  a:\n    image: alpine:3.20\n    volumes: ["@data:/data:ro"]\n    k8s: {volume: 1Gi}\n  b:\n    image: alpine:3.20\n    volumes: ["@data:/data"]\n');
    assert.match(checkDevVolumes(sharedWithLegacy.config, ['b'])[0]!, notShared);
    assert.deepEqual(checkDevVolumes(sharedWithLegacy.config, ['a']), []);
    assert.deepEqual(sharedWithLegacy.byService('a').find((manifest) => manifest.kind === 'Deployment')!.spec.template.spec.containers[0].volumeMounts, [{ name: 'data', mountPath: '/data', readOnly: true }]);

    const nested = await manifestsFor('services:\n  a:\n    image: alpine:3.20\n    volumes: ["@data:/data", "@logs:/data/logs", "@items:/data/items:ro", "./seed:/data/seed"]\n    k8s: {volume: 1Gi}\n');
    assert.deepEqual(checkDevVolumes(nested.config, ['a']), [
      'service "a": volume "@items:/data/items:ro" stays in the k8s.volume PVC at /data, where it is writable',
      'service "a": volume "./seed:/data/seed" is not mounted in Kubernetes mode; use an "@name" volume or k8s.volume for data that must persist',
    ]);
    assert.deepEqual(nested.byService('a').filter((manifest) => manifest.kind === 'PersistentVolumeClaim').map((pvc) => pvc.metadata.name), ['a-data']);

    const sameClaim = await manifestsFor('services:\n  a:\n    image: alpine:3.20\n    volumes: ["@data.one:/one", "@data_one:/two"]\n');
    assert.equal(checkDevVolumes(sameClaim.config, ['a']).filter((warning) => notShared.test(warning)).length, 2);
    assert.deepEqual(sameClaim.byService('a').map((manifest) => manifest.kind), ['Deployment']);
    const clash = await manifestsFor('services:\n  a:\n    image: alpine:3.20\n    k8s: {volume: 1Gi}\n  b:\n    image: alpine:3.20\n    volumes: ["@a-data:/x"]\n');
    assert.match(checkDevVolumes(clash.config, ['b'])[0]!, notShared);
    const replicas = await manifestsFor('services:\n  a:\n    image: alpine:3.20\n    volumes: ["@one:/data"]\n    k8s: {replicas: 2}\n');
    assert.deepEqual(checkDevVolumes(replicas.config, ['a']), ['service "a": volume "@one:/data" is not mounted in Kubernetes mode: with replicas: 2, every replica would mount the same PVC']);
    assert.deepEqual(replicas.byService('a').map((manifest) => manifest.kind), ['Deployment']);

    const samePath = await manifestsFor('services:\n  a:\n    image: alpine:3.20\n    volumes: ["@one:/data", "@two:/data/"]\n');
    assert.throws(() => checkDevVolumes(samePath.config, ['a']), /two volumes are mounted at \/data/);
  });
});
