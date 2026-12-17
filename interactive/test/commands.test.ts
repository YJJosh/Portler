import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  describeStep,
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
import { GONE, HOME, OLD, SHOP, TODO, VOLUMES, project, running, service } from './fixtures.ts';

function plan(outcome: Outcome): Plan {
  assert.ok(!isBlocked(outcome), isBlocked(outcome) ? outcome.blocked : '');
  return outcome as Plan;
}

function args(outcome: Outcome): string[][] {
  return plan(outcome).steps.map((step) => step.args);
}

const keep = { services: [], volumeSet: undefined, share: undefined };

describe('up', () => {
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
    const outcome = plan(planRemoveVolume(byName('portler-todo-wt-jkl-db-data'), HOME));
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
    for (const bad of ['', 'Big', 'a--b', 'a b', 'x'.repeat(41), 'ü']) assert.ok(setNameProblem(bad), bad);
    assert.equal(shareTargetProblem('192.168.1.20'), undefined);
    assert.ok(shareTargetProblem('--force'));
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
