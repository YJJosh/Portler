import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { startPhase } from '../src/cli/commands/up.ts';
import { loadConfig } from '../src/config/loader.ts';
import { applyProduction } from '../src/config/production.ts';
import { normalizeVolumeSet, releaseVolumeRoot, resolveVolumeRoot } from '../src/config/volumes.ts';
import { restartAccepts } from '../src/cli/commands/restart.ts';
import { busyVolumeMessage, startWithVolumesLocked, volumesBusyElsewhere, waitForContainerRunning } from '../src/volumes/in-use.ts';
import { assertVolumesOwned, forkVolume, removeVolume } from '../src/volumes/manager.ts';
import { sleep } from '../src/util/sleep.ts';

let dir: string;
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-worktrees-')));
  saved = { PATH: process.env.PATH, PORTLER_GLOBAL_DIR: process.env.PORTLER_GLOBAL_DIR };
  process.env.PORTLER_GLOBAL_DIR = path.join(dir, 'global');
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(dir, { recursive: true, force: true });
});

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

// The files `git worktree add` writes: `.git` names the private git dir, `commondir` the shared one, `gitdir` points back.
async function linkedWorktree(checkout: string, commonDir: string, name: string): Promise<void> {
  const gitDir = path.join(commonDir, 'worktrees', name);
  await write(path.join(gitDir, 'commondir'), '../..\n');
  await write(path.join(gitDir, 'gitdir'), `${path.join(checkout, '.git')}\n`);
  await write(path.join(checkout, '.git'), `gitdir: ${gitDir}\n`);
}

describe('worktree detection', () => {
  it('scopes a linked worktree, also one of a bare repository or a project in a subfolder, to the main checkout', async () => {
    const main = path.join(dir, 'main');
    await fs.mkdir(path.join(main, '.git'), { recursive: true });
    const worktree = path.join(dir, 'wt');
    await linkedWorktree(worktree, path.join(main, '.git'), 'wt');
    await fs.mkdir(path.join(worktree, 'apps', 'web'), { recursive: true });

    assert.equal(await resolveVolumeRoot(main), main);
    assert.equal(await resolveVolumeRoot(path.join(main, 'apps', 'web')), path.join(main, 'apps', 'web'));
    assert.equal(await resolveVolumeRoot(worktree), main);
    assert.equal(await resolveVolumeRoot(path.join(worktree, 'apps', 'web')), path.join(main, 'apps', 'web'));
    // By default it owns its volumes and copies from the main checkout; it shares them only with `share`.
    // Releases keep the volume names they had before subfolders were followed.
    const webDir = path.join(worktree, 'apps', 'web');
    await write(path.join(webDir, 'portler.yml'), 'services: {web: {command: x}}\n');
    const web = await loadConfig(webDir);
    // Its generated secrets stay its own as before, reading a value only the main checkout has.
    assert.deepEqual([web.volumeRoot, web.checkoutSource, web.secretsRoot, web.secretsSource], [webDir, path.join(main, 'apps', 'web'), undefined, path.join(main, 'apps', 'web')]);
    const prod = applyProduction(web, true);
    assert.deepEqual([prod.volumeRoot, prod.checkoutSource], [webDir, undefined]);
    await write(path.join(webDir, 'portler.yml'), 'worktrees: {volumes: share}\nservices: {web: {command: x}}\n');
    const shared = await loadConfig(webDir);
    assert.deepEqual([shared.volumeRoot, shared.checkoutSource, shared.secretsRoot], [path.join(main, 'apps', 'web'), undefined, undefined]);
    assert.equal(applyProduction(shared, true).volumeRoot, webDir);

    const bare = path.join(dir, 'repo.git');
    await write(path.join(bare, 'config'), '[core]\n\tbare = true\n');
    const bareWorktree = path.join(dir, 'bare-wt');
    await linkedWorktree(bareWorktree, bare, 'bare-wt');
    assert.equal(await resolveVolumeRoot(bareWorktree), bare);
  });

  it('refuses to make volumes in a worktree moved before "git worktree repair", and not in a copy or after the repair', async () => {
    const main = path.join(dir, 'main');
    await fs.mkdir(path.join(main, '.git'), { recursive: true });
    const old = path.join(dir, 'worktrees', 'wt3');
    await linkedWorktree(old, path.join(main, '.git'), 'wt3');
    const yaml = 'services:\n  db: {image: example/db, volumes: ["@data:/data"]}\n  web: {command: x}\n';
    await write(path.join(old, 'app', 'portler.yml'), yaml);
    const moved = path.join(dir, 'wt3 mv');
    // Its folder is left empty: not a sign of a disk that is not mounted.
    await fs.rename(old, moved);
    const app = path.join(moved, 'app');

    const reason =
      `${moved} looks like a git worktree moved from ${old}: git's entry still names that folder. If it is, run "git -C '${moved}' worktree repair" ` +
      `first, so its volumes count as the worktree's. If ${old} still exists on a disk that is not connected, connect it instead. ` +
      'If this folder is no worktree, remove its .git file.';
    const config = await loadConfig(app);
    assert.equal(config.unlinkedWorktree, `${reason} Its data from before the move stays in the volumes made for ${path.join(old, 'app')}.`);
    await assert.rejects(assertVolumesOwned(config, ['db', 'web']), { message: config.unlinkedWorktree });
    await assertVolumesOwned(config, ['web']);
    await assert.rejects(assertVolumesOwned(applyProduction(config, true), ['db']), { message: config.unlinkedWorktree }, '--prod names them for this folder too');
    await assert.rejects(forkVolume(config, 'data', 'copy'), { message: config.unlinkedWorktree });
    await write(path.join(app, 'portler.yml'), `worktrees: {volumes: share}\n${yaml}`);
    assert.equal((await loadConfig(app)).unlinkedWorktree, reason, 'shared volumes are the main checkout\'s');
    await write(path.join(app, 'portler.yml'), yaml);

    // A copy, while the worktree it was copied from is still there.
    await fs.cp(moved, old, { recursive: true });
    assert.equal((await loadConfig(app)).unlinkedWorktree, undefined);
    await fs.rm(old, { recursive: true });

    // Named on a disk that is not mounted: this folder may be a copy of it.
    await write(path.join(main, '.git', 'worktrees', 'wt3', 'gitdir'), '/Volumes/portler-test-no-such-disk/wt3/.git\n');
    assert.equal((await loadConfig(app)).unlinkedWorktree, undefined);

    // What `git worktree repair` writes.
    await write(path.join(main, '.git', 'worktrees', 'wt3', 'gitdir'), `${path.join(moved, '.git')}\n`);
    const repaired = await loadConfig(app);
    assert.deepEqual([repaired.unlinkedWorktree, repaired.checkoutSource], [undefined, path.join(main, 'app')]);

    // `git worktree add --relative-paths`, then moved one folder deeper: its `.git` names an entry that is not there.
    await write(path.join(moved, '.git'), 'gitdir: ../main/.git/worktrees/wt3\n');
    const deeper = path.join(dir, 'deep', 'wt3');
    await fs.mkdir(path.dirname(deeper));
    await fs.rename(moved, deeper);
    const broken = await loadConfig(path.join(deeper, 'app'));
    assert.equal(
      broken.unlinkedWorktree,
      `${deeper}/.git names git's worktree entry ${path.join(dir, 'deep', 'main', '.git', 'worktrees', 'wt3')}, which does not exist. If the ` +
        `worktree or its main checkout was moved, run "git worktree repair ${deeper}" in the main checkout. Then its volumes count as the ` +
        `worktree's. If this folder is a copy that is no worktree any more, remove its .git file.`,
    );
  });

  it('keeps its own directory outside git, in a submodule, and when git files cannot be read', async () => {
    const plain = path.join(dir, 'plain');
    await fs.mkdir(plain);
    assert.equal(await resolveVolumeRoot(plain), plain);

    // A submodule's git dir has no `commondir`.
    const submodule = path.join(dir, 'sub');
    await write(path.join(dir, 'super', '.git', 'modules', 'sub', 'HEAD'), 'ref: refs/heads/main\n');
    await write(path.join(submodule, '.git'), `gitdir: ${path.join(dir, 'super', '.git', 'modules', 'sub')}\n`);
    assert.equal(await resolveVolumeRoot(submodule), submodule);

    // `git init --separate-git-dir`: git's files do not say where the main checkout is.
    const separate = path.join(dir, 'separate.git');
    await write(path.join(separate, 'config'), '[core]\n\tbare = false\n');
    const separateWorktree = path.join(dir, 'separate-wt');
    await linkedWorktree(separateWorktree, separate, 'separate-wt');
    assert.equal(await resolveVolumeRoot(separateWorktree), separateWorktree);

    const broken = path.join(dir, 'broken');
    await write(path.join(broken, '.git'), 'not a gitdir line\n');
    assert.equal(await resolveVolumeRoot(broken), broken);
  });

  it('takes a link to another checkout only when the other side names this one, as git does', async () => {
    const victim = path.join(dir, 'victim');
    await fs.mkdir(path.join(victim, '.git'), { recursive: true });
    await linkedWorktree(path.join(dir, 'real-wt'), path.join(victim, '.git'), 'real');
    await write(path.join(victim, 'portler.yml'), 'env:\n  KEY: { generate: true }\nservices: {web: {command: x}}\n');

    // A downloaded folder whose `.git` file names the victim's git dir: a missing entry, then another worktree's.
    const attacker = path.join(dir, 'attacker');
    await write(path.join(attacker, 'portler.yml'), 'env:\n  KEY: { generate: true }\nservices: {web: {command: x}}\n');
    for (const entry of ['whatever', 'real']) {
      await write(path.join(attacker, '.git'), `gitdir: ${path.join(victim, '.git', 'worktrees', entry)}\n`);
      assert.equal(await resolveVolumeRoot(attacker), attacker);
      assert.equal(await releaseVolumeRoot(attacker), attacker);
      const config = await loadConfig(attacker);
      assert.deepEqual([config.volumeRoot, config.checkoutSource, config.secretsRoot, config.secretsSource], [attacker, undefined, undefined, undefined]);
    }

    // One that ships its own git dir pointing back at itself and naming the victim's common dir.
    await write(path.join(attacker, '.git'), 'gitdir: fake\n');
    await write(path.join(attacker, 'fake', 'gitdir'), '../.git\n');
    await write(path.join(attacker, 'fake', 'commondir'), `${path.join(victim, '.git')}\n`);
    assert.equal(await resolveVolumeRoot(attacker), attacker);
    assert.equal((await loadConfig(attacker)).checkoutSource, undefined);
    await fs.rm(path.join(attacker, 'fake'), { recursive: true });
    // One whose `.git` is a symlink to a real worktree's `.git`.
    await fs.rm(path.join(attacker, '.git'));
    await fs.symlink(path.join(dir, 'real-wt', '.git'), path.join(attacker, '.git'));
    assert.equal(await resolveVolumeRoot(attacker), attacker);
    assert.equal(await releaseVolumeRoot(attacker), attacker);

    // A worktree folder copied to a machine without its main checkout (a server) keeps its release volume names.
    const server = path.join(dir, 'server-wt');
    await write(path.join(server, '.git'), `gitdir: ${path.join(dir, 'elsewhere', '.git', 'worktrees', 'wt')}\n`);
    assert.equal(await releaseVolumeRoot(server), path.join(dir, 'elsewhere'));
    await fs.mkdir(path.join(dir, 'elsewhere'));
    assert.equal(await releaseVolumeRoot(server), path.join(dir, 'elsewhere'), 'an empty folder at that path changes nothing');
    // A project there without a `.git` of its own (a subfolder of a repository, or outside git) cannot be claimed.
    await write(path.join(dir, 'elsewhere', 'portler.yml'), 'services: {web: {command: x}}\n');
    assert.equal(await releaseVolumeRoot(server), server);

    // A plain copy (`cp -r`) of a worktree folder is its own project too.
    await fs.cp(path.join(dir, 'real-wt'), path.join(dir, 'copied-wt'), { recursive: true });
    assert.equal(await resolveVolumeRoot(path.join(dir, 'real-wt')), victim);
    assert.equal(await resolveVolumeRoot(path.join(dir, 'copied-wt')), path.join(dir, 'copied-wt'));

    // A `[workler] root` the source does not list as its workspace is not a clone, and says so once.
    await fs.rm(path.join(attacker, '.git'));
    await write(path.join(attacker, '.git', 'config'), `[workler]\n\troot = ${victim}\n\tname = a\n\tpath = ${attacker}\n`);
    const warnings: string[] = [];
    const write0 = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => (warnings.push(String(chunk)), true)) as typeof process.stderr.write;
    try {
      assert.equal((await loadConfig(attacker)).checkoutSource, undefined);
    } finally {
      process.stderr.write = write0;
    }
    assert.ok(warnings.some((line) => line.includes(`does not list it as a workspace`) && line.includes(`git -C ${victim} config workler-workspace.a.path ${attacker}`)), warnings.join(''));

    // Workler's own clones: in the source's .workspaces/ (or .worktrees/ up to 0.4), and a project group's member.
    for (const folder of ['.workspaces', '.worktrees']) {
      const clone = path.join(victim, folder, 'ws');
      await write(path.join(clone, '.git', 'config'), `[workler]\n\troot = ${victim}\n\tname = ws\n`);
      await write(path.join(clone, 'portler.yml'), 'services: {web: {command: x}}\n');
      assert.equal((await loadConfig(clone)).checkoutSource, victim, folder);
    }
    const member = path.join(dir, '.workspaces', 'feat', 'victim');
    await write(path.join(member, '.git', 'config'), `[workler]\n\troot = ${victim}\n\tgroup = ${dir}\n\tgroupProject = victim\n`);
    await write(path.join(member, 'portler.yml'), 'services: {web: {command: x}}\n');
    // A group counts only when its own .workler lists the project.
    assert.equal((await loadConfig(member)).checkoutSource, undefined);
    await write(path.join(dir, '.workler'), 'project other\nproject ./victim/  # the source\n');
    assert.equal((await loadConfig(member)).checkoutSource, victim);
    // A group of the folder's own, with a symlink standing in for the source, is not one.
    const fakeGroup = path.join(dir, 'fake-group');
    await fs.mkdir(fakeGroup);
    await fs.symlink(victim, path.join(fakeGroup, 'victim'));
    const fakeMember = path.join(fakeGroup, '.workspaces', 'ws', 'victim');
    await write(path.join(fakeMember, '.git', 'config'), `[workler]\n\troot = ${victim}\n\tgroup = ${fakeGroup}\n\tgroupProject = victim\n`);
    await write(path.join(fakeMember, 'portler.yml'), 'services: {web: {command: x}}\n');
    assert.equal((await loadConfig(fakeMember)).checkoutSource, undefined);
    await write(path.join(victim, '.git', 'config'), `[workler-workspace "a"]\n\tpath = ${attacker}\n`);
    assert.equal((await loadConfig(attacker)).checkoutSource, victim);
  });
});

describe('volume set names', () => {
  it('rejects a set name the 40-character cut would merge with another, naming the set it was cut to', () => {
    const forty = 'a'.repeat(40);
    assert.equal(normalizeVolumeSet(forty), forty);
    assert.throws(() => normalizeVolumeSet(`${forty}b`), new RegExp(`volume set "a{40}b" is longer than 40 characters.*in the set "${forty}"`));
  });
});

describe('a volume another checkout uses', () => {
  // A fake `docker` whose `ps` prints the lines in `users` and whose `inspect` says running, for the project in `running`, once
  // that file exists. `volume inspect` prints `volumeLabels` once that file exists, else says there is no such volume.
  async function fakeDocker(): Promise<{ users: string; running: string; calls: string; psFails: string; volumeLabels: string }> {
    const bin = path.join(dir, 'bin');
    const files = {
      users: path.join(dir, 'users'), running: path.join(dir, 'running'), calls: path.join(dir, 'calls'), psFails: path.join(dir, 'ps-fails'),
      volumeLabels: path.join(dir, 'volume-labels'),
    };
    await write(files.users, '');
    await write(
      path.join(bin, 'docker'),
      `#!/bin/sh\necho "$*" >> ${files.calls}\ncase "$1" in\n  ps) [ -e ${files.psFails} ] && { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }; cat ${files.users} ;;\n` +
        `  volume) [ -e ${files.volumeLabels} ] && { cat ${files.volumeLabels}; exit 0; }; echo 'Error: No such volume' >&2; exit 1 ;;\n  inspect) [ -e ${files.running} ] && printf '{"id":"c","labels":{"portler.project":"%s","portler.service":"db"},"running":true}\\n' "$(cat ${files.running})" || exit 1 ;;\nesac\n`,
    );
    await fs.chmod(path.join(bin, 'docker'), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
    return files;
  }

  async function project(name: string, extra = ''): Promise<string> {
    const projectDir = path.join(dir, name);
    await write(path.join(projectDir, 'portler.yml'), `${extra}services:\n  db:\n    image: postgres\n    volumes: ['@data:/var/lib/data']\n`);
    return projectDir;
  }

  it('names the other checkout and the commands that free the volume', async () => {
    const docker = await fakeDocker();
    const config = await loadConfig(await project('wt'));
    const main = path.join(dir, 'main');
    await fs.mkdir(main);
    await write(docker.users, [`main-db\t${main}\tdb`, `own-db\t${config.projectDir}\tdb`, 'gone-db\t/no/such/checkout\tdb', 'hand-made\t\t'].join('\n'));

    const busy = await volumesBusyElsewhere(config, ['db']);
    assert.deepEqual(busy[0]?.users.map((user) => user.container), ['main-db', 'gone-db', 'hand-made'], 'its own container is not in the way');
    const message = busyVolumeMessage(config, busy);
    assert.match(message, new RegExp(`service db of the checkout ${main}\n`));
    assert.match(message, new RegExp(`cd ${main} && portler down db\n`));
    assert.match(message, /container gone-db of \/no\/such\/checkout, a folder that no longer exists/);
    assert.match(message, /docker stop gone-db/);
    assert.match(message, /container hand-made, which Portler did not start/);
    assert.match(message, /portler volumes fork data <name> && portler up --volume-set <name>/);
    const onSet = await loadConfig(config.projectDir, undefined, { volumeSet: 'feature' });
    assert.match(busyVolumeMessage(onSet, await volumesBusyElsewhere(onSet, ['db'])), /volumes fork data--feature <name>/);
    await write(docker.users, `x\t${main}\t'; rm -rf ~\n`);
    assert.match(busyVolumeMessage(config, await volumesBusyElsewhere(config, ['db'])), /portler down ''"'"'; rm -rf ~'/);
  });

  it('refuses before ports or setup, so a worktree setup never runs on the data another checkout has open', async () => {
    const docker = await fakeDocker();
    const config = await loadConfig(await project('wt', `setup: echo ran > ${path.join(dir, 'setup-ran')}\n`));
    await write(docker.users, `main-db\t${path.join(dir, 'main')}\tdb\n`);

    await assert.rejects(startPhase(config, 'local', ['db'], { detach: true }), /volume @data .* is in use by/);
    await write(docker.psFails, '');
    await assert.rejects(startPhase(config, 'local', ['db'], { detach: true }), /could not check whether another checkout uses volume .*: Cannot connect/);
    await fs.rm(docker.psFails);
    await assert.rejects(fs.access(path.join(dir, 'setup-ran')), 'setup did not run');
    await assert.rejects(fs.access(path.join(config.projectDir, '.portler', 'state.json')), 'no ports were taken');

    // `up` offers a restart only when it would start, and restart checks the volume before it stops anything.
    const request = { mode: 'local' as const, requested: ['db'], modeExplicit: false, prod: undefined, setup: undefined, images: undefined };
    assert.equal(await restartAccepts(config, request, null, new Set()), false);
    await write(docker.users, '');
    assert.equal(await restartAccepts(config, request, null, new Set()), true);
  });

  it('refuses a volume labelled as another checkout\'s before ports or setup, naming its label and the owner expected', async () => {
    const docker = await fakeDocker();
    const config = await loadConfig(await project('wt', `setup: echo ran > ${path.join(dir, 'setup-ran')}\n`));
    const other = path.join(dir, 'other');
    await fs.mkdir(other);
    await write(docker.volumeLabels, JSON.stringify({ 'portler.project': other }));

    const refused = new RegExp(`volume @data \\(\\S+-data\\) is labelled portler.project=${other}, but this checkout expects portler.project=${config.projectDir}`);
    await assert.rejects(startPhase(config, 'local', ['db'], { detach: true }), refused);
    await assert.rejects(startPhase(config, 'local', ['db'], { detach: true }), new RegExp(`holds the data of ${other}: run Portler there to use it\\.`));
    await write(docker.volumeLabels, 'null');
    await assert.rejects(startPhase(config, 'local', ['db'], { detach: true }), /is not labelled portler.project, .*\nTo run this checkout on its own new, empty data, add --volume-set <name> to the same command\.\n.*made by hand.*only once its owner agrees.*docker volume rm/);
    await write(docker.volumeLabels, JSON.stringify({ 'portler.project': path.join(dir, 'gone') }));
    await assert.rejects(startPhase(config, 'local', ['db'], { detach: true }), /gone, which no longer exists\. Deleting it destroys its data: only once its owner agrees.*"docker volume rm \S+-data"/);
    await assert.rejects(fs.access(path.join(dir, 'setup-ran')), 'setup did not run');
    await assert.rejects(fs.access(path.join(config.projectDir, '.portler', 'state.json')), 'no ports were taken');

    const request = { mode: 'local' as const, requested: ['db'], modeExplicit: false, prod: undefined, setup: undefined, images: undefined };
    assert.equal(await restartAccepts(config, request, null, new Set()), false, 'restart refuses it before it stops anything');
    await write(docker.volumeLabels, JSON.stringify({ 'portler.project': config.volumeRoot }));
    assert.equal(await restartAccepts(config, request, null, new Set()), true);
  });

  it('lets only one of two checkouts starting at once through, under one lock', async () => {
    const docker = await fakeDocker();
    const first = await loadConfig(await project('first'));
    const second = await loadConfig(await project('second'));
    // Both share the first's volume scope, as two worktrees of one repository do.
    second.volumeRoot = first.volumeRoot;
    const start = (config: typeof first) => startWithVolumesLocked(config, 'db', async () => {
      await sleep(100);
      await write(docker.users, `${config.services.db!.docker!.containerName}\t${config.projectDir}\tdb\n`);
      await write(docker.running, config.projectDir);
    }, () => waitForContainerRunning(config.services.db!.docker!.containerName, config.projectDir, 'db', () => false));

    const results = await Promise.allSettled([start(first), start(second)]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const refused = results.find((result) => result.status === 'rejected');
    assert.match(String(refused?.reason), /is in use by/);
  });
});

describe('the volume lock held through an image pull or build', () => {
  it('asks Docker less often the longer the container takes to run', async () => {
    const bin = path.join(dir, 'bin');
    const calls = path.join(dir, 'calls');
    await write(path.join(bin, 'docker'), `#!/bin/sh\necho "$1" >> ${calls}\n[ "$1" = inspect ] && exit 1\n[ "$1" = volume ] && { echo 'Error: No such volume' >&2; exit 1; }\nexit 0\n`);
    await fs.chmod(path.join(bin, 'docker'), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
    const projectDir = path.join(dir, 'slow');
    await write(path.join(projectDir, 'portler.yml'), "services:\n  db:\n    image: postgres\n    volumes: ['@data:/var/lib/data']\n");
    const config = await loadConfig(projectDir);
    let done = false;
    const waiting = waitForContainerRunning(config.services.db!.docker!.containerName, config.projectDir, 'db', () => done);
    await startWithVolumesLocked(config, 'db', async () => {}, () => waiting);
    await sleep(3_200);
    done = true;
    assert.equal(await waiting, false, 'the wait ends without a running container once told to');
    const inspects = (await fs.readFile(calls, 'utf8')).split('\n').filter((line) => line === 'inspect').length;
    assert.ok(inspects >= 6 && inspects <= 10, `${inspects} docker inspect runs in 3 s: every 200 ms for 1 s, then less often`);
    await sleep(2_100);
  });
});

describe('removing a volume from a linked worktree', () => {
  it('refuses with worktrees.volumes: share, even with --force, and says where to run it', async () => {
    const main = path.join(dir, 'main');
    await write(path.join(main, 'portler.yml'), 'services: {}\n');
    await fs.mkdir(path.join(main, '.git'));
    const worktree = path.join(dir, 'wt');
    await linkedWorktree(worktree, path.join(main, '.git'), 'wt');
    await write(path.join(worktree, 'portler.yml'), "worktrees: {volumes: share}\nservices:\n  db:\n    image: postgres\n    volumes: ['@data:/d']\n");
    const config = await loadConfig(worktree);

    await assert.rejects(
      removeVolume(config, 'data--feature', true),
      new RegExp(`shared with ${main} and all its worktrees.*run: cd ${main} && portler volumes remove portler-main-[a-z0-9]+-data--feature$`),
    );
    await fs.rm(path.join(main, 'portler.yml'));
    await assert.rejects(removeVolume(config, 'data', true), /no portler\.yml there.*docker volume inspect.*docker volume rm portler-main-/);
  });
});
