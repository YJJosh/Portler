// Runs this repository's Portler, so a change to `ps --all --json` or `volumes --all --json` that the app cannot read
// fails here. A temp PORTLER_GLOBAL_DIR and a fake `docker` keep it off the machine's real projects and volumes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { planUp, type Plan } from '../src/commands.ts';
import { currentSettings, parsePsAll, parseVolumesAll, volumeSetsFor } from '../src/data.ts';
import { groupProjects, groupVolumes, instanceRow, instanceWhere } from '../src/groups.ts';
import { readSnapshot, type Runner } from '../src/portler.ts';

const cli = fileURLToPath(new URL('../../bin/portler.ts', import.meta.url));
const runner: Runner = { file: process.execPath, args: ['--experimental-strip-types', '--no-warnings', cli] };
const SERVER = `require('http').createServer((q, s) => s.end('ok')).listen(process.env.PORT)`;
let root: string;
let projectDir: string;
let worktreeDir: string;
const env = { ...process.env };

// `volume ls`, `volume inspect`, `ps --filter volume=` and `system df` for two volumes of the test project.
function docker(project: string): string {
  const labels = {
    [`portler-app-x-data`]: { 'portler.project': project, 'portler.volume': 'data' },
    [`portler-app-x-data--demo`]: { 'portler.project': project, 'portler.volume': 'data', 'portler.volume-set': 'demo' },
  };
  return `#!/usr/bin/env node
const args = process.argv.slice(2);
const labels = ${JSON.stringify(labels)};
if (args[0] === 'version') { console.log('29.0.0'); process.exit(0); }
if (args[0] === 'volume' && args[1] === 'ls') { console.log(Object.keys(labels).join('\\n')); process.exit(0); }
if (args[0] === 'volume' && args[1] === 'inspect') { for (const name of args.slice(3)) console.log(name + '\\t' + JSON.stringify(labels[name])); process.exit(0); }
if (args[0] === 'ps') process.exit(0);
if (args[0] === 'system') { console.log('[]'); process.exit(0); }
process.exit(1);
`;
}

function portler(args: string[], cwd = projectDir): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(runner.file, [...runner.args, ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

before(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-interactive-contract-')));
  projectDir = path.join(root, 'app');
  worktreeDir = path.join(root, 'app-search');
  await fs.mkdir(path.join(root, 'bin'));
  await fs.mkdir(projectDir);
  await fs.writeFile(path.join(root, 'bin', 'docker'), docker(projectDir), { mode: 0o755 });
  // Range 27700-27799: clear of the ranges Portler's own tests take (AGENTS.md).
  await fs.writeFile(
    path.join(projectDir, 'portler.yml'),
    `port_range: { start: 27700, end: 27799 }\nproxy:\n  port: auto\n  routes:\n    /: web\nservices:\n  web:\n    command: node -e "${SERVER}"\n    port: 3000\n    port_env: PORT\n  worker:\n    command: node -e "setInterval(() => {}, 1000)"\n`,
  );
  env.PATH = `${path.join(root, 'bin')}${path.delimiter}${env.PATH}`;
  env.PORTLER_GLOBAL_DIR = path.join(root, 'global');
  delete env.PORTLER_VOLUME_SET;
  delete env.PORTLER_SHARE;
});

after(async () => {
  portler(['down']);
  portler(['down'], worktreeDir);
  await fs.rm(root, { recursive: true, force: true });
});

describe("this repository's Portler", () => {
  it('prints what the app reads, and the app builds its commands from it', async () => {
    const up = portler(['up', '-d', 'web', '--no-setup']);
    assert.equal(up.status, 0, up.stderr);

    const previous = { PATH: process.env.PATH, PORTLER_GLOBAL_DIR: process.env.PORTLER_GLOBAL_DIR };
    Object.assign(process.env, { PATH: env.PATH, PORTLER_GLOBAL_DIR: env.PORTLER_GLOBAL_DIR });
    let snapshot;
    try {
      snapshot = await readSnapshot(runner, projectDir);
    } finally {
      Object.assign(process.env, previous);
    }
    assert.deepEqual(snapshot.warnings, []);
    const project = snapshot.ps.projects.find((candidate) => candidate.dir === projectDir);
    assert.ok(project, JSON.stringify(snapshot.ps));
    assert.equal(project.status, 'running');
    assert.deepEqual(project.services.map((service) => [service.name, service.status]).sort(), [['proxy', 'running'], ['web', 'running'], ['worker', 'stopped']]);
    const web = project.services.find((service) => service.name === 'web')!;
    assert.ok(web.port! >= 27700 && web.port! <= 27799);
    assert.equal(web.url, `http://localhost:${web.port}`);

    const volumes = snapshot.volumes!.volumes;
    assert.deepEqual(volumeSetsFor(projectDir, volumes), [null, 'demo']);
    assert.equal(currentSettings(project, volumes).share, null);
    assert.equal(instanceRow(project, volumes).services, '2/3');
    const steps = (planUp(project, { services: [], volumeSet: undefined, share: undefined }, volumes, {}) as Plan).steps;
    assert.deepEqual(steps, [{ cwd: projectDir, args: ['restart', 'worker', '--no-setup'] }]);
    const restart = portler(steps[0]!.args);
    assert.equal(restart.status, 0, restart.stderr);
  });

  it('says which project a git worktree belongs to, and the app lists both as one', async () => {
    const git = (...args: string[]): void => {
      const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
      const result = spawnSync('git', [...identity, ...args], { cwd: projectDir, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    git('init', '--quiet');
    git('add', 'portler.yml');
    git('commit', '--quiet', '-m', 'app');
    git('worktree', 'add', '--quiet', worktreeDir, '-b', 'search');
    const up = portler(['up', '-d', 'web'], worktreeDir);
    assert.equal(up.status, 0, up.stderr);

    const ps = parsePsAll(JSON.parse(portler(['ps', '--all', '--json']).stdout));
    const { volumes } = parseVolumesAll(JSON.parse(portler(['volumes', '--all', '--json']).stdout));
    const groups = groupProjects(ps.projects, volumes);
    assert.deepEqual(groups.map((group) => [group.name, group.main, group.instances.map((instance) => instance.name)]), [['app', projectDir, ['main', 'search']]]);
    assert.equal(instanceWhere(groups[0]!.instances[1]!, os.homedir()), 'Git worktree  ../app-search');
    assert.deepEqual(groupVolumes(volumes, os.homedir()).map((group) => [group.name, group.volumes.length]), [['app', 2]]);
  });
});
