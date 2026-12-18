// Made-up output of `portler ps --all --json` and `portler volumes --all --json`, in the shape the docs give.
import path from 'node:path';
import type { Checkout, Project, PsAll, Service, Volume, VolumesAll } from '../src/data.ts';

export const HOME = '/home/dev';

/** `checkout` of a main checkout, as Portler prints it. */
export function mainCheckout(dir: string, project = path.basename(dir)): Checkout {
  return { kind: 'main', dir, name: null, project, main: dir, source: null, sourceName: null, target: false };
}

/** `checkout` of a git worktree or Workler workspace made from `main` (or from the workspace `source` names). */
export function linked(kind: 'worktree' | 'workspace', name: string, main: string, fields: Partial<Checkout> = {}): Checkout {
  return { kind, dir: `${main}/${name}`, name, project: path.basename(main), main, source: main, sourceName: null, target: false, ...fields };
}

export function service(name: string, fields: Partial<Service> = {}): Service {
  return {
    name,
    mode: null,
    prod: false,
    pid: null,
    status: 'stopped',
    via: null,
    port: null,
    url: null,
    shared: null,
    container: null,
    image: null,
    volumeSet: null,
    share: null,
    startedAt: null,
    ...fields,
  };
}

export function running(name: string, fields: Partial<Service> = {}): Service {
  return service(name, { mode: 'local', runMode: 'local', pid: 100, status: 'running', via: 'pid', startedAt: '2026-12-17T08:00:00.000Z', ...fields });
}

export function project(name: string, fields: Partial<Project> = {}): Project {
  return {
    name,
    dir: `${HOME}/dev/${name}`,
    folder: 'present',
    checkout: fields.folder === 'gone' ? null : mainCheckout(fields.dir ?? `${HOME}/dev/${name}`, name),
    status: 'stopped',
    config: { file: `${HOME}/dev/${name}/portler.yml`, error: null },
    projectUrl: null,
    lastUpAt: '2026-12-17T08:00:00.000Z',
    services: [],
    problems: [],
    ...fields,
  };
}

function volumeCheckout({ owner, ownerKind, ownerFolder, source }: Partial<Volume>): Checkout | null {
  if (ownerKind !== 'folder' || !owner) return null;
  if (ownerFolder !== 'gone') return mainCheckout(owner);
  return source ? { ...linked('worktree', path.basename(owner), source), dir: owner, kind: null } : null;
}

export function volume(fullName: string, name: string, fields: Partial<Volume> = {}): Volume {
  return {
    fullName,
    name,
    volumeSet: fullName.includes('--') ? fullName.slice(fullName.indexOf('--') + 2) : null,
    owner: null,
    ownerKind: null,
    ownerFolder: null,
    source: null,
    checkout: volumeCheckout(fields),
    size: '1MB',
    use: 'none',
    users: [],
    ...fields,
  };
}

export const TODO = project('todo', {
  status: 'running',
  services: [
    running('db', { mode: 'docker', port: 51013, url: 'http://localhost:51013', container: 'portler-todo-abc-db', volumeSet: 'work-123', share: 'tailscale' }),
    running('api', { port: 51012, url: 'http://localhost:51012', share: 'tailscale' }),
  ],
});
export const SHOP = project('shop', {
  status: 'running',
  services: [running('web', { port: 51020, url: 'http://localhost:51020' }), service('worker', { port: 51021 })],
});
export const OLD = project('old-app', { services: [service('app')] });
export const GONE = project('blog', { folder: 'gone' });

export const PS: PsAll = { projects: [OLD, GONE, SHOP, TODO], problems: [] };

export const VOLUMES: VolumesAll = {
  engine: { name: 'docker', reachable: true, error: null },
  problems: [],
  volumes: [
    volume('portler-todo-abc-db-data--work-123', 'db-data', {
      owner: TODO.dir,
      ownerKind: 'folder',
      ownerFolder: 'present',
      use: 'running',
      users: [{ container: 'portler-todo-abc-db', state: 'running', project: TODO.dir, service: 'db' }],
    }),
    volume('portler-todo-abc-db-data', 'db-data', { owner: TODO.dir, ownerKind: 'folder', ownerFolder: 'present' }),
    volume('portler-todo-abc-db-data--baseline', 'db-data', { owner: TODO.dir, ownerKind: 'folder', ownerFolder: 'present' }),
    volume('portler-old-app-def-cache', 'cache', {
      owner: OLD.dir,
      ownerKind: 'folder',
      ownerFolder: 'present',
      use: 'stopped',
      users: [{ container: 'portler-old-app-def-cache', state: 'exited', project: OLD.dir, service: 'cache' }],
    }),
    volume('portler-blog-ghi-data', 'data', { owner: GONE.dir, ownerKind: 'folder', ownerFolder: 'gone' }),
    volume('portler-todo-wt-jkl-db-data', 'db-data', { owner: `${HOME}/dev/todo-wt`, ownerKind: 'folder', ownerFolder: 'gone', source: TODO.dir }),
    volume('portler-site--website', 'website', { volumeSet: null, owner: 'site', ownerKind: 'name' }),
  ],
};

/** A project with a main checkout, a Git worktree, a Workler workspace, and a workspace made inside that one. */
export const DEMO = `${HOME}/dev/demo`;
export const FLOW = `${DEMO}/.workspaces/checkout-flow`;
const demo = (name: string, dir: string, checkout: Checkout, status: 'running' | 'stopped'): Project =>
  project(name, { dir, checkout: { ...checkout, dir }, status, config: { file: `${dir}/portler.yml`, error: null }, services: [status === 'running' ? running('web') : service('web')] });
export const DEMO_MAIN = demo('demo', DEMO, mainCheckout(DEMO), 'running');
export const DEMO_FLOW = demo('demo', FLOW, linked('workspace', 'checkout-flow', DEMO), 'running');
export const DEMO_NESTED = demo('demo', `${FLOW}/.workspaces/try-2`, linked('workspace', 'try-2', DEMO, { source: FLOW, sourceName: 'checkout-flow' }), 'stopped');
export const DEMO_SEARCH = demo('demo', `${HOME}/dev/demo-search`, linked('worktree', 'search', DEMO), 'running');
/** Its main checkout never ran. */
export const GAME = `${HOME}/projects/game`;
export const GAME_WS = project('t3-c29f', { dir: `${GAME}/.workspaces/t3-c29f`, checkout: linked('workspace', 't3-c29f', GAME, { dir: `${GAME}/.workspaces/t3-c29f` }), status: 'running', services: [running('web')] });
export const GROUPS: PsAll = { projects: [GONE, DEMO_SEARCH, GAME_WS, DEMO_NESTED, DEMO_FLOW, DEMO_MAIN], problems: [] };
