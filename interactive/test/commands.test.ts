import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  describeStep,
  planRetry,
  isBlocked,
  planDown,
  planLogs,
  planRemoveVolume,
  planRestart,
  planUp,
  setNameProblem,
  shareTargetProblem,
  type Outcome,
  type Plan,
} from '../src/commands.ts';
import type { Project } from '../src/data.ts';
import { GONE, HOME, OLD, SHOP, TODO, VOLUMES, project, running, service, volume } from './fixtures.ts';

function plan(outcome: Outcome): Plan {
  assert.ok(!isBlocked(outcome), isBlocked(outcome) ? outcome.blocked : '');
  return outcome as Plan;
}

function args(outcome: Outcome): string[][] {
  return plan(outcome).steps.map((step) => step.args);
}

const keep = { services: [], volumeSet: undefined, share: undefined };

describe('up', () => {
  it('starts another service of a running stack in the mode the stack was started in, and never guesses it', () => {
    const container = { mode: 'docker' as const, container: 'c' };
    const stack = (...services: Project['services']): Project => project('box', { status: 'running', services: [...services, service('worker')] });
    assert.deepEqual(args(planUp(stack(running('web', { ...container, runMode: 'docker' })), keep)), [['restart', 'docker', 'worker']]);
    assert.deepEqual(args(planUp(stack(running('db', container)), keep)), [['restart', 'worker']], 'a container of a plain up');
    for (const unclear of [stack(running('web', { ...container, runMode: null })), stack(running('web', { ...container, runMode: 'docker' }), running('api'))]) {
      const outcome = planUp(unclear, keep);
      assert.ok(isBlocked(outcome) && /cannot tell whether box was started with "portler up docker"/.test(outcome.blocked));
    }
  });

  it('starts a stopped project with up -d and the picked services, volume set and share, in its folder', () => {
    const outcome = planUp(OLD, { services: ['app'], volumeSet: 'feature-x', share: 'tailscale' });
    assert.deepEqual(args(outcome), [['up', '-d', 'app', '--volume-set', 'feature-x', '--share', 'tailscale']]);
    assert.equal(plan(outcome).steps[0]!.cwd, OLD.dir);
    assert.equal(plan(outcome).confirm, undefined);
  });

  it('leaves the base set and an unshared stack to plain up -d', () => {
    assert.deepEqual(args(planUp(OLD, { services: [], volumeSet: null, share: null })), [['up', '-d']]);
  });

  it('starts the stopped services of a running stack with restart, which keeps its flags', () => {
    assert.deepEqual(args(planUp(SHOP, keep)), [['restart', 'worker']]);
  });

  it('starts again only what ran, when a partly running stack gets a share and nothing was picked', () => {
    assert.deepEqual(args(planUp(SHOP, { services: [], volumeSet: undefined, share: 'tailscale' })), [['down'], ['up', '-d', 'web', '--share', 'tailscale']]);
  });

  it('says so when everything picked runs already', () => {
    const outcome = planUp(TODO, { services: ['api'], volumeSet: undefined, share: undefined }, VOLUMES.volumes);
    assert.ok(isBlocked(outcome));
    assert.match(outcome.blocked, /api runs already/);
  });

  it('asks before it stops a running stack to start it with another volume set', () => {
    const outcome = plan(planUp(TODO, { services: [], volumeSet: 'baseline', share: undefined }, VOLUMES.volumes));
    assert.deepEqual(outcome.steps.map((step) => step.args), [['down'], ['up', '-d', '--volume-set', 'baseline', '--share', 'tailscale']]);
    assert.match(outcome.confirm!, /Stop todo and start it again with volume set baseline/);
  });

  it('asks before it stops a shared stack to run it unshared, on the volume set it runs with', () => {
    const outcome = plan(planUp(TODO, { services: [], volumeSet: undefined, share: null }, VOLUMES.volumes));
    assert.deepEqual(outcome.steps.map((step) => step.args), [['down'], ['up', '-d', '--volume-set', 'work-123']]);
    assert.match(outcome.confirm!, /no share/);
  });

  it('keeps the volume set the stack runs with when only the share changes', () => {
    const outcome = plan(planUp(TODO, { services: [], volumeSet: 'work-123', share: 'tailscale-dns' }, VOLUMES.volumes));
    assert.deepEqual(outcome.steps[1]!.args, ['up', '-d', '--volume-set', 'work-123', '--share', 'tailscale-dns']);
    assert.doesNotMatch(outcome.confirm!, /volume set/);
  });

  it('refuses a project whose folder is gone', () => {
    const outcome = planUp(GONE, keep);
    assert.ok(isBlocked(outcome));
    assert.match(outcome.blocked, /folder is gone/);
  });
});

describe('what the project records', () => {
  it('refuses a recorded service name that could be read as a flag', () => {
    const odd = project('odd', { status: 'running', services: [running('web'), running('--force')] });
    for (const outcome of [planDown(odd, ['--force']), planUp(odd, keep), planRestart(odd), planLogs(odd)]) {
      assert.ok(isBlocked(outcome));
      assert.match(outcome.blocked, /"--force" that Portler does not accept/);
    }
  });

  it('runs every command without the PORTLER_SHARE and PORTLER_VOLUME_SET of the shell that opened the app', () => {
    const env = { PORTLER_SHARE: 'tailscale', PORTLER_VOLUME_SET: 'demo' };
    const cleared = { PORTLER_VOLUME_SET: '', PORTLER_SHARE: '' };
    const step = plan(planUp(OLD, { services: [], volumeSet: null, share: null }, [], env)).steps[0]!;
    assert.deepEqual(step, { cwd: OLD.dir, args: ['up', '-d'], env: cleared });
    assert.equal(describeStep(step, HOME), 'cd ~/dev/old-app && PORTLER_VOLUME_SET= PORTLER_SHARE= portler up -d');
    for (const outcome of [planDown(TODO, [], env), planRestart(TODO, [], env), planLogs(TODO, undefined, env)]) assert.deepEqual(plan(outcome).steps[0]!.env, cleared);
    assert.deepEqual(plan(planUp(OLD, { services: [], volumeSet: null, share: null }, [], {})).steps[0], { cwd: OLD.dir, args: ['up', '-d'] });
  });

  it('starts again what ran and what is picked, and keeps --image pins', () => {
    const stack = project('pin', {
      status: 'running',
      services: [running('db', { mode: 'docker', container: 'pin-db', image: 'ghcr.io/x/db@sha256:1' }), running('web'), service('worker'), service('cron')],
    });
    assert.deepEqual(args(planUp(stack, { services: ['worker'], volumeSet: undefined, share: 'tailscale' }, [], {}))[1], [
      'up', '-d', 'db', 'web', 'worker', '--image', 'db=ghcr.io/x/db@sha256:1', '--share', 'tailscale',
    ]);
  });

  it('names the picked set when it starts the stopped services of a running stack', () => {
    const stack = project('mix', { status: 'running', services: [running('web'), service('db')] });
    assert.deepEqual(args(planUp(stack, { services: ['db'], volumeSet: 'green', share: undefined }, [], {})), [['restart', 'db', '--volume-set', 'green']]);
  });

  it('leaves the proxy of a proxy: block to up and restart', () => {
    const stack = project('site', { status: 'running', projectUrl: 'http://localhost:51999', services: [running('web'), running('proxy'), service('api')] });
    assert.deepEqual(args(planUp(stack, { services: [], volumeSet: undefined, share: 'tailscale' }, [], {})), [['down'], ['up', '-d', 'web', '--share', 'tailscale']]);
    assert.deepEqual(args(planUp(stack, keep, [], {})), [['restart', 'api']]);
  });

  it('passes the portler.yml up last read when it is another file', () => {
    const other = project('alt', { config: { file: `${HOME}/dev/alt/deploy/portler.yml`, error: null }, services: [service('web')] });
    assert.deepEqual(args(planUp(other, keep, [], {})), [['up', '-d', '--file', `${HOME}/dev/alt/deploy/portler.yml`]]);
    assert.deepEqual(args(planLogs(other)), [['logs', '--follow', '--tail', '100', '--file', `${HOME}/dev/alt/deploy/portler.yml`]]);
  });

  it('keeps --prod across down and up, and refuses a share for it', () => {
    const prod = project('p', { status: 'running', services: [running('db', { prod: true, mode: 'docker', container: 'p-db' }), running('api', { prod: true })] });
    const volumes = [volume('portler-p-x-data', 'data', { users: [{ container: 'p-db', state: 'running', project: prod.dir, service: 'db' }] })];
    assert.deepEqual(args(planUp(prod, { services: [], volumeSet: 'x', share: undefined }, volumes, {})), [['down'], ['up', '-d', '--prod', '--volume-set', 'x']]);
    assert.ok(isBlocked(planUp(prod, { services: [], volumeSet: undefined, share: 'tailscale' }, volumes, {})));
  });

  it('stops a Kubernetes stack with down k8s and leaves relaunching it to the CLI', () => {
    const k8s = project('k', { status: 'running', services: [running('web', { mode: 'k8s' })] });
    assert.deepEqual(args(planDown(k8s)), [['down', 'k8s']]);
    assert.match((planUp(k8s, { services: [], volumeSet: undefined, share: 'tailscale' }) as { blocked: string }).blocked, /Kubernetes/);
    assert.ok(isBlocked(planRestart(k8s)));
  });

  it('refuses to relaunch services on different volume sets without a picked set', () => {
    const stack = project('two', { status: 'running', services: [running('a', { mode: 'docker', container: 'c-a' }), running('b', { mode: 'docker', container: 'c-b' }), running('web')] });
    const user = (container: string) => [{ container, state: 'running', project: stack.dir, service: null }];
    const volumes = [
      volume('portler-two-x-a--red', 'a', { volumeSet: 'red', users: user('c-a') }),
      volume('portler-two-x-b--green', 'b', { volumeSet: 'green', users: user('c-b') }),
    ];
    assert.match((planUp(stack, { services: [], volumeSet: undefined, share: 'tailscale' }, volumes, {}) as { blocked: string }).blocked, /different volume sets/);
  });

  it('starts the stopped services of a stack on a set on that set, as restart only replays recorded ones', () => {
    const stack = project('setx', { status: 'running', services: [running('db', { mode: 'docker', container: 'setx-db' }), service('cache', { mode: 'docker' }), service('web')] });
    const volumes = [volume('portler-setx-x-dbdata--foo', 'dbdata', { users: [{ container: 'setx-db', state: 'running', project: stack.dir, service: 'db' }] })];
    const outcome = plan(planUp(stack, keep, volumes, {}));
    assert.deepEqual(outcome.steps.map((step) => step.args), [['restart', 'cache', 'web', '--volume-set', 'foo']]);
    assert.equal(outcome.up, true);
  });

  it('stops and starts again, after asking, when services on different sets get one picked set', () => {
    const stack = project('two', { status: 'running', services: [running('a', { mode: 'docker', container: 'c-a' }), running('b', { mode: 'docker', container: 'c-b' }), running('web')] });
    const user = (container: string) => [{ container, state: 'running', project: stack.dir, service: null }];
    const volumes = [
      volume('portler-two-x-a--red', 'a', { volumeSet: 'red', users: user('c-a') }),
      volume('portler-two-x-b--green', 'b', { volumeSet: 'green', users: user('c-b') }),
    ];
    const outcome = plan(planUp(stack, { services: [], volumeSet: 'red', share: undefined }, volumes, {}));
    assert.deepEqual(outcome.steps.map((step) => step.args), [['down'], ['up', '-d', '--volume-set', 'red']]);
    assert.match(outcome.confirm!, /volume set red/);
    assert.deepEqual(outcome.again, { services: [], volumeSet: 'red', share: null, pins: [] });
  });

  it('says a picked set changes nothing when every service runs and none mounts a set volume', () => {
    const stack = project('plain', { status: 'running', services: [running('web'), running('api')] });
    const outcome = planUp(stack, { services: [], volumeSet: 'bar', share: undefined }, [], {});
    assert.ok(isBlocked(outcome));
    assert.match(outcome.blocked, /they run already and mount no volume of a set, so the set changes nothing/);
  });

  it('stops and starts again unshared when services run with different shares and off is picked', () => {
    const stack = project('sh', { status: 'running', services: [running('a', { share: 'tailscale' }), running('b', { share: 'tailscale-dns' })] });
    assert.deepEqual(args(planUp(stack, { services: [], volumeSet: undefined, share: null }, [], {})), [['down'], ['up', '-d']]);
  });

  it('restarts a stopped service as ps --all prints it (no record, no set) without stopping the stack', () => {
    const stack = project('plain2', { status: 'running', services: [running('web'), service('db', { mode: 'docker' })] });
    assert.deepEqual(args(planUp(stack, { services: [], volumeSet: null, share: undefined }, [], {})), [['restart', 'db']]);
  });

  it('leaves a dead service recorded on a set to portler down when the stack runs on base, as restart would replay the set', () => {
    const stack = project('blue', { status: 'running', services: [running('web'), service('db', { mode: 'docker', status: 'dead', volumeSet: 'blue' }), service('worker')] });
    for (const choice of [{ services: [], volumeSet: null, share: undefined }, { services: ['worker'], volumeSet: null, share: undefined }]) {
      assert.match((planUp(stack, choice, [], {}) as { blocked: string }).blocked, /db died on volume set blue.*portler down first/);
    }
    const base = project('blue2', { status: 'running', services: [running('web', { mode: 'docker', container: 'b-web' }), running('api'), service('db', { mode: 'docker', status: 'dead', volumeSet: 'blue' })] });
    const volumes = [volume('portler-blue2-x-web', 'web', { users: [{ container: 'b-web', state: 'running', project: base.dir, service: 'web' }] })];
    assert.ok(isBlocked(planUp(base, keep, volumes, {})));
  });

  it('does not stop a stack with dead services for a new set or share, as their records would be lost', () => {
    const stack = project('dd', { status: 'running', services: [running('worker'), service('app', { status: 'dead', prod: true })] });
    assert.match((planUp(stack, { services: [], volumeSet: undefined, share: 'tailscale' }, [], {}) as { blocked: string }).blocked, /app died; u with nothing new picked/);
    assert.deepEqual(args(planUp(stack, keep, [], {})), [['restart', 'app']]);
  });

  it('keeps the pins of what it starts, and only those', () => {
    const stack = project('pin2', { status: 'running', services: [running('a', { image: 'a@1', share: 'tailscale' }), running('b', { image: 'b@1', share: 'tailscale' }), service('c')] });
    const outcome = plan(planUp(stack, { services: [], volumeSet: undefined, share: null }, [], {}));
    assert.deepEqual(outcome.steps[1]!.args, ['up', '-d', 'a', 'b', '--image', 'a=a@1', '--image', 'b=b@1']);
    assert.deepEqual(outcome.again, { services: ['a', 'b'], volumeSet: undefined, share: null, pins: ['--image', 'a=a@1', '--image', 'b=b@1'] });
  });

  it('retries a failed relaunch with the same steps, whatever still runs, and lets the picks change it', () => {
    const relaunch = { services: ['a', 'b'], volumeSet: 'x', share: null, pins: ['--prod', '--image', 'a=a@1', '--image', 'b=b@1'] };
    const half = project('half', { status: 'running', services: [running('a', { prod: true }), service('b'), service('c')] });
    const retry = plan(planRetry(half, relaunch, { services: ['a', 'b'], volumeSet: 'x', share: null }, {}));
    assert.deepEqual(retry.steps.map((step) => step.args), [['down'], ['up', '-d', 'a', 'b', '--prod', '--image', 'a=a@1', '--image', 'b=b@1', '--volume-set', 'x']]);
    assert.match(retry.confirm!, /last start of half failed/);
    assert.deepEqual(args(planRetry(half, relaunch, { services: ['a'], volumeSet: 'y', share: null }, {}))[1], ['up', '-d', 'a', '--prod', '--image', 'a=a@1', '--volume-set', 'y']);
    assert.match((planRetry(half, relaunch, { services: ['a', 'b'], volumeSet: 'x', share: 'tailscale' }, {}) as { blocked: string }).blocked, /--prod, which takes no --share/);
  });

  it('names --prod for r too, and refuses a stack that runs only partly with --prod', () => {
    const stack = project('pr2', { status: 'running', services: [running('web', { prod: true }), service('worker')] });
    assert.deepEqual(args(planRestart(stack, ['web'], {})), [['restart', 'web', '--prod']]);
    const mixed = project('pr3', { status: 'running', services: [running('web', { prod: true }), running('api'), service('worker')] });
    assert.match((planRestart(mixed, [], {}) as { blocked: string }).blocked, /some services with --prod/);
    assert.ok(isBlocked(planUp(mixed, keep, [], {})));
  });

  it('starts a stack whose services all died with restart, which replays how they ran', () => {
    const crashed = project('crash', { services: [service('db', { status: 'dead', prod: true, image: 'pg@1', mode: 'docker', volumeSet: 'blue' }), service('api', { status: 'dead', prod: true })] });
    assert.deepEqual(args(planUp(crashed, keep, [], {})), [['restart', '--prod']]);
    assert.deepEqual(args(planRestart(crashed, [], {})), [['restart', '--prod']]);
    assert.match((planUp(crashed, { services: [], volumeSet: 'green', share: undefined }, [], {}) as { blocked: string }).blocked, /died; backspace clears the picks/);
  });

  it('does not relaunch a stack that runs only in containers with new settings', () => {
    const boxed = project('boxed', { status: 'running', services: [running('db', { mode: 'docker', container: 'b-db' }), running('cache', { mode: 'docker', container: 'b-c' })] });
    assert.match((planUp(boxed, { services: [], volumeSet: undefined, share: 'tailscale' }, [], {}) as { blocked: string }).blocked, /only in containers; .* portler up docker -d/);
    const proxied = project('boxed2', { status: 'running', projectUrl: 'http://localhost:51990', services: [running('db', { mode: 'docker', container: 'b2-db' }), running('proxy')] });
    assert.match((planUp(proxied, { services: [], volumeSet: undefined, share: 'tailscale' }, [], {}) as { blocked: string }).blocked, /only in containers/);
    const k8s = project('k2', { services: [service('web', { status: 'dead', mode: 'k8s' })] });
    assert.match((planUp(k8s, keep, [], {}) as { blocked: string }).blocked, /Kubernetes/);
  });

  it('leaves the proxy out of --prod, as Portler records none for it', () => {
    const site = project('ps', { status: 'running', projectUrl: 'http://localhost:51980', services: [running('web', { prod: true }), running('proxy'), service('worker')] });
    assert.deepEqual(args(planUp(site, keep, [], {})), [['restart', 'worker', '--prod']]);
    assert.deepEqual(args(planRestart(site, [], {})), [['restart', '--prod']]);
  });

  it('does not take a proxy-only stack for a containers-only one', () => {
    const site = project('px', { status: 'running', projectUrl: 'http://localhost:51970', services: [service('web', { status: 'dead' }), running('proxy')] });
    assert.doesNotMatch((planUp(site, { services: [], volumeSet: undefined, share: 'tailscale' }, [], {}) as { blocked: string }).blocked, /only in containers/);
  });

  it('starts the whole stack when only the proxy ran, and takes a dead proxy as no dead service', () => {
    const site = project('po', { status: 'running', projectUrl: 'http://localhost:51960', services: [service('web'), running('proxy')] });
    const outcome = plan(planUp(site, { services: [], volumeSet: undefined, share: 'tailscale' }, [], {}));
    assert.deepEqual(outcome.steps.map((step) => step.args), [['down'], ['up', '-d', '--share', 'tailscale']]);
    assert.deepEqual(outcome.again!.services, []);
    const deadProxy = project('dp', { status: 'running', projectUrl: 'http://localhost:51950', services: [running('web'), service('proxy', { status: 'dead' })] });
    assert.deepEqual(args(planUp(deadProxy, { services: [], volumeSet: undefined, share: 'tailscale' }, [], {})), [['down'], ['up', '-d', '--share', 'tailscale']]);
  });

  it('refuses u on a crashed stack that ran partly with --prod, as r does', () => {
    const mixed = project('mx', { services: [service('a', { status: 'dead', prod: true }), service('b', { status: 'dead' })] });
    assert.match((planUp(mixed, keep, [], {}) as { blocked: string }).blocked, /some services with --prod/);
  });

  it('keeps --no-setup when it starts a stack again or adds a service to it', () => {
    const stack = project('ns', { status: 'running', projectUrl: 'http://localhost:51950', services: [running('web', { setup: false }), running('proxy', { setup: true }), service('worker')] });
    const again = plan(planUp(stack, { ...keep, share: 'tailscale' }, [], {}));
    assert.deepEqual(again.steps.map((step) => step.args), [['down'], ['up', '-d', 'web', '--no-setup', '--share', 'tailscale']]);
    assert.deepEqual(args(planRetry(stack, again.again!, { ...keep, share: null }, {}))[1], ['up', '-d', '--no-setup']);
    assert.deepEqual(args(planUp(stack, keep, [], {})), [['restart', 'worker', '--no-setup']]);
    const mixed = (...rest: Project['services']): Project => project('nm', { status: 'running', services: [running('web', { setup: false }), running('api', { setup: true }), ...rest] });
    for (const outcome of [planUp(mixed(), { ...keep, share: 'tailscale' }, [], {}), planUp(mixed(service('worker')), keep, [], {})]) {
      assert.match((outcome as { blocked: string }).blocked, /some services with --no-setup/);
    }
    assert.deepEqual(args(planUp(mixed(service('db', { status: 'dead', setup: true })), keep, [], {})), [['restart', 'db']], 'Portler replays the record');
  });

  it('leaves a service without a record to u beside running ones, which names the mode, set and --prod', () => {
    const boxed = project('cp', { status: 'running', services: [running('web', { mode: 'docker', runMode: 'docker', container: 'c' }), service('worker')] });
    assert.equal((planRestart(boxed, ['worker'], {}) as { blocked: string }).blocked, 'worker is not running; u starts it');
    assert.ok(isBlocked(planRestart(boxed, ['web', 'worker'], {})));
    assert.deepEqual(args(planUp(boxed, { ...keep, services: ['worker'] }, [], {})), [['restart', 'docker', 'worker']]);
    const crashed = project('cq', { services: [service('app', { status: 'dead', prod: true }), service('worker')] });
    assert.ok(isBlocked(planRestart(crashed, ['worker'], {})));
    assert.match((planUp(crashed, { ...keep, services: ['worker'] }, [], {}) as { blocked: string }).blocked, /^app died; backspace clears the picks .* then pick worker$/);
    assert.deepEqual(args(planUp(crashed, { ...keep, services: ['app'] }, [], {})), [['restart', 'app', '--prod']]);
  });

  it('names --prod when it starts a stopped service beside production ones', () => {
    const stack = project('pr', { status: 'running', services: [running('db', { prod: true }), service('worker')] });
    assert.deepEqual(args(planUp(stack, keep, [], {})), [['restart', 'worker', '--prod']]);
  });

  it('refuses a pick of only the proxy, and keeps a service named proxy without a proxy: block', () => {
    const site = project('site', { status: 'running', projectUrl: 'http://localhost:51999', services: [running('web'), running('proxy')] });
    assert.match((planRestart(site, ['proxy'], {}) as { blocked: string }).blocked, /proxy starts and stops with the stack/);
    const stopped = project('site2', { projectUrl: 'http://localhost:51998', services: [service('web'), service('proxy')] });
    assert.ok(isBlocked(planUp(stopped, { services: ['proxy'], volumeSet: undefined, share: undefined }, [], {})));
    const plain = project('plain', { status: 'running', services: [running('web'), running('proxy')] });
    assert.deepEqual(args(planRestart(plain, ['proxy'], {})), [['restart', 'proxy']]);
  });

  it('takes a shared service beside an unshared one as a mix', () => {
    const stack = project('mixsh', { status: 'running', services: [running('a', { share: 'tailscale' }), running('b')] });
    assert.match((planUp(stack, { services: [], volumeSet: 'x', share: undefined }, [volume('portler-mixsh-1-d', 'd', { users: [{ container: 'c', state: 'running', project: stack.dir, service: 'a' }] })], {}) as { blocked: string }).blocked, /different shares/);
  });

  it('passes --file for portler.yaml, which Portler takes only without a portler.yml', () => {
    const yaml = project('y', { config: { file: `${HOME}/dev/y/portler.yaml`, error: null }, services: [service('web')] });
    assert.deepEqual(args(planUp(yaml, keep, [], {})), [['up', '-d', '--file', `${HOME}/dev/y/portler.yaml`]]);
  });

  it('refuses a service named like a mode', () => {
    const odd = project('m', { status: 'running', services: [running('web'), running('k8s')] });
    assert.match((planDown(odd, ['k8s'], {}) as { blocked: string }).blocked, /"k8s", which Portler reads as a mode/);
  });

  it('removes volumes without the shell\'s volume set and share too', () => {
    const unused = volume('portler-todo-1-d--x', 'd', { owner: TODO.dir, ownerKind: 'folder', ownerFolder: 'present' });
    assert.deepEqual(plan(planRemoveVolume(unused, HOME, () => true, { PORTLER_VOLUME_SET: 'x' })).steps[0]!.env, { PORTLER_VOLUME_SET: '' });
  });

  it('marks only plans that start services as an up', () => {
    assert.equal(plan(planUp(OLD, keep, [], {})).up, true);
    assert.equal(plan(planRestart(TODO, [], {})).up, undefined);
    assert.equal(plan(planDown(TODO, [], {})).up, undefined);
  });

  it('starts nothing while a service may still run', () => {
    const maybe = project('m', { status: 'running', services: [running('web'), service('db', { status: 'unknown', mode: 'docker' })] });
    assert.match((planUp(maybe, keep) as { blocked: string }).blocked, /cannot tell whether db still runs/);
    assert.deepEqual(args(planDown(maybe, ['db'])), [['down', 'db']]);
  });
});

describe('down, restart and logs', () => {
  it('always asks before down, and names what stops', () => {
    const outcome = plan(planDown(TODO));
    assert.deepEqual(outcome.steps.map((step) => step.args), [['down']]);
    assert.match(outcome.confirm!, /Stop todo \(2 services\)/);
    const picked = plan(planDown(TODO, ['api', 'nope']));
    assert.deepEqual(picked.steps[0]!.args, ['down', 'api']);
    assert.match(picked.confirm!, /Stop api in todo/);
  });

  it('offers no down for a stopped project, never --force', () => {
    assert.ok(isBlocked(planDown(OLD)));
    for (const outcome of [planDown(TODO), planUp(OLD, keep), planRestart(TODO), planLogs(TODO)]) {
      for (const step of plan(outcome).steps) assert.ok(!step.args.includes('--force'));
    }
  });

  it('restarts a running project, and follows logs of one service or all', () => {
    assert.deepEqual(args(planRestart(TODO, ['api'])), [['restart', 'api']]);
    assert.ok(isBlocked(planRestart(OLD)));
    assert.deepEqual(args(planLogs(TODO, 'db')), [['logs', 'db', '--follow', '--tail', '100']]);
    assert.deepEqual(args(planLogs(TODO)), [['logs', '--follow', '--tail', '100']]);
  });
});

describe('removing a volume', () => {
  const byName = (fullName: string) => VOLUMES.volumes.find((volume) => volume.fullName === fullName)!;

  it('runs volumes remove in the owner folder, after a confirm, for a volume nothing uses', () => {
    const outcome = plan(planRemoveVolume(byName('portler-todo-abc-db-data--baseline'), HOME));
    assert.deepEqual(outcome.steps, [{ cwd: TODO.dir, args: ['volumes', 'remove', 'portler-todo-abc-db-data--baseline'] }]);
    assert.match(outcome.confirm!, /cannot be undone/);
  });

  it('refuses a volume a running or a stopped container uses', () => {
    for (const name of ['portler-todo-abc-db-data--work-123', 'portler-old-app-def-cache']) {
      const outcome = planRemoveVolume(byName(name), HOME);
      assert.ok(isBlocked(outcome), name);
      assert.match(outcome.blocked, /in use by/);
    }
    assert.ok(isBlocked(planRemoveVolume({ ...byName('portler-blog-ghi-data'), use: 'unknown' }, HOME)));
  });

  it('previews volumes prune in the source checkout for a gone linked checkout, and asks before --yes', () => {
    const outcome = plan(planRemoveVolume(byName('portler-todo-wt-jkl-db-data'), HOME, () => true));
    assert.match((planRemoveVolume(byName('portler-todo-wt-jkl-db-data'), HOME, () => false) as { blocked: string }).blocked, /is gone too/);
    assert.deepEqual(outcome.steps, [
      { cwd: TODO.dir, args: ['volumes', 'prune'] },
      { cwd: TODO.dir, args: ['volumes', 'prune', '--yes'] },
    ]);
    assert.match(outcome.confirmAfterFirst!, /~\/dev\/todo/);
  });

  it('offers nothing for a gone folder that was no linked checkout, a production volume or an unlabelled one', () => {
    assert.match((planRemoveVolume(byName('portler-blog-ghi-data'), HOME) as { blocked: string }).blocked, /no Portler command/);
    assert.match((planRemoveVolume(byName('portler-site--website'), HOME) as { blocked: string }).blocked, /--prod/);
    assert.ok(isBlocked(planRemoveVolume({ ...byName('portler-blog-ghi-data'), ownerKind: null, owner: null }, HOME)));
  });
});

describe('names and display', () => {
  it('checks volume set names as Portler does', () => {
    assert.equal(setNameProblem('work-123'), undefined);
    assert.equal(setNameProblem('a.b_c'), undefined);
    for (const bad of ['', 'Big', 'a--b', 'a b', 'x'.repeat(41), 'ü', '-test', '...', 'a.']) assert.ok(setNameProblem(bad), bad);
  });

  it('takes as share address only one of this machine that others can reach, so no down comes before a refusal', () => {
    const own = ['127.0.0.1', '::1', '192.168.1.20', 'fd7a::1'];
    for (const good of ['192.168.1.20', 'fd7a::1', 'FD7A:0:0::1', '::ffff:192.168.1.20']) assert.equal(shareTargetProblem(good, own), undefined, good);
    for (const bad of ['--force', '192.168.1.300', 'host.local', '', 'fd7a::1%en0']) assert.match(shareTargetProblem(bad, own)!, /^one IP address/, bad);
    for (const bad of ['0.0.0.0', '::']) assert.match(shareTargetProblem(bad, own)!, /every network/, bad);
    for (const bad of ['127.0.0.1', '127.8.0.1', '::1', '::ffff:127.0.0.1']) assert.match(shareTargetProblem(bad, own)!, /loopback/, bad);
    for (const bad of ['192.168.1.21', 'fd7a::2']) assert.match(shareTargetProblem(bad, own)!, /no network interface/, bad);
    assert.match(shareTargetProblem('127.0.0.1')!, /loopback/);
    const stack = project('s', { status: 'running', services: [running('web')] });
    assert.match(plan(planUp(stack, { ...keep, share: 'tailscale' }, [], {})).confirm!, /If Portler cannot use Tailscale here, it stays stopped\.$/);
    assert.doesNotMatch(plan(planUp(stack, { ...keep, share: '10.0.0.5' }, [], {})).confirm!, /Tailscale/);
  });

  it('shows the command as typed, with the folder short and quoted', () => {
    assert.equal(describeStep({ cwd: `${HOME}/dev/todo`, args: ['up', '-d'] }, HOME), 'cd ~/dev/todo && portler up -d');
    assert.equal(describeStep({ cwd: `${HOME}/my app`, args: ['logs', "it's"] }, HOME), `cd ~/'my app' && portler logs 'it'\\''s'`);
    assert.equal(describeStep({ cwd: '/srv/x', args: ['down'] }, HOME), 'cd /srv/x && portler down');
  });

  it('builds the steps for a project that has never run', () => {
    const fresh = project('fresh', { lastUpAt: null });
    assert.deepEqual(args(planUp(fresh, { services: [], volumeSet: 'demo', share: '10.0.0.5' })), [['up', '-d', '--volume-set', 'demo', '--share', '10.0.0.5']]);
    assert.deepEqual(args(planUp(project('x', { status: 'running', services: [running('a'), service('b')] }), { services: ['b'], volumeSet: undefined, share: undefined })), [
      ['restart', 'b'],
    ]);
  });
});
