import assert from 'node:assert/strict';
import { visibleWidth } from '@earendil-works/pi-tui';
import { describe, it } from 'node:test';
import os from 'node:os';
import type { Plan } from '../src/commands.ts';
import { App, type Host, type Screen } from '../src/ui/app.ts';
import { ProjectListScreen, ProjectScreen, VolumesScreen } from '../src/ui/screens.ts';
import { makeTheme, PLAIN_THEME } from '../src/ui/theme.ts';
import { parsePsAll } from '../src/data.ts';
import { HOME, PS, TODO, VOLUMES, project, running, service, volume } from './fixtures.ts';

const ESC = '\x1b';
const DOWN = '\x1b[B';
const ENTER = '\r';

class FakeHost implements Host {
  readonly home = HOME;
  runs: Plan[] = [];
  quitWith: number | undefined;
  reloads = 0;
  async run(plan: Plan): Promise<number> {
    this.runs.push(plan);
    return 0;
  }
  async reload(): Promise<void> {
    this.reloads += 1;
  }
  quit(code: number): void {
    this.quitWith = code;
  }
  requestRender(): void {}
  copied: string[] = [];
  clipboard = true;
  async copy(text: string): Promise<boolean> {
    this.copied.push(text);
    return this.clipboard;
  }
}

function start(first: Screen = new ProjectListScreen()): { app: App; host: FakeHost } {
  const host = new FakeHost();
  const app = new App(host, PLAIN_THEME, first);
  app.setSnapshot({ ps: PS, volumes: VOLUMES, warnings: [] });
  return { app, host };
}

function text(app: App, width = 100, height = 24): string {
  return app.render(width, height).join('\n');
}

/** Keys typed one by one: the terminal draws a frame after each. */
function type(app: App, ...keys: string[]): void {
  for (const key of keys) {
    app.handleInput(key);
    app.render(100, 24);
  }
}

describe('project list', () => {
  it('lists running projects first, each with its checkouts, services, volume set and share', () => {
    const { app } = start();
    const lines = app.render(100, 24);
    assert.match(lines[2]!, /INSTANCE\s+STATUS\s+SERVICES\s+SET\s+SHARE\s+WHERE/);
    assert.match(lines[3]!, /^> ▾ shop\s+1 of 1 running\s+~\/dev\/shop/);
    assert.match(lines[4]!, /^ {6}main\s+running\s+1\/2\s+-\s+-\s+main checkout/);
    assert.match(lines[6]!, /^ {6}main\s+running\s+2\/2\s+work-123\s+tailscale\s+main checkout/);
    assert.match(text(app), /▸ blog\s+stopped\s+folder gone {2}~\/dev\/blog/);
    assert.match(lines.at(-1)!, /R reload/);
    assert.equal(lines.length, 24);
  });

  it('fits a narrow terminal by cutting the folder, then dropping columns, never wider than the width', () => {
    const { app } = start();
    for (const width of [60, 40, 24]) {
      for (const line of app.render(width, 20)) assert.ok(visibleWidth(line) <= width, `${width}: "${line}"`);
    }
    assert.doesNotMatch(app.render(40, 20).join('\n'), /WHERE/);
  });

  it('filters by name or folder', () => {
    const { app } = start();
    type(app, '/', 'o', 'l', 'd', ENTER);
    assert.match(text(app), /> ▾ old-app/);
    assert.doesNotMatch(text(app), /todo/);
    assert.match(text(app), /filter: old/);
    type(app, ESC);
    assert.match(text(app), /todo/);
  });

  it('asks before down, then runs portler down in the project folder', () => {
    const { app, host } = start();
    type(app, DOWN, DOWN, DOWN, 'd');
    assert.match(text(app), /Stop todo \(2 services\)\?/);
    assert.match(text(app), /\$ cd ~\/dev\/todo && portler down/);
    type(app, 'n');
    assert.equal(host.runs.length, 0);
    type(app, 'd', 'y');
    assert.deepEqual(host.runs[0]!.steps, [{ cwd: TODO.dir, args: ['down'] }]);
  });

  it('shows why an action is refused instead of running it', () => {
    const { app, host } = start();
    type(app, 'G', 'd');
    assert.match(text(app), /old-app is not running/);
    assert.equal(host.runs.length, 0);
  });

  it('opens a project with enter or a click on the selected row, and quits with q', () => {
    const { app, host } = start();
    const screen = (): Screen => app.screen;
    type(app, DOWN, ENTER);
    assert.ok(screen() instanceof ProjectScreen);
    type(app, ESC);
    assert.ok(screen() instanceof ProjectListScreen);
    text(app);
    app.click(7);
    assert.ok(screen() instanceof ProjectListScreen, 'the first click selects');
    app.click(7);
    assert.ok(screen() instanceof ProjectScreen);
    assert.equal((app.screen as ProjectScreen).dir, `${HOME}/dev/blog`);
    type(app, ESC, 'q');
    assert.equal(host.quitWith, 0);
  });
});

describe('project screen', () => {
  it('shows services, the volume set and share it runs with, and the command u runs', () => {
    const { app } = start(new ProjectScreen(TODO.dir));
    const screen = text(app);
    assert.match(screen, /todo\s+running\s+~\/dev\/todo/);
    assert.match(screen, /\[ \] db\s+docker\s+running\s+51013\s+http:\/\/localhost:51013/);
    assert.match(screen, /Volume set\s+work-123/);
    assert.match(screen, /Share\s+tailscale/);
  });

  it('picks an existing volume set, then asks before it stops the stack for up', () => {
    const { app, host } = start(new ProjectScreen(TODO.dir));
    type(app, DOWN, DOWN, ENTER);
    assert.match(text(app), /Volume set for the next up/);
    assert.match(text(app), /> work-123\s+in use now/);
    assert.match(text(app), /baseline/);
    type(app, 'k', ENTER);
    assert.match(text(app), /work-123 -> baseline/);
    assert.match(text(app), /u runs: portler down && portler up -d --volume-set baseline --share tailscale/);
    type(app, 'u');
    assert.match(text(app), /Stop todo and start it again with volume set baseline\?/);
    type(app, 'y');
    assert.deepEqual(host.runs[0]!.steps.map((step) => step.args), [['down'], ['up', '-d', '--volume-set', 'baseline', '--share', 'tailscale']]);
  });

  it('makes a new volume set from a typed name, and refuses a name Portler would refuse', () => {
    const { app } = start(new ProjectScreen(`${HOME}/dev/old-app`));
    type(app, DOWN, ENTER);
    assert.match(text(app), /> base\s+no --volume-set/);
    type(app, DOWN, ENTER);
    assert.match(text(app), /Name of the new volume set/);
    type(app, 'B', 'a', 'd', ENTER);
    assert.match(text(app), /a-z, 0-9, _ \. and -/);
    type(app, '\x7f', '\x7f', '\x7f', ...'x-1'.split(''), ENTER);
    assert.match(text(app), /Volume set\s+- -> x-1/);
    assert.match(text(app), /u runs: portler up -d --volume-set x-1/);
  });

  it('picks a share target or an IP address', (t) => {
    t.mock.method(os, 'networkInterfaces', () => ({ en0: [{ address: '192.168.1.20' }] }));
    const { app } = start(new ProjectScreen(`${HOME}/dev/old-app`));
    type(app, DOWN, DOWN, ENTER);
    assert.match(text(app), /Share with a network on the next up/);
    type(app, DOWN, DOWN, DOWN, ENTER, ...'192.168.1.20'.split(''), ENTER);
    assert.match(text(app), /u runs: portler up -d --share 192.168.1.20/);
  });

  it('starts only the picked services', () => {
    const { app, host } = start(new ProjectScreen(`${HOME}/dev/shop`));
    type(app, DOWN, ' ', 'u');
    assert.deepEqual(host.runs[0]!.steps[0]!.args, ['restart', 'worker']);
  });

  it('follows the logs of the service under the cursor', () => {
    const { app, host } = start(new ProjectScreen(TODO.dir));
    type(app, DOWN, 'l');
    assert.deepEqual(host.runs[0]!.steps[0]!.args, ['logs', 'api', '--follow', '--tail', '100']);
  });

  it('for a folder that never ran, starts all services and says why it cannot list them', () => {
    const { app, host } = start(new ProjectScreen(`${HOME}/dev/fresh`, { upOnly: true }));
    assert.match(text(app), /all services in portler.yml/);
    assert.match(text(app), /esc quit/);
    type(app, 'u');
    assert.deepEqual(host.runs[0]!.steps, [{ cwd: `${HOME}/dev/fresh`, args: ['up', '-d'] }]);
    type(app, ESC);
    assert.equal(host.quitWith, 0);
  });
});

describe('all volumes', () => {
  it('lists every volume under its project, with set, use and checkout, projects in use first', () => {
    const { app } = start(new VolumesScreen());
    const lines = app.render(120, 24);
    assert.match(lines[0]!, /All volumes\s+7 Portler volumes, 5 unused/);
    assert.match(lines[3]!, /^> ▾ old-app\s+1 volume, 1 in use\s+~\/dev\/old-app/);
    assert.match(lines[4]!, /^ {6}cache\s+base\s+stopped\s+1MB\s+main$/);
    assert.match(lines[5]!, /▾ todo\s+4 volumes, 1 in use\s+~\/dev\/todo/);
    assert.match(lines[9]!, /db-data\s+base\s+none\s+1MB\s+todo-wt \(folder gone\)/, 'a gone checkout stays under its project');
    assert.match(lines.join('\n'), /▸ blog\s+1 volume, none in use\s+folder gone {2}~\/dev\/blog/);
    assert.match(lines.join('\n'), /▸ site\s+1 volume, none in use\s+production name/);
    type(app, '/', ...'work-123'.split(''), ENTER, DOWN);
    const shown = app.render(160, 24).join('\n');
    assert.match(shown, /of ~\/dev\/todo {2}used by portler-todo-abc-db \(running, db\)/);
  });

  it('refuses to remove a volume in use, and asks before removing an unused one', () => {
    const { app, host } = start(new VolumesScreen());
    type(app, 'x');
    assert.match(text(app, 120), /Pick one volume/);
    type(app, '/', ...'work-123'.split(''), ENTER, DOWN, 'x');
    assert.match(text(app, 120), /in use by portler-todo-abc-db/);
    type(app, ESC, '/', ...'baseline'.split(''), ENTER, DOWN, 'x');
    assert.match(text(app, 120), /Delete volume portler-todo-abc-db-data--baseline/);
    type(app, 'y');
    assert.deepEqual(host.runs[0]!.steps, [{ cwd: TODO.dir, args: ['volumes', 'remove', 'portler-todo-abc-db-data--baseline'] }]);
  });

  it('says when Docker cannot be asked', () => {
    const { app } = start(new VolumesScreen());
    app.setSnapshot({ ps: PS, volumes: undefined, warnings: ['portler volumes --all --json: Cannot connect to the Docker daemon'] });
    app.snapshot!.volumes = undefined;
    assert.match(text(app), /volumes cannot be listed/);
    assert.match(text(app), /Cannot connect to the Docker daemon/);
  });
});

describe('after review', () => {
  it('runs nothing while the lists are read', () => {
    const { app, host } = start();
    app.setSnapshot({ ps: PS, volumes: undefined, warnings: [], volumesLoading: true }, undefined, true);
    type(app, DOWN, 'd');
    assert.match(text(app), /Still reading/);
    assert.equal(host.runs.length, 0);
  });

  it('drops a pending question when the lists change under it', () => {
    const { app, host } = start();
    type(app, DOWN, DOWN, DOWN, 'd');
    assert.match(text(app), /Stop todo/);
    app.setSnapshot({ ps: PS, volumes: VOLUMES, warnings: [] });
    assert.match(text(app), /The lists changed/);
    type(app, 'y');
    assert.equal(host.runs.length, 0);
  });

  it('keeps what a failed down and up would have started as the choice for another try', async () => {
    const { app, host } = start(new ProjectScreen(`${HOME}/dev/todo`));
    host.run = async (plan) => {
      host.runs.push(plan);
      return 1;
    };
    const screen = app.screen as ProjectScreen;
    type(app, DOWN, DOWN, DOWN, ENTER);
    const off = app.render(100, 24).findIndex((line) => /^ {2}off/.test(line) || /^> off/.test(line));
    assert.ok(off > 0, text(app));
    app.click(off);
    type(app, 'u', 'y');
    assert.equal(host.runs.length, 1);
    await new Promise((resolve) => setImmediate(resolve));
    // The stack is down now; the next u starts it on the set it ran with, unshared.
    const stopped = { ...TODO, status: 'stopped' as const, services: TODO.services.map((item) => ({ ...item, status: 'stopped' as const, share: null })) };
    app.setSnapshot({ ps: { ...PS, projects: PS.projects.map((item) => (item.dir === TODO.dir ? stopped : item)) }, volumes: VOLUMES, warnings: [] });
    assert.deepEqual(screen.choice(app), { services: [], volumeSet: 'work-123', share: null });
    assert.match(text(app), /u runs: portler down && portler up -d --volume-set work-123/);
  });

  it('runs the failed relaunch again until one succeeds, with its --prod and --image pins', async () => {
    const prod = project('p', { status: 'running', services: [running('db', { prod: true, mode: 'docker', container: 'p-db', image: 'pg@1' }), running('api', { prod: true })] });
    const screen = new ProjectScreen(prod.dir);
    const { app, host } = start(screen);
    const volumes = [volume('portler-p-x-data', 'data', { owner: prod.dir, ownerKind: 'folder', ownerFolder: 'present', users: [{ container: 'p-db', state: 'running', project: prod.dir, service: 'db' }] })];
    app.setSnapshot({ ps: { projects: [prod], problems: [] }, volumes: { ...VOLUMES, volumes }, warnings: [] });
    let code = 1;
    host.run = async (plan) => {
      host.runs.push(plan);
      return code;
    };
    type(app, DOWN, DOWN, ENTER, DOWN, ENTER, 'n', 'e', 'w', '1', ENTER);
    assert.match(text(app), /base -> new1/);
    const stopped = { ...prod, status: 'stopped' as const, services: [service('db', { mode: 'docker' }), service('api')] };
    for (const snapshot of [prod, stopped, stopped]) {
      app.setSnapshot({ ps: { projects: [snapshot], problems: [] }, volumes: { ...VOLUMES, volumes }, warnings: [] });
      type(app, 'u', 'y');
      await new Promise((resolve) => setImmediate(resolve));
    }
    const last = host.runs.map((run) => run.steps.map((step) => step.args));
    assert.equal(last.length, 3);
    for (const run of last) assert.deepEqual(run, [['down'], ['up', '-d', '--prod', '--image', 'db=pg@1', '--volume-set', 'new1']]);
    code = 0;
    type(app, 'u', 'y');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(host.runs.at(-1)!.steps.map((step) => step.args), [['down'], ['up', '-d', '--prod', '--image', 'db=pg@1', '--volume-set', 'new1']]);
    // After a success, u plans from what runs again.
    assert.doesNotMatch(text(app), /u runs: portler down/);
  });

  it('keeps the retry while the list on screen is still the one from before the failure', async () => {
    const { app, host } = start(new ProjectScreen(`${HOME}/dev/todo`));
    host.run = async (plan) => {
      host.runs.push(plan);
      return 1;
    };
    type(app, DOWN, DOWN, DOWN, ENTER);
    const off = app.render(100, 24).findIndex((line) => /^ {2}off/.test(line) || /^> off/.test(line));
    app.click(off);
    type(app, 'u', 'y');
    await new Promise((resolve) => setImmediate(resolve));
    // Before the reload after the run lands, todo still looks fully running.
    assert.match(text(app), /u runs: portler down && portler up -d/);
  });

  it('clears the picks with backspace, so u on a crashed stack starts it as it ran', () => {
    const crashed = project('cr', { services: [service('db', { status: 'dead' })] });
    const { app } = start(new ProjectScreen(crashed.dir));
    app.setSnapshot({ ps: { projects: [crashed], problems: [] }, volumes: VOLUMES, warnings: [] });
    type(app, DOWN, DOWN, ENTER);
    const off = app.render(100, 24).findLastIndex((line) => /off/.test(line));
    app.click(off);
    type(app, 'u');
    assert.match(text(app), /backspace clears the picks/);
    type(app, '\x7f');
    assert.match(text(app), /u runs: portler restart/);
    assert.match(text(app), /r restart/);
  });

  it('keeps the guard for a row that left the list through a reload with R', () => {
    const { app, host } = start();
    type(app, 'G');
    app.setSnapshot({ ps: { projects: PS.projects.slice(1), problems: [] }, volumes: VOLUMES, warnings: [] });
    type(app, 'R', 'r');
    assert.match(text(app), /left the list/);
    assert.equal(host.runs.length, 0);
  });

  it('forgets the failed relaunch once its services run again by another way', async () => {
    const prod = project('p', { status: 'running', services: [running('db', { prod: true, mode: 'docker', container: 'p-db', image: 'pg@1' }), running('api', { prod: true })] });
    const { app, host } = start(new ProjectScreen(prod.dir));
    const volumes = [volume('portler-p-x-data', 'data', { owner: prod.dir, ownerKind: 'folder', ownerFolder: 'present', users: [{ container: 'p-db', state: 'running', project: prod.dir, service: 'db' }] })];
    app.setSnapshot({ ps: { projects: [prod], problems: [] }, volumes: { ...VOLUMES, volumes }, warnings: [] });
    host.run = async (plan) => {
      host.runs.push(plan);
      return 1;
    };
    type(app, DOWN, DOWN, ENTER, DOWN, ENTER, 'n', 'e', 'w', '1', ENTER, 'u', 'y');
    await new Promise((resolve) => setImmediate(resolve));
    const back = { ...prod, services: prod.services.map((item) => ({ ...item, volumeSet: 'new1' })) };
    const onNew = [volume('portler-p-x-data--new1', 'data', { owner: prod.dir, ownerKind: 'folder', ownerFolder: 'present', users: [{ container: 'p-db', state: 'running', project: prod.dir, service: 'db' }] })];
    app.setSnapshot({ ps: { projects: [back], problems: [] }, volumes: { ...VOLUMES, volumes: onNew }, warnings: [] });
    assert.doesNotMatch(text(app), /u runs: portler down/);
  });

  it('refuses an action when the selected project left the list, and acts after it is shown', () => {
    const { app, host } = start();
    type(app, 'G');
    assert.match(text(app), /> ▸ old-app/);
    app.setSnapshot({ ps: { projects: PS.projects.slice(1), problems: [] }, volumes: VOLUMES, warnings: [] });
    // A frame drawn in between does not hide that the row left.
    text(app);
    type(app, 'd');
    assert.match(text(app), /left the list/);
    // The second press acts on the row now shown: blog, whose folder is gone.
    type(app, 'd');
    assert.match(text(app), /blog's folder is gone/);
    assert.equal(host.runs.length, 0);
  });

  it('takes no y typed together with the key that opened the question', () => {
    const { app, host } = start(new VolumesScreen());
    app.setSnapshot({ ps: PS, volumes: { ...VOLUMES, volumes: [volume('portler-todo-1-d--x', 'd', { owner: TODO.dir, ownerKind: 'folder', ownerFolder: 'present' })] }, warnings: [] });
    type(app, ' ', DOWN);
    app.handleInput('x');
    app.handleInput('y');
    assert.equal(host.runs.length, 0);
    for (const [width, height] of [[100, 1], [45, 2]] as const) {
      assert.doesNotMatch(app.render(width, height).join('\n'), /y yes/, `${width}x${height}`);
      app.handleInput('y');
      assert.equal(host.runs.length, 0, `${width}x${height}`);
    }
  });

  it('takes no y for a confirm whose question does not fit', () => {
    const { app, host } = start(new VolumesScreen());
    const long = 'portler-todo-1ldyapf-db-data--feature-billing-export-v2';
    app.setSnapshot({ ps: PS, volumes: { ...VOLUMES, volumes: [volume(long, 'db-data', { owner: TODO.dir, ownerKind: 'folder', ownerFolder: 'present' })] }, warnings: [] });
    type(app, ' ', DOWN, 'x');
    assert.match(app.render(20, 5).at(-1)!, /too small/);
    type(app, 'y');
    assert.equal(host.runs.length, 0);
    app.render(100, 24);
    type(app, 'y');
    assert.equal(host.runs.length, 1);
  });

  it('acts on the selected project after a reload sorted the list, before it is drawn again', () => {
    const { app, host } = start();
    type(app, 'G');
    assert.match(text(app), /> ▸ old-app/);
    const started = { ...PS.projects[0]!, status: 'running' as const, services: [running('app')] };
    app.setSnapshot({ ps: { projects: [started, ...PS.projects.slice(1)], problems: [] }, volumes: VOLUMES, warnings: [] });
    type(app, 'r', 'y');
    assert.equal(host.runs.at(-1)!.steps[0]!.cwd, started.dir);
  });

  it('runs nothing after a reload failed, as the lists may be old', () => {
    const { app, host } = start();
    app.setSnapshot(undefined, 'docker did not answer');
    type(app, 'r');
    assert.equal(host.runs.length, 0);
    assert.match(text(app), /could not be read again/);
  });

  it('keeps the question of a long confirm on a short screen', () => {
    const { app } = start(new VolumesScreen());
    const long = 'portler-todo-1ldyapf-db-data--feature-billing-export-v2';
    app.setSnapshot({ ps: PS, volumes: { ...VOLUMES, volumes: [volume(long, 'db-data', { owner: TODO.dir, ownerKind: 'folder', ownerFolder: 'present' })] }, warnings: [] });
    type(app, ' ', DOWN, 'x');
    const lines = app.render(30, 8);
    assert.equal(lines.length, 8);
    assert.match(lines.join('\n'), /Delete volume/);
    assert.match(lines.at(-1)!, /terminal too small/, 'no yes to a command that does not show');
    assert.match(app.render(30, 14).at(-1)!, /y yes/);
  });

  it('never draws more lines than the screen has, for a picker or a long confirm', () => {
    for (const height of [5, 6]) {
      const { app } = start(new ProjectScreen(`${HOME}/dev/old-app`));
      type(app, DOWN, DOWN, ENTER);
      const lines = app.render(80, height);
      assert.equal(lines.length, height, lines.join('\n'));
      const shown = lines.findLastIndex((line) => /^> /.test(line));
      assert.ok(shown >= 0, lines.join('\n'));
      app.click(shown);
      assert.equal(app.hasDialog, false);
    }
    const { app } = start(new VolumesScreen());
    const long = 'portler-todo-1ldyapf-db-data--feature-billing-export-v2';
    app.setSnapshot({ ps: PS, volumes: { ...VOLUMES, volumes: [volume(long, 'db-data', { owner: TODO.dir, ownerKind: 'folder', ownerFolder: 'present' })] }, warnings: [] });
    type(app, ' ', DOWN, 'x');
    const lines = app.render(40, 8);
    assert.equal(lines.length, 8);
    assert.match(lines.join('\n'), /Delete volume/);
  });

  it('takes a pasted name in the input dialog', (t) => {
    t.mock.method(os, 'networkInterfaces', () => ({ utun4: [{ address: '100.64.0.7' }] }));
    const { app } = start(new ProjectScreen(`${HOME}/dev/old-app`));
    type(app, DOWN, DOWN, ENTER);
    const ip = app.render(100, 24).findIndex((line) => /an IP address/.test(line));
    app.click(ip);
    app.handleInput('\x1b[200~100.64.0.7\n\x1b[201~');
    assert.match(text(app), /> 100\.64\.0\.7_/);
    type(app, ENTER);
    assert.match(text(app), /u runs: portler up -d --share 100\.64\.0\.7/);
  });

  it('wraps a question so a long volume name stays readable', () => {
    const { app } = start(new VolumesScreen());
    const long = 'portler-todo-1ldyapf-db-data--feature-billing-export-v2';
    app.setSnapshot({ ps: PS, volumes: { ...VOLUMES, volumes: [volume(long, 'db-data', { owner: TODO.dir, ownerKind: 'folder', ownerFolder: 'present' })] }, warnings: [] });
    type(app, ' ', DOWN, 'x');
    const shown = app.render(50, 24).join('');
    assert.ok(shown.replace(/\s+/g, '').includes(`Deletevolume${long}`), shown);
  });

  it('picks the clicked option, at any terminal height', () => {
    for (const height of [17, 24, 40]) {
      const { app } = start(new ProjectScreen(`${HOME}/dev/old-app`));
      type(app, DOWN, DOWN, ENTER);
      const lines = app.render(95, height);
      const tailscale = lines.findIndex((line) => /^ {2}tailscale {2}/.test(line));
      assert.ok(tailscale > 0, `${height}: ${lines.join('\n')}`);
      app.click(tailscale);
      assert.match(text(app, 95, height), /u runs: portler up -d --share tailscale/, String(height));
    }
  });

  it('keeps the cursor in view with many services, and windows a long picker', () => {
    const many = project('many', { services: Array.from({ length: 30 }, (_, index) => service(`svc${index}`)) });
    const sets = Array.from({ length: 20 }, (_, index) => volume(`portler-many-x-d--s${index}`, 'd', { volumeSet: `s${index}`, owner: many.dir, ownerKind: 'folder', ownerFolder: 'present' }));
    const { app } = start(new ProjectScreen(many.dir));
    app.setSnapshot({ ps: { projects: [many], problems: [] }, volumes: { ...VOLUMES, volumes: sets }, warnings: [] });
    type(app, ...Array<string>(30).fill(DOWN));
    assert.match(text(app, 80, 24), /> Volume set/);
    type(app, ENTER, 'G');
    const screen = app.render(80, 24);
    assert.equal(screen.length, 24);
    assert.match(screen.join('\n'), /\(1\/22\)/);
      // A click below the shown options (the key hints) picks nothing hidden.
    app.click(23);
    assert.match(text(app, 80, 24), /\(1\/22\)/);
  });

  it('keeps the selection on the same project when a reload sorts the list again', () => {
    const { app } = start();
    type(app, 'G');
    assert.match(text(app), /> ▸ old-app/);
    const started = { ...PS.projects[0]!, status: 'running' as const, services: [running('app')] };
    app.setSnapshot({ ps: { projects: [started, ...PS.projects.slice(1)], problems: [] }, volumes: VOLUMES, warnings: [] });
    assert.match(text(app), /> ▸ old-app\s+1 of 1 running/);
  });

  it('takes an existing set named "new" as that set', () => {
    const named = project('n', { services: [service('db')] });
    const { app } = start(new ProjectScreen(named.dir));
    app.setSnapshot({ ps: { projects: [named], problems: [] }, volumes: { ...VOLUMES, volumes: [volume('portler-n-x-d--new', 'd', { volumeSet: 'new', owner: named.dir, ownerKind: 'folder', ownerFolder: 'present' })] }, warnings: [] });
    type(app, DOWN, ENTER, DOWN, ENTER);
    assert.match(text(app), /u runs: portler up -d --volume-set new/);
  });

  it('shows control characters from the JSON as "?"', () => {
    const ps = parsePsAll({ projects: [{ ...project('evil\u001b[2J', { dir: '/x/evil', config: { file: null, error: null } }), services: [running('web')] }], problems: [] });
    const { app } = start();
    app.setSnapshot({ ps, volumes: VOLUMES, warnings: [] });
    assert.match(text(app), /evil\?\[2J/);
    assert.doesNotMatch(text(app), /\u001b\[2J/);
  });
});

describe('theme', () => {
  it('drops colors for NO_COLOR and keeps inverse for the selection', () => {
    const plain = makeTheme({ NO_COLOR: '1' });
    assert.equal(plain.green('x'), 'x');
    assert.equal(plain.inverse('x'), '\x1b[7mx\x1b[27m');
    assert.equal(makeTheme({}).green('x'), '\x1b[32mx\x1b[39m');
  });

  it('uses ASCII for the ellipsis and the rule without a UTF-8 locale', () => {
    assert.equal(makeTheme({ LANG: 'en_US.UTF-8' }).ellipsis, '…');
    assert.equal(makeTheme({ LC_ALL: 'C', LANG: 'en_US.UTF-8' }).ellipsis, '~');
    assert.equal(makeTheme({}).rule, '-');
  });
});
