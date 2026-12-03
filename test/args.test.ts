import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseArgs } from '../src/cli/args.ts';

describe('parseArgs', () => {
  it('parses the common flags', () => {
    const args = parseArgs(['-d', '--force', 'api'], 'up');
    assert.equal(args.detach, true);
    assert.equal(args.force, true);
    assert.deepEqual(args.positionals, ['api']);
  });

  it('parses --file in both forms', () => {
    assert.equal(parseArgs(['--file', 'other.yml'], 'up').file, 'other.yml');
    assert.equal(parseArgs(['--file=other.yml'], 'up').file, 'other.yml');
    assert.equal(parseArgs(['-f', 'other.yml'], 'up').file, 'other.yml');
  });

  it('parses --volumes for down', () => {
    assert.equal(parseArgs(['k8s'], 'down').volumes, false);
    assert.equal(parseArgs(['k8s', '--volumes'], 'down').volumes, true);
  });

  it('treats "logs -f" as --follow, not --file', () => {
    const args = parseArgs(['-f', 'api'], 'logs');

    assert.equal(args.follow, true);
    assert.equal(args.file, undefined);
    assert.deepEqual(args.positionals, ['api']);
  });

  it('keeps "-f <path>" as --file for every other command', () => {
    const args = parseArgs(['-f', 'other.yml', 'api'], 'up');

    assert.equal(args.file, 'other.yml');
    assert.equal(args.follow, false);
    assert.deepEqual(args.positionals, ['api']);
  });

  it('still accepts the unambiguous long forms everywhere', () => {
    assert.equal(parseArgs(['--follow'], 'logs').follow, true);
    assert.equal(parseArgs(['--file', 'x.yml'], 'logs').file, 'x.yml');
  });

  it('rejects an unknown flag instead of passing it through as a service name', () => {
    assert.throws(() => parseArgs(['--detatch'], 'up'), /unknown flag "--detatch"/);
    assert.throws(() => parseArgs(['--detatch'], 'up'), /did you mean "--detach"\?/);
    assert.throws(() => parseArgs(['-x'], 'up'), /unknown flag "-x"/);
    assert.throws(() => parseArgs(['--nope=1'], 'up'), /unknown flag "--nope"/);
  });

  it('passes flag-looking values through after --', () => {
    const args = parseArgs(['--', '--not-a-flag'], 'up');
    assert.deepEqual(args.positionals, ['--not-a-flag']);
  });

  it('parses --image <service>=<image> in both forms, repeatable', () => {
    const args = parseArgs(['--image', 'api=ghcr.io/org/api@sha256:abc', '--image=web=org/web:1.2.3', 'docker'], 'up');
    assert.equal(Object.getPrototypeOf(args.images), null);
    assert.deepEqual({ ...args.images }, { api: 'ghcr.io/org/api@sha256:abc', web: 'org/web:1.2.3' });
    assert.deepEqual(args.positionals, ['docker']);
    assert.equal(parseArgs([], 'up').images, undefined);
  });

  it('rejects malformed or repeated --image values', () => {
    assert.throws(() => parseArgs(['--image'], 'up'), /--image requires <service>=<image>/);
    assert.throws(() => parseArgs(['--image='], 'up'), /--image requires <service>=<image>/);
    assert.throws(() => parseArgs(['--image', 'api'], 'up'), /--image expects <service>=<image>, got "api"/);
    assert.throws(() => parseArgs(['--image', '=img'], 'up'), /got "=img"/);
    assert.throws(() => parseArgs(['--image', 'api='], 'up'), /got "api="/);
    assert.throws(() => parseArgs(['--image', 'api=img one'], 'up'), /must not contain whitespace/);
    assert.throws(() => parseArgs(['--image', 'api=a', '--image', 'api=b'], 'up'), /--image given twice for service "api"/);
  });

  it('requires a value for flags that take one', () => {
    assert.throws(() => parseArgs(['--file'], 'up'), /--file requires a path/);
    assert.throws(() => parseArgs(['--file='], 'up'), /--file requires a path/);
    assert.throws(() => parseArgs(['--release'], 'compose'), /--release requires a path/);
    assert.throws(() => parseArgs(['--release='], 'compose'), /--release requires a path/);
    assert.throws(() => parseArgs(['--volume-set'], 'up'), /--volume-set requires a name/);
    assert.throws(() => parseArgs(['--volume-set='], 'up'), /--volume-set requires a name/);
  });

  it('parses --release in both forms and rejects duplicates', () => {
    assert.equal(parseArgs(['render', '--release', 'deploy.json'], 'compose').release, 'deploy.json');
    assert.equal(parseArgs(['render', '--release=deploy.json'], 'compose').release, 'deploy.json');
    assert.throws(() => parseArgs(['render', '--release', 'a.json', '--release', 'b.json'], 'compose'), /--release given twice/);
  });

  it('parses k8s prod render flags and rejects malformed or duplicate values', () => {
    const parsed = parseArgs(
      [
        'render',
        '--prod',
        '--namespace=prod',
        '--secret',
        'app-env',
        '--pvc-size',
        '@website=1Gi',
        '--pvc-size=data=10Gi',
        '--ingress-host',
        'app.example.com',
        '--ingress-host=www.example.com',
        '--ingress-class',
        'nginx',
        '--tls-secret=app-tls',
        '--image-pull-secret',
        'ghcr',
        '--image-pull-secret=dockerhub',
      ],
      'k8s',
    );
    assert.equal(parsed.namespace, 'prod');
    assert.equal(parsed.secret, 'app-env');
    assert.equal(Object.getPrototypeOf(parsed.pvcSizes), null);
    assert.deepEqual({ ...parsed.pvcSizes }, { website: '1Gi', data: '10Gi' });
    assert.deepEqual(parsed.ingressHosts, ['app.example.com', 'www.example.com']);
    assert.equal(parsed.ingressClass, 'nginx');
    assert.equal(parsed.tlsSecret, 'app-tls');
    assert.deepEqual(parsed.imagePullSecrets, ['ghcr', 'dockerhub']);

    assert.throws(() => parseArgs(['render', '--pvc-size', 'bad'], 'k8s'), /--pvc-size expects <volume>=<size>/);
    assert.throws(() => parseArgs(['render', '--pvc-size', 'a=1Gi', '--pvc-size', 'a=2Gi'], 'k8s'), /--pvc-size given twice/);
    assert.throws(() => parseArgs(['render', '--pvc-size', 'MyData=1Gi', '--pvc-size', '@mydata=2Gi'], 'k8s'), /--pvc-size given twice/);
    assert.throws(() => parseArgs(['render', '--namespace', 'a', '--namespace', 'b'], 'k8s'), /--namespace given twice/);
    assert.throws(() => parseArgs(['render', '--ingress-host', 'a.com', '--ingress-host', 'a.com'], 'k8s'), /--ingress-host given twice/);

    const protoSafe = parseArgs(
      ['render', '--prod', '--pvc-size', 'constructor=1Gi', '--pvc-size', '@MyData=2Gi', '--image', 'constructor=example/app:1'],
      'k8s',
    );
    assert.equal(protoSafe.pvcSizes?.constructor, '1Gi');
    assert.equal(protoSafe.pvcSizes?.mydata, '2Gi');
    assert.equal(protoSafe.images?.constructor, 'example/app:1');
  });
});

describe('value flags', () => {
  it('do not take the next flag as their value', () => {
    assert.throws(() => parseArgs(['--namespace', '--prod'], 'up'), /--namespace requires a name/);
    assert.throws(() => parseArgs(['--volume-set', '-d'], 'up'), /--volume-set requires a name/);
    assert.throws(() => parseArgs(['--file', '--prod'], 'up'), /--file requires a path/);
    assert.throws(() => parseArgs(['--drain-ms', '-5'], 'start'), /--drain-ms requires a number/);
    assert.equal(parseArgs(['--namespace=-odd'], 'up').namespace, '-odd');
    assert.equal(parseArgs(['--file', '-'], 'k8s').file, '-');
  });
});
