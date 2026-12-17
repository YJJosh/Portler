// Made-up output of `portler ps --all --json` and `portler volumes --all --json`, in the shape the docs give.
import type { Project, PsAll, Service, Volume, VolumesAll } from '../src/data.ts';

export const HOME = '/home/dev';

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
  return service(name, { mode: 'local', pid: 100, status: 'running', via: 'pid', startedAt: '2026-12-17T08:00:00.000Z', ...fields });
}

export function project(name: string, fields: Partial<Project> = {}): Project {
  return {
    name,
    dir: `${HOME}/dev/${name}`,
    folder: 'present',
    status: 'stopped',
    config: { file: `${HOME}/dev/${name}/portler.yml`, error: null },
    projectUrl: null,
    lastUpAt: '2026-12-17T08:00:00.000Z',
    services: [],
    problems: [],
    ...fields,
  };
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
