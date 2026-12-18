import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { visibleWidth } from '@earendil-works/pi-tui';
import { planGroup, planRemoveVolume, type Blocked, type Plan } from '../src/commands.ts';
import { copyText, runTool, type Clipboard } from '../src/clipboard.ts';
import { filterGroups, groupProjects, groupVolumes, groupWhere, instanceWhere, volumeInstance } from '../src/groups.ts';
import { parsePsAll, parseVolumesAll } from '../src/data.ts';
import { App, keyLines, type Host, type Screen } from '../src/ui/app.ts';
import { ProjectListScreen, ProjectScreen, VolumesScreen } from '../src/ui/screens.ts';
import { makeTheme, PLAIN_THEME } from '../src/ui/theme.ts';
import { DEMO, DEMO_FLOW, DEMO_MAIN, DEMO_NESTED, DEMO_SEARCH, FLOW, GAME, GAME_WS, GROUPS, HOME, VOLUMES, linked, project, running, service, volume } from './fixtures.ts';

const ESC = '\x1b';
const DOWN = '\x1b[B';
const ENTER = '\r';

function start(options: { first?: Screen; clipboard?: boolean } = {}) {
  const runs: Plan[] = [];
  const copied: string[] = [];
  const host: Host = {
    home: HOME,
    run: async (plan) => (runs.push(plan), 0),
    reload: async () => {},
    quit: () => {},
    requestRender: () => {},
    copy: async (text) => (copied.push(text), options.clipboard ?? true),
  };
  const app = new App(host, PLAIN_THEME, options.first ?? new ProjectListScreen());
  app.setSnapshot({ ps: GROUPS, volumes: VOLUMES, warnings: [] });
  const type = (...keys: string[]): void => {
    for (const key of keys) {
      app.handleInput(key);
      app.render(100, 24);
    }
  };
  const text = (width = 100, height = 24): string => app.render(width, height).join('\n');
  const selected = (): string => text().split('\n').find((line) => line.startsWith('> ')) ?? '';
  return { app, runs, copied, type, text, selected };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('projects with their checkouts', () => {
  it('groups by the main checkout: main first, then running ones, a nested workspace after its source', () => {
    const groups = groupProjects(GROUPS.projects);
    assert.deepEqual(groups.map((group) => [group.name, group.instances.map((instance) => [instance.name, instance.depth])]), [
      ['demo', [['main', 0], ['checkout-flow', 0], ['try-2', 1], ['search', 0]]],
      ['game', [['t3-c29f', 0]]],
      ['blog', [['blog', 0]]],
    ]);
  });

  it('gives the folder of a worktree and of a --target workspace, not of one in .workspaces', () => {
    const target = { ...DEMO_FLOW, dir: '/mnt/far', checkout: linked('workspace', 'far', DEMO, { dir: '/mnt/far', target: true }) };
    const group = groupProjects([DEMO_MAIN, DEMO_FLOW, DEMO_NESTED, DEMO_SEARCH, target])[0]!;
    assert.equal(groupWhere(group, HOME), '~/dev/demo');
    const where = Object.fromEntries(group.instances.map((instance) => [instance.name, instanceWhere(instance, HOME)]));
    assert.deepEqual(where, {
      main: 'main checkout',
      'checkout-flow': 'Workler workspace',
      'try-2': 'Workler workspace of checkout-flow',
      search: 'Git worktree  ../demo-search',
      far: 'Workler workspace  /mnt/far',
    });
  });

  it('shows every checkout once when two name each other as source, or the source is not listed', () => {
    const loop = [
      project('a', { dir: '/x/a', checkout: linked('workspace', 'a', '/x/m', { dir: '/x/a', source: '/x/b', sourceName: 'b' }) }),
      project('b', { dir: '/x/b', checkout: linked('workspace', 'b', '/x/m', { dir: '/x/b', source: '/x/a', sourceName: 'a' }) }),
    ];
    assert.deepEqual(groupProjects(loop)[0]!.instances.map((instance) => instance.name), ['a', 'b']);
    assert.deepEqual(groupProjects([DEMO_NESTED])[0]!.instances.map((instance) => instance.depth), [0]);
  });

  it('puts a gone checkout Portler has no record of under the project its volumes name', () => {
    const gone = project('demo-old', { folder: 'gone' });
    const copy = volume('portler-demo-old-x-data', 'data', { owner: gone.dir, ownerKind: 'folder', ownerFolder: 'gone', source: DEMO });
    assert.equal(groupProjects([DEMO_MAIN, gone]).length, 2);
    const groups = groupProjects([DEMO_MAIN, gone], [copy]);
    assert.deepEqual(groups.map((group) => group.instances.map((instance) => instance.name)), [['main', 'demo-old']]);
    assert.match(instanceWhere(groups[0]!.instances[1]!, HOME), /^folder gone/);
  });

  it('tells a worktree on branch main from the main checkout, in the list, the question and the volumes', () => {
    const onMain = { ...DEMO_SEARCH, dir: `${HOME}/dev/demo-main`, checkout: linked('worktree', 'main', DEMO, { dir: `${HOME}/dev/demo-main` }) };
    const group = groupProjects([DEMO_MAIN, onMain])[0]!;
    assert.deepEqual(group.instances.map((instance) => instance.name), ['main', 'main (../demo-main)']);
    assert.match((planGroup('stop', group) as Plan).confirm!, /: main, main \(..\/demo-main\)\?$/);
    const of = (name: string, owner: string, checkout = DEMO_MAIN.checkout) => volume(name, 'db', { owner, ownerKind: 'folder', ownerFolder: 'present', checkout });
    const volumes = groupVolumes([of('portler-a', onMain.dir, onMain.checkout), of('portler-b', DEMO)], HOME)[0]!;
    const alone = groupVolumes([of('portler-a', onMain.dir, onMain.checkout)], HOME)[0]!;
    assert.equal(volumeInstance(alone.volumes[0]!, alone), 'main (../demo-main)', 'also when the main checkout owns no volume');
    const sub = ['a', 'b'].map((dir) => project('app', { dir: `/w/${dir}/app`, checkout: linked('worktree', 'same', '/w/m/app', { dir: `/w/${dir}/app` }) }));
    assert.deepEqual(groupProjects(sub)[0]!.instances.map((instance) => instance.name), ['same (../../a/app)', 'same (../../b/app)']);
    assert.deepEqual(volumes.volumes.map((item) => volumeInstance(item, volumes)), ['main', 'main (../demo-main)']);
  });

  it('shows a checkout known by two paths once, so an action runs there once', () => {
    const moved = { ...DEMO_MAIN, dir: `${HOME}/old-demo`, checkout: { ...DEMO_MAIN.checkout! } };
    const group = groupProjects([moved, DEMO_MAIN])[0]!;
    assert.deepEqual(group.instances.map((instance) => instance.project.dir), [DEMO]);
    assert.equal((planGroup('stop', group) as Plan).steps.length, 1);
    const stopped = { ...DEMO_MAIN, status: 'stopped' as const, services: [service('web')] };
    assert.equal(groupProjects([moved, stopped])[0]!.instances[0]!.project.dir, moved.dir, 'the path its services run under');
    const unknown = project('main', { dir: '/w/main', folder: 'gone' });
    assert.equal(groupProjects([unknown])[0]!.instances[0]!.name, 'main');
  });

  it('groups hundreds of nested workspaces without scanning them for each other', () => {
    const many = Array.from({ length: 2000 }, (_, index) => {
      const dir = `${FLOW}/.workspaces/n${index}`;
      return project(`n${index}`, { dir, checkout: linked('workspace', `n${index}`, DEMO, { dir, source: FLOW, sourceName: 'checkout-flow' }) });
    });
    const started = Date.now();
    assert.equal(groupProjects([DEMO_FLOW, ...many])[0]!.instances.length, 2001);
    assert.ok(Date.now() - started < 2_000);
  });

  it('lists no folder with a control character in its name, which would read as another one', () => {
    const odd = `${HOME}/dev/a\tb`;
    const { projects, problems } = parsePsAll({ projects: [project('odd', { dir: odd }), project('twin', { dir: `${HOME}/dev/a?b` }), project('wt', { checkout: linked('worktree', 'wt', odd) })], problems: [] });
    assert.deepEqual(projects.map((item) => [item.name, item.checkout === null]), [['twin', false], ['wt', true]]);
    assert.match(problems[0]!, /a\?b has a control character/);
    const parsed = parseVolumesAll({ engine: VOLUMES.engine, volumes: [volume('portler-a', 'd', { owner: odd, ownerKind: 'folder' }), volume('portler-b', 'd', { owner: '/x/y', ownerKind: 'folder', ownerFolder: 'gone', source: odd })], problems: [] });
    assert.deepEqual([parsed.volumes.length, parsed.problems.length], [0, 1]);
    assert.equal(parsePsAll({ projects: [project('file', { config: { file: `${odd}/x.yml`, error: null } })], problems: [] }).projects.length, 0);
    assert.match((planRemoveVolume(volume('portler-c', 'd', { owner: '/x/y', ownerKind: 'folder', ownerFolder: 'gone', source: 'src' }), HOME, () => true) as Blocked).blocked, /no linked checkout/);
  });

  it('keeps every project on its own with a Portler that prints no checkout', () => {
    const old = [DEMO_MAIN, DEMO_SEARCH].map(({ checkout: _checkout, ...rest }) => rest);
    assert.equal(groupProjects(old).length, 2);
  });

  it('filters by project name, which keeps all its checkouts, or by checkout, which keeps the header', () => {
    const groups = groupProjects(GROUPS.projects);
    const names = (filter: string) => filterGroups(groups, filter).map((group) => [group.name, group.instances.length]);
    assert.deepEqual(names('demo'), [['demo', 4]]);
    assert.deepEqual(names('SEARCH'), [['demo', 1]]);
    assert.deepEqual(names('nothing'), []);
  });
});

describe('the grouped project list', () => {
  it('folds what does not run, and folds and unfolds with space', () => {
    const { type, text, selected } = start();
    assert.match(text(), /> ▾ demo\s+3 of 4 running\s+~\/dev\/demo\n {6}main\s/);
    assert.match(text(), /▸ blog\s+stopped\s+folder gone/);
    type(' ');
    assert.match(selected(), /▸ demo\s+3 of 4 running/);
    assert.doesNotMatch(text(), /checkout-flow/);
    type(' ', DOWN, DOWN);
    assert.match(selected(), /checkout-flow/);
    type(' ');
    assert.match(selected(), /▸ demo/, 'folding from a checkout selects its project');
  });

  it('keeps a project unfolded and the selection on its checkout when its last service stops', () => {
    const { app, type, selected } = start();
    type('G', 'k');
    assert.match(selected(), /t3-c29f\s+running/);
    const stopped = { ...GAME_WS, status: 'stopped' as const, services: [service('web')] };
    app.setSnapshot({ ps: { projects: GROUPS.projects.map((item) => (item === GAME_WS ? stopped : item)), problems: [] }, volumes: VOLUMES, warnings: [] });
    assert.match(selected(), /t3-c29f\s+stopped/);
  });

  it('shows matches in folded projects while a filter is on', () => {
    const { type, text } = start();
    type(' ', '/', ...'search'.split(''), ENTER);
    assert.match(text(), /▾ demo.*\n> {5}search/);
    assert.doesNotMatch(text(), /checkout-flow/);
    type(' ');
    assert.match(text(), /Clear the filter/);
    type(ESC);
    assert.match(text(), /▸ demo/);
  });

  it('asks before a project row acts on all checkouts, naming them, their commands and who is left out', () => {
    const { type, text, runs } = start();
    type('d');
    assert.match(text(), /Stop 3 instances of demo: main, checkout-flow, search\?/);
    assert.match(text(), /\$ cd ~\/dev\/demo && portler down\n\$ cd ~\/dev\/demo\/\.workspaces\/checkout-flow && portler down\n\$ cd ~\/dev\/demo-search && portler down/);
    assert.match(text(), /left out: try-2 is not running/);
    type('n');
    assert.equal(runs.length, 0);
    type('u', 'y');
    assert.deepEqual(runs[0]!.steps, [{ cwd: DEMO_NESTED.dir, args: ['up', '-d'] }]);
    type('r', 'y');
    assert.deepEqual(runs[1]!.steps.map((step) => [step.cwd, step.args]), [[DEMO, ['restart']], [FLOW, ['restart']], [DEMO_SEARCH.dir, ['restart']]]);
  });

  it('takes a yes only once every command was shown, scrolling on a short screen', () => {
    const { app, runs } = start();
    const press = (key: string, height: number): string => {
      app.handleInput(key);
      return app.render(80, height).join('\n');
    };
    app.render(80, 5);
    assert.match(press('d', 5), /down shows 3 more lines/);
    press('y', 5);
    assert.equal(runs.length, 0);
    assert.match(press(DOWN, 5), /down shows 2 more lines/);
    press(DOWN, 5);
    assert.match(press(DOWN, 5), /left out: try-2 is not running\ny yes/);
    press('y', 5);
    assert.equal(runs.length, 1);
    assert.match(press('d', 3), /too small/);
    press('y', 3);
    assert.equal(runs.length, 1);
  });

  it('takes no yes for lines skipped by keys that arrive together or by another width', () => {
    const { app, runs } = start();
    app.render(80, 5);
    app.handleInput('d');
    app.render(80, 5);
    for (let count = 0; count < 12; count += 1) app.handleInput(DOWN);
    assert.match(app.render(80, 5).at(-1)!, /down shows 2 more lines/, 'one step for each frame');
    for (let count = 0; count < 4; count += 1) {
      app.handleInput(DOWN);
      app.render(30, 9);
    }
    const wide = app.render(80, 5).join('\n');
    assert.match(wide, /down shows 3 more lines/, 'another width starts again');
    app.render(8, 200);
    app.render(80, 5);
    app.handleInput('y');
    assert.equal(runs.length, 0);
  });

  it('keeps the match selected when an arrow ends the filter', () => {
    const { type, selected } = start();
    type('/', ...'search'.split(''), DOWN);
    assert.match(selected(), /^> {5}search/);
  });

  it('names the checkouts a filter hides too, as the action covers the whole project', () => {
    const { type, text, selected } = start();
    type('/', ...'search'.split(''), ENTER);
    assert.match(selected(), /^> {5}search/, 'the match is selected, not its whole project');
    assert.match(text(), /▾ demo\s+3 of 4 running/, 'the project row counts all of them');
    type('k', 'd');
    assert.match(text(), /Stop 3 instances of demo: main, checkout-flow, search\?/);
  });

  it('asks for one checkout by project and name', () => {
    const { type, text } = start();
    type(DOWN, DOWN, 'd');
    assert.match(text(), /Stop demo \/ checkout-flow \(1 service\)\?/);
  });

  it('opens the main checkout from the project row, a single instance, or else shows the instances', () => {
    const open = (projects: typeof GROUPS.projects, ...keys: string[]): string => {
      const { app, type, selected } = start();
      app.setSnapshot({ ps: { projects, problems: [] }, volumes: VOLUMES, warnings: [] });
      app.render(100, 24);
      type(...keys, ENTER);
      return app.screen instanceof ProjectScreen ? app.screen.dir : selected();
    };
    assert.equal(open([DEMO_FLOW, DEMO_MAIN]), DEMO);
    assert.equal(open([GAME_WS]), GAME_WS.dir);
    assert.match(open([DEMO_FLOW, DEMO_SEARCH], 'g', ' '), /^> {5}checkout-flow/);
  });

  it('never gets wider than the terminal, and gives dropped columns back to the names', () => {
    const { app, text } = start();
    for (const width of [80, 60, 40, 24]) {
      for (const line of app.render(width, 20)) assert.ok(visibleWidth(line) <= width, `${width}: "${line}"`);
    }
    assert.match(text(60), / checkout-flow /);
  });

  it('cuts a long name before the folders beside it', () => {
    const { app } = start();
    const name = `feature/${'very-long-branch-name-'.repeat(3)}`;
    const long = { ...DEMO_SEARCH, checkout: { ...DEMO_SEARCH.checkout!, name } };
    app.setSnapshot({ ps: { projects: [DEMO_MAIN, long], problems: [] }, volumes: VOLUMES, warnings: [] });
    assert.match(app.render(100, 24).join('\n'), /Git worktree {2}\.\.\/demo-search/);
    assert.ok(app.render(160, 24).join('\n').includes(name), 'whole where there is room');
  });

  it('marks folds in ASCII without a UTF-8 locale', () => {
    assert.deepEqual([makeTheme({}).folded, makeTheme({}).unfolded], ['+', '-']);
  });
});

describe('one action on a whole project', () => {
  const group = groupProjects(GROUPS.projects)[0]!;

  it('says why when no checkout can do it', () => {
    const stopped = { ...group, instances: group.instances.map((instance) => ({ ...instance, project: { ...instance.project, status: 'stopped' as const, services: [service('web')] } })) };
    const outcome = planGroup('stop', stopped) as Blocked;
    assert.match(outcome.blocked, /^nothing to stop in demo: main is not running; checkout-flow is not running/);
  });

  it('leaves out what its own action refuses: gone folders, Kubernetes, mixed --prod', () => {
    const odd = [
      { name: 'main', project: DEMO_MAIN },
      { name: 'gone', project: { ...DEMO_FLOW, folder: 'gone' as const } },
      { name: 'k8s', project: { ...DEMO_FLOW, services: [running('web', { mode: 'k8s' })] } },
      { name: 'mixed', project: { ...DEMO_FLOW, services: [running('web', { prod: true }), running('api')] } },
    ];
    const outcome = planGroup('restart', { name: 'demo', instances: odd }) as Plan;
    assert.deepEqual(outcome.steps, [{ cwd: DEMO, args: ['restart'] }]);
    assert.equal(outcome.skipped!.length, 3);
    const dead = { ...DEMO_FLOW, services: [running('api'), service('web2', { status: 'dead', volumeSet: 'x' })] };
    const onBase = [volume('portler-z', 'd', { owner: FLOW, ownerKind: 'folder', ownerFolder: 'present', users: [{ container: 'c', state: 'running', project: FLOW, service: 'api' }] })];
    const named = planGroup('start', { name: 'demo', instances: [{ name: 'web', project: dead }, { name: 'try-2', project: DEMO_NESTED }] }, onBase) as Plan;
    assert.match(named.skipped![0]!, /^web: web2 died/);
    assert.ok(outcome.steps.every((step) => !step.args.includes('--force')));
  });
});

describe('volumes under their project', () => {
  it('puts the volumes of every checkout, also a gone one, under one project', () => {
    const of = (name: string, owner: string, checkout = DEMO_MAIN.checkout, fields = {}) => volume(name, 'db', { owner, ownerKind: 'folder', ownerFolder: 'present', checkout, ...fields });
    const groups = groupVolumes(
      [
        of('portler-c', DEMO_SEARCH.dir, DEMO_SEARCH.checkout),
        of('portler-b', `${HOME}/gone`, { ...linked('worktree', 'gone', DEMO), kind: null }, { ownerFolder: 'gone', source: DEMO }),
        of('portler-a', DEMO),
        volume('portler-site--db', 'db', { owner: 'site', ownerKind: 'name' }),
        volume('portler-x', 'x', { ownerKind: 'unknown' }),
      ],
      HOME,
    );
    const demo = groups.find((group) => group.name === 'demo')!;
    assert.deepEqual(demo.volumes.map((item) => item.fullName), ['portler-a', 'portler-b', 'portler-c']);
    const goneMain = { ownerFolder: 'gone' as const };
    const gone = groupVolumes([of('portler-1', `${HOME}/a-wt`, linked('worktree', 'wt', DEMO, { dir: `${HOME}/a-wt` })), of('portler-2', DEMO, DEMO_MAIN.checkout, goneMain)], HOME);
    assert.equal(gone[0]!.where, 'folder gone  ~/dev/demo', 'whichever volume comes first');
    assert.deepEqual(groups.map((group) => group.name).sort(), ['(labels unread)', 'demo', 'site']);
  });
});

describe('c copies the folder', () => {
  it('of the main checkout on a project row, of the checkout on its row, and on the project screen', async () => {
    const { type, text, copied } = start();
    type('c');
    await settle();
    assert.match(text(), new RegExp(`copied ${DEMO}\n`));
    type(DOWN, DOWN, 'c', ENTER, 'c');
    assert.deepEqual(copied, [DEMO, FLOW, FLOW]);
  });

  it('of a project whose main checkout never ran', () => {
    const { type, copied } = start();
    type('/', ...'game'.split(''), ENTER, 'c');
    assert.deepEqual(copied, [GAME]);
  });

  it('of the owner on a volume row; a production volume has none', () => {
    const { type, text, copied } = start({ first: new VolumesScreen() });
    type(DOWN, 'c', 'G', 'c');
    assert.deepEqual(copied, [`${HOME}/dev/old-app`]);
    assert.match(text(), /knows no folder/);
  });

  it('shows the whole path to select by hand when there is no clipboard', async () => {
    const { type, text } = start({ clipboard: false });
    type('c');
    await settle();
    assert.match(text(), new RegExp(`no clipboard: ${DEMO}\n`));
    assert.ok(text(30, 24).replaceAll('\n', '').includes('.workspaces') === false);
    assert.ok(text(30, 24).replace(/\s/g, '').includes(DEMO), 'wrapped, not cut');
  });

  it('shows all of a long path on a small terminal', async () => {
    const { app, type } = start({ clipboard: false });
    const dir = `/srv/${'long-folder-name/'.repeat(7)}end`;
    app.setSnapshot({ ps: { projects: [project('deep', { dir })], problems: [] }, volumes: VOLUMES, warnings: [] });
    app.render(30, 8);
    app.handleInput('c');
    await settle();
    assert.ok(app.render(30, 8).join('').includes(dir), app.render(30, 8).join('\n'));
    type('q');
  });

  it('drops a late answer after another key', async () => {
    const { type, text, app } = start();
    type('c', 'd');
    await settle();
    assert.ok(app.hasDialog);
    assert.doesNotMatch(text(), /copied/);
  });
});

describe('the clipboard', () => {
  const B64 = Buffer.from('/a/ü').toString('base64');
  async function copy(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, works: string[] = []): Promise<{ ok: boolean; wrote: string; ran: string[] }> {
    const ran: string[] = [];
    let wrote = '';
    const clipboard: Clipboard = { env, platform, write: (data) => (wrote += data), run: async (file, args) => (ran.push([file, ...args].join(' ')), works.includes(file)) };
    return { ok: await copyText('/a/ü', clipboard), wrote, ran };
  }

  it('goes through the terminal and the local tool', async () => {
    assert.deepEqual(await copy({ TERM: 'xterm-256color' }, 'darwin', ['pbcopy']), { ok: true, wrote: `\x1b]52;c;${B64}\x07`, ran: ['pbcopy'] });
    assert.deepEqual((await copy({ TERM: 'xterm', WAYLAND_DISPLAY: 'w' }, 'linux')).ran, ['wl-copy']);
    assert.deepEqual((await copy({ TERM: 'xterm', DISPLAY: ':0' }, 'linux')).ran, ['xclip -selection clipboard']);
    assert.deepEqual((await copy({ TERM: 'xterm', WSL_DISTRO_NAME: 'U', DISPLAY: ':0' }, 'linux')).ran, ['clip.exe']);
  });

  it('uses only the terminal over SSH, so it never fills the far machine\'s clipboard', async () => {
    const result = await copy({ TERM: 'xterm', SSH_CONNECTION: 'x', DISPLAY: ':10' }, 'darwin', ['pbcopy']);
    assert.deepEqual(result, { ok: true, wrote: `\x1b]52;c;${B64}\x07`, ran: [] });
  });

  it('hands the text to tmux, and falls back to the escape when tmux does not take it', async () => {
    const env = { TERM: 'tmux-256color', TMUX: '/tmp/x,1,0', SSH_TTY: '/dev/pts/1' };
    assert.deepEqual(await copy(env, 'linux', ['tmux']), { ok: true, wrote: '', ran: ['tmux load-buffer -w -'] });
    assert.deepEqual(await copy(env, 'linux'), { ok: false, wrote: `\x1b]52;c;${B64}\x07`, ran: ['tmux load-buffer -w -'] });
  });

  it('says so when nothing takes it', async () => {
    assert.equal((await copy({ TERM: 'linux' }, 'linux')).ok, false);
    assert.equal((await copy({ TERM: 'dumb' }, 'darwin')).ok, false);
    assert.equal((await copy({ TERM: 'xterm-256color', TERM_PROGRAM: 'Apple_Terminal' }, 'darwin')).ok, false);
    assert.equal((await copy({ TERM: 'xterm-256color', VTE_VERSION: '6800' }, 'linux')).ok, false);
  });

  it('never waits for a tool that hangs, is missing, fails or closes its input', async () => {
    const started = Date.now();
    assert.equal(await runTool(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 'x', 200), false);
    assert.ok(Date.now() - started < 5_000);
    assert.equal(await runTool('portler-no-such-tool', [], 'x'), false);
    assert.equal(await runTool(process.execPath, ['-e', 'process.exit(3)'], 'x'.repeat(200_000), 10_000), false);
    assert.equal(await runTool(process.execPath, ['-e', "process.stdin.on('data', (d) => process.exit(String(d) === 'x' ? 0 : 1))"], 'x', 10_000), true);
  });
});

describe('key hints', () => {
  it('break between hints, never inside one', () => {
    assert.deepEqual(keyLines('enter open  u up  d down', 18, 2), ['enter open  u up', 'd down']);
    assert.deepEqual(keyLines('enter open  u up  d down', 18, 1), ['enter open  u up  d down']);
  });
});
