import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  mountedVolumeSet,
  ownedContainerLiveness,
  ownershipVerdict,
  parseInspectLabels,
  PROJECT_LABEL,
  SERVICE_LABEL,
  isNotFoundError,
  removeOwnedContainer,
  removeOwnedNetwork,
} from '../src/process/ownership.ts';
import { managedVolumeMount } from '../src/config/volumes.ts';
import type { CommandResult, CommandRunner } from '../src/util/exec.ts';

const PROJECT = '/home/dev/myapp';

// A fake docker that records every argv and answers from a scripted list; no daemon is used.
function fakeDocker(outcomes: CommandResult[]): { run: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  let index = 0;

  const run: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    const outcome = outcomes[index];
    index += 1;
    return outcome ?? { code: 0, stdout: '', stderr: '' };
  };

  return { run, calls };
}

function inspected(id: string, labels: Record<string, string> | null, running?: boolean): CommandResult {
  return { code: 0, stdout: `${JSON.stringify({ id, labels, running })}\n`, stderr: '' };
}

const OK: CommandResult = { code: 0, stdout: '', stderr: '' };
const NOT_FOUND: CommandResult = { code: 1, stdout: '', stderr: 'Error: No such container: portler-api' };
const DAEMON_DOWN: CommandResult = {
  code: 1,
  stdout: '',
  stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
};

describe('isNotFoundError', () => {
  it("reads docker's missing-object wording as absent, and never an unreachable docker context", () => {
    for (const [stderr, absent] of [
      ['Error: No such container: portler-api', true],
      ['Error response from daemon: network portler-net not found', true],
      ['Error: No such object: x', true],
      ['Error: network portler-net: unable to find network with name or ID portler-net: network not found', true],
      ['unable to resolve docker endpoint: context "remote": context not found: open /x/meta.json: no such file or directory', false],
      [DAEMON_DOWN.stderr, false],
    ] as const) {
      assert.equal(isNotFoundError(stderr), absent, stderr);
    }
  });
});

describe('removeOwnedContainer', () => {
  it('stops a running container and removes stopped and running ones by IMMUTABLE ID with -v, never by name', async () => {
    // The name can point at a new container between inspect and rm; `docker rm -f <name>` would destroy it.
    const stopped = fakeDocker([inspected('sha256:deadbeef', { [PROJECT_LABEL]: PROJECT }), OK]);
    assert.deepEqual(await removeOwnedContainer('portler-api', PROJECT, stopped.run), { status: 'removed', id: 'sha256:deadbeef' });
    assert.deepEqual(stopped.calls.slice(1), [['docker', 'rm', '-f', '-v', 'sha256:deadbeef']], '-v drops the anonymous volumes with it');

    // The stop fails (daemon hiccup): the removal still runs, so a database gets its clean shutdown when it can.
    const running = fakeDocker([inspected('sha256:live', { [PROJECT_LABEL]: PROJECT }, true), { code: 1, stdout: '', stderr: 'timeout' }, OK]);
    assert.deepEqual(await removeOwnedContainer('portler-api', PROJECT, running.run), { status: 'removed', id: 'sha256:live', running: true });
    assert.deepEqual(running.calls.slice(1), [
      ['docker', 'stop', '-t', '10', 'sha256:live'],
      ['docker', 'rm', '-f', '-v', 'sha256:live'],
    ]);
  });

  it('counts a container that removed itself or lost the rm race as removed or absent, polling by ID', async () => {
    const live = inspected('sha256:live', { [PROJECT_LABEL]: PROJECT }, true);
    const inProgress = { code: 1, stdout: '', stderr: 'Error response from daemon: removal of container sha256:live is already in progress' };
    for (const [label, outcomes, expected] of [
      ['--rm self-removal in progress', [live, OK, inProgress, inspected('sha256:live', { [PROJECT_LABEL]: PROJECT }, false), NOT_FOUND], { status: 'removed', id: 'sha256:live', running: true }],
      ['gone after the stop', [live, OK, NOT_FOUND], { status: 'removed', id: 'sha256:live', running: true }],
      ['rm lost a race', [inspected('sha256:deadbeef', { [PROJECT_LABEL]: PROJECT }), { code: 1, stdout: '', stderr: 'Error response from daemon: No such container: sha256:deadbeef' }], { status: 'absent' }],
    ] as const) {
      const docker = fakeDocker([...outcomes]);
      assert.deepEqual(await removeOwnedContainer('portler-api', PROJECT, docker.run), expected, label);
      assert.equal(docker.calls.length, outcomes.length, `${label}: calls`);
      for (const call of docker.calls.slice(1)) assert.ok(!call.includes('portler-api'), `${label}: ${call.join(' ')} goes by ID`);
    }
  });

  it("leaves another service's container of the same name alone when the services are given", async () => {
    for (const [label, service, status] of [['another service', 'cache', 'foreign'], ['no service label', undefined, 'foreign'], ['this service', 'api', 'removed']] as const) {
      const labels = { [PROJECT_LABEL]: PROJECT, ...(service ? { [SERVICE_LABEL]: service } : {}) };
      const docker = fakeDocker([inspected('sha256:c', labels), OK]);
      assert.equal((await removeOwnedContainer('portler-api', PROJECT, docker.run, ['api'])).status, status, label);
      assert.equal(docker.calls.length, status === 'removed' ? 2 : 1, `${label}: calls`);
    }
  });

  it('runs nothing after the inspect for a foreign, unlabelled, absent, unreachable or unreadable container', async () => {
    for (const [label, outcome, status] of [
      ['foreign', inspected('sha256:other', { [PROJECT_LABEL]: '/someone/else' }), 'foreign'],
      // A container that only holds the name Portler derives must never be force-removed.
      ['unlabelled', inspected('sha256:strangers', null), 'foreign'],
      ['other labels only', inspected('sha256:strangers', { 'com.example.app': 'other' }), 'foreign'],
      ['absent', NOT_FOUND, 'absent'],
      // Read as absent, a failed inspect lets `down` drop the PID entries and leave the container running.
      ['daemon down', DAEMON_DOWN, 'error'],
      ['not json', { code: 0, stdout: 'not json', stderr: '' }, 'error'],
      ['empty output', OK, 'error'],
      ['no id', { code: 0, stdout: '{"labels":{}}', stderr: '' }, 'error'],
    ] as const) {
      const docker = fakeDocker([outcome]);
      const result = await removeOwnedContainer('portler-api', PROJECT, docker.run);
      assert.equal(result.status, status, label);
      if (label === 'daemon down') assert.match(result.status === 'error' ? result.message : '', /docker daemon/i);
      assert.equal(docker.calls.length, 1, `${label}: only the inspect ran`);
    }
  });

  it('surfaces a failing rm as failed (ours, but not removed)', async () => {
    const docker = fakeDocker([
      inspected('sha256:deadbeef', { [PROJECT_LABEL]: PROJECT }),
      { code: 1, stdout: '', stderr: 'permission denied while trying to connect to the Docker daemon socket' },
    ]);

    const outcome = await removeOwnedContainer('portler-api', PROJECT, docker.run);

    assert.equal(outcome.status, 'failed');
    assert.match(outcome.status === 'failed' ? outcome.message : '', /permission denied/);
  });
});

describe('removeOwnedNetwork', () => {
  it('reads network labels from the top level and removes an owned network by id', async () => {
    const docker = fakeDocker([inspected('net123', { [PROJECT_LABEL]: PROJECT }), OK]);

    assert.deepEqual(await removeOwnedNetwork('portler-net', PROJECT, docker.run), { status: 'removed', id: 'net123' });
    const [inspect, remove] = docker.calls;
    assert.deepEqual(inspect!.slice(0, 4), ['docker', 'network', 'inspect', '--format']);
    assert.match(inspect![4]!, /\{\{json \.Labels\}\}/);
    assert.doesNotMatch(inspect![4]!, /\.Config/);
    assert.equal(inspect![5], 'portler-net');
    assert.deepEqual(remove, ['docker', 'network', 'rm', 'net123']);
  });

  it('leaves a foreign network alone', async () => {
    const docker = fakeDocker([inspected('net123', { [PROJECT_LABEL]: '/other' })]);

    assert.deepEqual(await removeOwnedNetwork('portler-net', PROJECT, docker.run), { status: 'foreign' });
    assert.equal(docker.calls.length, 1);
  });
});

describe('parseInspectLabels', () => {
  it('parses a label map, and reads null, empty or malformed output as no labels, which is foreign', () => {
    assert.deepEqual(parseInspectLabels('{"portler.project":"/p","a":"b"}\n'), { 'portler.project': '/p', a: 'b' });
    for (const output of ['null', '', 'not json', '[1,2]']) assert.deepEqual(parseInspectLabels(output), {}, JSON.stringify(output));
    assert.equal(ownershipVerdict(parseInspectLabels('null'), PROJECT), 'foreign');
  });
});

describe('ownedContainerLiveness', () => {
  it("reads the id, labels and running state in ONE inspect and reports this project's running container as running", async () => {
    // Between two calls the container can be replaced under its name: an unchecked id, or a
    // running state that belongs to another container.
    const docker = fakeDocker([inspected('sha256:deadbeef', { [PROJECT_LABEL]: PROJECT, [SERVICE_LABEL]: 'api' }, true)]);
    assert.deepEqual(await ownedContainerLiveness('portler-api', PROJECT, 'api', docker.run), { status: 'running', id: 'sha256:deadbeef' });
    assert.equal(docker.calls.length, 1, 'one inspect, nothing removed');
    const [call] = docker.calls;
    assert.deepEqual(call!.slice(0, 5), ['docker', 'inspect', '--type', 'container', '--format']);
    for (const field of [/\{\{json \.Id\}\}/, /\{\{json \.Config\.Labels\}\}/, /\{\{json \.State\.Running\}\}/]) assert.match(call![5]!, field);
    assert.equal(call![6], 'portler-api');
  });

  it("reports an exited container, a missing one, a stranger's and another service's as gone", async () => {
    for (const outcome of [
      inspected('sha256:deadbeef', { [PROJECT_LABEL]: PROJECT, [SERVICE_LABEL]: 'api' }, false),
      // A container_name moved to another service while the first one runs.
      inspected('sha256:db', { [PROJECT_LABEL]: PROJECT, [SERVICE_LABEL]: 'db' }, true),
      inspected('sha256:unlabelled', { [PROJECT_LABEL]: PROJECT }, true),
      NOT_FOUND,
      inspected('sha256:strangers', null, true),
      inspected('sha256:other', { [PROJECT_LABEL]: '/someone/else' }, true),
    ]) {
      assert.deepEqual(await ownedContainerLiveness('portler-api', PROJECT, 'api', fakeDocker([outcome]).run), { status: 'gone' }, outcome.stdout || outcome.stderr);
    }
  });

  it('does not guess when the daemon cannot be asked', async () => {
    const result = await ownedContainerLiveness('portler-api', PROJECT, 'api', fakeDocker([DAEMON_DOWN]).run);
    assert.equal(result.status, 'error');
  });
});

describe('mountedVolumeSet', () => {
  type Mount = { Type: string; Name?: string; Destination?: string };
  function container(labels: Record<string, string> | null, mounts: Mount[]): CommandResult {
    return { code: 0, stdout: `${JSON.stringify({ labels, mounts })}\n`, stderr: '' };
  }
  function volumes(...labels: Array<Record<string, string> | null>): CommandResult {
    return { code: 0, stdout: labels.map((entry) => JSON.stringify(entry)).join('\n') + '\n', stderr: '' };
  }
  const OURS = { [PROJECT_LABEL]: PROJECT, [SERVICE_LABEL]: 'db' };
  const DATA = { [PROJECT_LABEL]: PROJECT, 'portler.volume': 'data' };
  const LOGS = { [PROJECT_LABEL]: PROJECT, 'portler.volume': 'logs' };
  const EXPECTED = [{ name: 'data', destination: '/data' }];

  it("reads the set from the label of the volume at each @ path, under the name Portler created it with", async () => {
    // `@Data Store` is created as `data-store`; the raw name would match nothing and abstain.
    const expected = [managedVolumeMount('@Data Store:/data/')!];
    assert.deepEqual(expected, [{ name: 'data-store', destination: '/data' }]);
    const docker = fakeDocker([
      container(OURS, [
        { Type: 'volume', Name: 'portler-myapp-x-data-store--branch', Destination: '/data' },
        { Type: 'bind', Destination: '/src' },
        { Type: 'volume', Name: 'scratch', Destination: '/scratch' },
        // The base volume mounted by its full name elsewhere is not the @ volume.
        { Type: 'volume', Name: 'portler-myapp-x-data-store', Destination: '/seed' },
      ]),
      volumes({ [PROJECT_LABEL]: PROJECT, 'portler.volume': 'data-store', 'portler.volume-set': 'branch' }),
    ]);
    assert.deepEqual(await mountedVolumeSet('portler-db', PROJECT, 'db', expected, [PROJECT], docker.run), { status: 'set', set: 'branch' });
    assert.deepEqual(docker.calls.slice(1), [['docker', 'volume', 'inspect', '--format', '{{json .Labels}}', 'portler-myapp-x-data-store--branch']], 'only the volume at the @ path is inspected');
  });

  it("lets only this project's volumes vote, and refuses to guess when another is at the @ path", async () => {
    const at: Mount = { Type: 'volume', Name: 'portler-other-data--branch', Destination: '/data' };
    // Another project's same-named volume at the @ path: neither its set nor "base" is a safe answer.
    const foreign = fakeDocker([container(OURS, [at]), volumes({ [PROJECT_LABEL]: '/elsewhere', 'portler.volume': 'data', 'portler.volume-set': 'branch' })]);
    const foreignResult = await mountedVolumeSet('portler-db', PROJECT, 'db', EXPECTED, [PROJECT], foreign.run);
    assert.equal(foreignResult.status, 'unknown');
    assert.match(foreignResult.status === 'unknown' ? foreignResult.reason : '', /the volume at \/data \(portler-other-data--branch\) is not this project's @data volume/);
    const unowned = fakeDocker([container(OURS, [at]), volumes({ 'portler.volume': 'data', 'portler.volume-set': 'branch' })]);
    assert.equal((await mountedVolumeSet('portler-db', PROJECT, 'db', EXPECTED, [PROJECT], unowned.run)).status, 'unknown');
    // A named production stack labels its volumes with the name, which the caller passes.
    const named = fakeDocker([container(OURS, [at]), volumes({ [PROJECT_LABEL]: 'shop', 'portler.volume': 'data', 'portler.volume-set': 'branch' })]);
    assert.deepEqual(await mountedVolumeSet('portler-db', PROJECT, 'db', EXPECTED, [PROJECT, 'shop'], named.run), { status: 'set', set: 'branch' });
    // Another service's container under the name: its set is not this service's.
    const otherService = await mountedVolumeSet('portler-db', PROJECT, 'db', EXPECTED, [PROJECT], fakeDocker([container({ ...OURS, [SERVICE_LABEL]: 'worker' }, [at])]).run);
    assert.equal(otherService.status === 'unknown' ? otherService.reason : otherService.status, "the container under its name is another service's");
  });

  it("reports the base volumes as '', abstains when nothing is mounted at an @ path, and refuses a different volume there", async () => {
    const at = (name: string): Mount => ({ Type: 'volume', Name: name, Destination: '/data' });
    assert.deepEqual(
      await mountedVolumeSet('portler-db', PROJECT, 'db', EXPECTED, [PROJECT], fakeDocker([container(OURS, [at('base')]), volumes(DATA)]).run),
      { status: 'set', set: '' },
    );
    assert.deepEqual(
      await mountedVolumeSet('portler-db', PROJECT, 'db', EXPECTED, [PROJECT], fakeDocker([container(OURS, [{ Type: 'bind', Destination: '/data' }])]).run),
      { status: 'none' },
    );
    // A volume only at some other path that is not this project's @data says nothing about the set.
    assert.deepEqual(
      await mountedVolumeSet(
        'portler-db',
        PROJECT,
        'db',
        EXPECTED,
        [PROJECT],
        fakeDocker([container(OURS, [{ Type: 'volume', Name: 'v', Destination: '/other' }]), volumes(null)]).run,
      ),
      { status: 'none' },
    );
    // A different volume at the @ path holds data Portler cannot name, so restart asks for --volume-set.
    assert.equal(
      (await mountedVolumeSet('portler-db', PROJECT, 'db', EXPECTED, [PROJECT], fakeDocker([container(OURS, [at('v')]), volumes({ ...LOGS, 'portler.volume-set': 'x' })]).run)).status,
      'unknown',
    );
    assert.equal(
      (await mountedVolumeSet('portler-db', PROJECT, 'db', EXPECTED, [PROJECT], fakeDocker([container(OURS, [at('scratch')]), volumes({ other: 'x' })]).run)).status,
      'unknown',
    );
    assert.equal(
      (await mountedVolumeSet('portler-db', PROJECT, 'db', EXPECTED, [PROJECT], fakeDocker([container(OURS, [at('scratch')]), volumes(null)]).run)).status,
      'unknown',
    );
  });

  it("refuses to guess when the config moved an @ path and the container still mounts that volume elsewhere", async () => {
    // The container started with `@data:/old` on branch; the config now says `@data:/new`.
    const moved = [{ name: 'data', destination: '/new' }];
    const branchAtOld = fakeDocker([
      container(OURS, [{ Type: 'volume', Name: 'portler-myapp-x-data--branch', Destination: '/old' }]),
      volumes({ ...DATA, 'portler.volume-set': 'branch' }),
    ]);
    const result = await mountedVolumeSet('portler-db', PROJECT, 'db', moved, [PROJECT], branchAtOld.run);
    assert.equal(result.status, 'unknown');
    assert.match(
      result.status === 'unknown' ? result.reason : '',
      /this project's @data volume \(portler-myapp-x-data--branch\) is mounted at \/old, not at \/new where the config now puts it/,
    );
    // Moved on the base set: still not something to fall back to quietly.
    const baseAtOld = fakeDocker([container(OURS, [{ Type: 'volume', Name: 'portler-myapp-x-data', Destination: '/old' }]), volumes(DATA)]);
    assert.equal((await mountedVolumeSet('portler-db', PROJECT, 'db', moved, [PROJECT], baseAtOld.run)).status, 'unknown');
    // A bind mount now at the @ path does not hide the managed volume found elsewhere.
    const bindAtNew = fakeDocker([
      container(OURS, [
        { Type: 'bind', Destination: '/new' },
        { Type: 'volume', Name: 'portler-myapp-x-data--branch', Destination: '/old' },
      ]),
      volumes({ ...DATA, 'portler.volume-set': 'branch' }),
    ]);
    assert.equal((await mountedVolumeSet('portler-db', PROJECT, 'db', moved, [PROJECT], bindAtNew.run)).status, 'unknown');
    // One entry still matches at its path, the other moved: unknown, not the first entry's set.
    const two = [{ name: 'data', destination: '/data' }, { name: 'logs', destination: '/logs' }];
    const oneMoved = fakeDocker([
      container(OURS, [
        { Type: 'volume', Name: 'portler-myapp-x-data--branch', Destination: '/data' },
        { Type: 'volume', Name: 'portler-myapp-x-logs--branch', Destination: '/var/log/app' },
      ]),
      volumes({ ...DATA, 'portler.volume-set': 'branch' }),
      volumes({ ...LOGS, 'portler.volume-set': 'branch' }),
    ]);
    assert.equal((await mountedVolumeSet('portler-db', PROJECT, 'db', two, [PROJECT], oneMoved.run)).status, 'unknown');
    // Another project's volume of that name elsewhere is not this service's moved volume.
    const foreignElsewhere = fakeDocker([
      container(OURS, [{ Type: 'volume', Name: 'portler-other-data', Destination: '/old' }]),
      volumes({ [PROJECT_LABEL]: '/elsewhere', 'portler.volume': 'data' }),
    ]);
    assert.deepEqual(await mountedVolumeSet('portler-db', PROJECT, 'db', moved, [PROJECT], foreignElsewhere.run), { status: 'none' });
    // A failed inspect of the other mounts is not read as "nothing moved".
    const unreadable = fakeDocker([container(OURS, [{ Type: 'volume', Name: 'v', Destination: '/old' }]), DAEMON_DOWN]);
    assert.equal((await mountedVolumeSet('portler-db', PROJECT, 'db', moved, [PROJECT], unreadable.run)).status, 'unknown');
  });

  it('does not guess when the container is gone, a stranger, unreadable, or its @ volumes are on two sets', async () => {
    const two = [{ name: 'data', destination: '/data' }, { name: 'logs', destination: '/logs' }];
    const both: Mount[] = [
      { Type: 'volume', Name: 'a', Destination: '/data' },
      { Type: 'volume', Name: 'b', Destination: '/logs' },
    ];
    const cases: Array<[CommandResult[], ReadonlyArray<{ name: string; destination: string }>]> = [
      [[NOT_FOUND], EXPECTED],
      [[DAEMON_DOWN], EXPECTED],
      [[container({ [PROJECT_LABEL]: '/someone/else' }, [{ Type: 'volume', Name: 'v', Destination: '/data' }])], EXPECTED],
      [[container(OURS, [{ Type: 'volume', Name: 'a', Destination: '/data' }]), DAEMON_DOWN], EXPECTED],
      [[container(OURS, both), volumes(DATA, { ...LOGS, 'portler.volume-set': 'branch' })], two],
      [[container(OURS, both), volumes(DATA)], two],
    ];
    for (const [outcomes, expected] of cases) {
      const result = await mountedVolumeSet('portler-db', PROJECT, 'db', expected, [PROJECT], fakeDocker(outcomes).run);
      assert.equal(result.status, 'unknown', JSON.stringify(outcomes));
    }
  });
});
