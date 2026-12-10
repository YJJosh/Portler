import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseArgs } from '../src/cli/args.ts';

describe('parseArgs', () => {
  it('parses the common flags, --file in every form, and "logs -f" as --follow', () => {
    const args = parseArgs(['-d', '--force', '-f', 'other.yml', 'api'], 'up');
    assert.deepEqual([args.detach, args.force, args.file, args.follow, args.positionals], [true, true, 'other.yml', false, ['api']]);
    assert.equal(parseArgs(['--file', 'other.yml'], 'up').file, 'other.yml');
    assert.equal(parseArgs(['--file=other.yml'], 'up').file, 'other.yml');
    assert.deepEqual([parseArgs(['k8s'], 'down').volumes, parseArgs(['k8s', '--volumes'], 'down').volumes], [false, true]);

    const logs = parseArgs(['-f', 'api'], 'logs');
    assert.deepEqual([logs.follow, logs.file, logs.positionals], [true, undefined, ['api']]);
    assert.equal(parseArgs(['--follow'], 'logs').follow, true);
    assert.equal(parseArgs(['--file', 'x.yml'], 'logs').file, 'x.yml');
    assert.equal(parseArgs(['--tail', '20'], 'logs').tail, 20);
    assert.equal(parseArgs(['--tail=0'], 'logs').tail, 0);

    assert.deepEqual(parseArgs(['--', '--not-a-flag'], 'up').positionals, ['--not-a-flag']);
    const run = parseArgs(['api', '--', 'psql', '--prod'], 'run');
    assert.deepEqual([run.passthrough, run.prod], [['psql', '--prod'], undefined], 'a flag after -- belongs to the command');
  });

  it('rejects unknown flags and missing values, and never takes the next flag as a value', () => {
    assert.throws(() => parseArgs(['--detatch'], 'up'), /unknown flag "--detatch".*did you mean "--detach"\?/s);
    assert.throws(() => parseArgs(['-x'], 'up'), /unknown flag "-x"/);
    assert.throws(() => parseArgs(['--nope=1'], 'up'), /unknown flag "--nope"/);

    const missing: Array<[string[], string, RegExp]> = [
      [['--file'], 'up', /--file requires a path/],
      [['--file='], 'up', /--file requires a path/],
      [['--release'], 'compose', /--release requires a path/],
      [['--release='], 'compose', /--release requires a path/],
      [['--volume-set'], 'up', /--volume-set requires a name/],
      [['--volume-set='], 'up', /--volume-set requires a name/],
      [['--namespace', '--prod'], 'up', /--namespace requires a name/],
      [['--volume-set', '-d'], 'up', /--volume-set requires a name/],
      [['--file', '--prod'], 'up', /--file requires a path/],
      [['--drain-ms', '-5'], 'start', /--drain-ms requires a number/],
      [['--tail'], 'logs', /--tail requires a number/],
      [['--tail=-1'], 'logs', /--tail requires a number/],
      [['--tail', 'all'], 'logs', /--tail requires a number/],
    ];
    for (const [argv, command, error] of missing) assert.throws(() => parseArgs(argv, command), error, argv.join(' '));
    assert.equal(parseArgs(['--namespace=-odd'], 'up').namespace, '-odd');
    assert.equal(parseArgs(['--file', '-'], 'k8s').file, '-');
  });

  it('parses --image and --release in both forms, and rejects malformed or repeated values', () => {
    const args = parseArgs(['--image', 'api=ghcr.io/org/api@sha256:abc', '--image=web=org/web:1.2.3', 'docker'], 'up');
    assert.equal(Object.getPrototypeOf(args.images), null);
    assert.deepEqual({ ...args.images }, { api: 'ghcr.io/org/api@sha256:abc', web: 'org/web:1.2.3' });
    assert.deepEqual(args.positionals, ['docker']);
    assert.equal(parseArgs([], 'up').images, undefined);
    assert.equal(parseArgs(['render', '--release', 'deploy.json'], 'compose').release, 'deploy.json');
    assert.equal(parseArgs(['render', '--release=deploy.json'], 'compose').release, 'deploy.json');

    const invalid: Array<[string[], RegExp]> = [
      [['--image'], /--image requires <service>=<image>/],
      [['--image='], /--image requires <service>=<image>/],
      [['--image', 'api'], /--image expects <service>=<image>, got "api"/],
      [['--image', '=img'], /got "=img"/],
      [['--image', 'api='], /got "api="/],
      [['--image', 'api=img one'], /must not contain whitespace/],
      [['--image', 'api=a', '--image', 'api=b'], /--image given twice for service "api"/],
    ];
    for (const [argv, error] of invalid) assert.throws(() => parseArgs(argv, 'up'), error, argv.join(' '));
    assert.throws(() => parseArgs(['render', '--release', 'a.json', '--release', 'b.json'], 'compose'), /--release given twice/);
  });

  it('parses k8s prod render flags and rejects malformed or duplicate values', () => {
    const parsed = parseArgs(
      ['render', '--prod', '--namespace=prod', '--secret', 'app-env', '--pvc-size', '@website=1Gi', '--pvc-size=data=10Gi',
        '--ingress-host', 'app.example.com', '--ingress-host=www.example.com', '--ingress-class', 'nginx', '--tls-secret=app-tls',
        '--image-pull-secret', 'ghcr', '--image-pull-secret=dockerhub'],
      'k8s',
    );
    assert.equal(Object.getPrototypeOf(parsed.pvcSizes), null);
    assert.deepEqual(
      [parsed.namespace, parsed.secret, { ...parsed.pvcSizes }, parsed.ingressHosts, parsed.ingressClass, parsed.tlsSecret, parsed.imagePullSecrets],
      ['prod', 'app-env', { website: '1Gi', data: '10Gi' }, ['app.example.com', 'www.example.com'], 'nginx', 'app-tls', ['ghcr', 'dockerhub']],
    );

    const invalid: Array<[string[], RegExp]> = [
      [['--pvc-size', 'bad'], /--pvc-size expects <volume>=<size>/],
      [['--pvc-size', 'a=1Gi', '--pvc-size', 'a=2Gi'], /--pvc-size given twice/],
      [['--pvc-size', 'MyData=1Gi', '--pvc-size', '@mydata=2Gi'], /--pvc-size given twice/],
      [['--namespace', 'a', '--namespace', 'b'], /--namespace given twice/],
      [['--ingress-host', 'a.com', '--ingress-host', 'a.com'], /--ingress-host given twice/],
    ];
    for (const [argv, error] of invalid) assert.throws(() => parseArgs(['render', ...argv], 'k8s'), error, argv.join(' '));

    const protoSafe = parseArgs(['render', '--prod', '--pvc-size', 'constructor=1Gi', '--pvc-size', '@MyData=2Gi', '--image', 'constructor=example/app:1'], 'k8s');
    assert.deepEqual([protoSafe.pvcSizes?.constructor, protoSafe.pvcSizes?.mydata, protoSafe.images?.constructor], ['1Gi', '2Gi', 'example/app:1']);
  });
});
