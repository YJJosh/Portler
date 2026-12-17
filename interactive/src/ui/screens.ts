import path from 'node:path';
import {
  planDown,
  planLogs,
  planRemoveVolume,
  planRestart,
  planUp,
  setNameProblem,
  shareTargetProblem,
  shellQuote,
  planRetry,
  type Outcome,
  type Plan,
  type Relaunch,
  type UpChoice,
} from '../commands.ts';
import {
  currentSettings,
  matchesFilter,
  projectRow,
  runningServices,
  setLabel,
  shortPath,
  sortProjects,
  sortVolumes,
  volumeProject,
  volumeRow,
  volumeSetsFor,
  type Project,
  type Volume,
} from '../data.ts';
import type { App, PickerOption, Screen } from './app.ts';
import { fitColumns, tableLine, windowStart, type Column } from './table.ts';
import { stateColor } from './theme.ts';

/** Every service the failed relaunch would start runs again. */
function retryDone(project: Project, relaunch: Relaunch): boolean {
  const wanted = relaunch.services.length > 0 ? relaunch.services : project.services.map((service) => service.name);
  return wanted.length > 0 && wanted.every((name) => project.services.some((service) => service.name === name && service.status === 'running'));
}

/** Keys that act on the selected row. */
const ACTION_KEYS = ['enter', 'right', 'u', 'd', 'r', 'x', 'delete'];

/** Selection, filter and scrolling shared by the two lists. */
class ListState {
  selected = 0;
  start = 0;
  filter = '';
  typing = false;
  /** The selected row's key (a folder, a volume name): a reload re-sorts the list, and the selection follows the row. */
  private selectedKey: string | undefined;
  /** The selected row left the list since the person last pressed a key; the next action is refused once. */
  lost = false;

  /** Finds the selected row again by its key, then remembers the key of what is selected; false when it is gone. */
  follow(keys: readonly string[]): boolean {
    const found = this.selectedKey === undefined ? -1 : keys.indexOf(this.selectedKey);
    if (found !== -1) this.selected = found;
    this.selected = Math.max(0, Math.min(this.selected, keys.length - 1));
    if (this.selectedKey !== undefined && found === -1) this.lost = true;
    this.selectedKey = keys[this.selected];
    return !this.lost;
  }

  select(index: number, keys: readonly string[]): void {
    this.lost = false;
    this.selected = index;
    this.selectedKey = keys[index];
  }

  clamp(count: number): void {
    this.selected = Math.max(0, Math.min(this.selected, count - 1));
  }

  /** Filter typing and moving; true when the key was used. */
  key(key: string, count: number): boolean {
    if (this.typing) {
      if (key === 'enter' || key === 'escape' || key === 'down' || key === 'up') this.typing = false;
      else if (key === 'backspace') this.filter = this.filter.slice(0, -1);
      else if (key === 'space') this.filter += ' ';
      else if (key.length === 1) this.filter += key;
      else return false;
      this.selected = 0;
      this.selectedKey = undefined;
      this.lost = false;
      return key !== 'down' && key !== 'up';
    }
    if (key === '/') {
      this.typing = true;
      return true;
    }
    if (key === 'escape' && this.filter) {
      this.filter = '';
      this.selected = 0;
      this.selectedKey = undefined;
      this.lost = false;
      return true;
    }
    const step = { down: 1, j: 1, up: -1, k: -1, pageDown: 10, pageUp: -10 }[key];
    if (step !== undefined) this.selected = Math.max(0, Math.min(count - 1, this.selected + step));
    else if (key === 'home' || key === 'g') this.selected = 0;
    else if (key === 'end' || key === 'G') this.selected = Math.max(0, count - 1);
    else return false;
    this.selectedKey = undefined;
    this.lost = false;
    return true;
  }

  filterLine(app: App): string {
    if (this.typing) return `/${this.filter}_`;
    return this.filter ? app.theme.dim(`filter: ${this.filter}  (esc clears)`) : '';
  }
}

function header(app: App, title: string, detail: string): string[] {
  const { theme } = app;
  const status = app.loading ? theme.dim('  loading' + (theme.ellipsis === '…' ? '…' : '...')) : '';
  return [`${theme.bold(title)}${detail ? theme.dim('  ' + detail) : ''}${status}`];
}

function warnings(app: App): string[] {
  const lines: string[] = [];
  if (app.loadError) lines.push(app.theme.red(app.loadError));
  for (const warning of app.snapshot?.warnings ?? []) lines.push(app.theme.yellow('! ' + warning));
  return lines.slice(0, 3);
}

/** Header, table head and rows, windowed around the selection; `rowLine` is the body line of the first row. */
function renderTable(
  app: App,
  list: ListState,
  columns: readonly Column[],
  rows: string[][],
  width: number,
  height: number,
  top: string[],
  style: (row: number, column: number, text: string) => string,
  keys: readonly string[],
): { lines: string[]; rowLine: number } {
  const { theme } = app;
  const widths = fitColumns(columns, rows, width);
  const lines = [...top, '  ' + theme.bold(tableLine(columns.map((column) => column.header), widths, undefined, theme.ellipsis))];
  const rowLine = lines.length;
  const filterLine = list.filterLine(app);
  const room = Math.max(1, height - lines.length - (filterLine ? 1 : 0));
  list.follow(keys);
  list.start = windowStart(list.selected, rows.length, room, list.start);
  rows.slice(list.start, list.start + room).forEach((row, offset) => {
    const index = list.start + offset;
    const selected = index === list.selected;
    const text = tableLine(row, widths, (column, cell) => (selected && column === 0 ? theme.inverse(cell) : style(index, column, cell)), theme.ellipsis);
    lines.push((selected ? theme.cyan('> ') : '  ') + text);
  });
  if (rows.length === 0) lines.push(theme.dim(list.filter ? '  nothing matches the filter' : app.loading ? '' : '  nothing here yet'));
  if (filterLine) lines.push(filterLine);
  return { lines, rowLine };
}

const PROJECT_COLUMNS: Column[] = [
  { header: 'PROJECT', flexible: true, min: 10 },
  { header: 'STATE' },
  { header: 'SERVICES' },
  { header: 'VOLUME SET', flexible: true, min: 8 },
  { header: 'SHARED', optional: true },
  { header: 'FOLDER', flexible: true, min: 12, optional: true },
];

export class ProjectListScreen implements Screen {
  private readonly list = new ListState();
  private rowLine = 0;

  private projects(app: App): Project[] {
    const all = sortProjects(app.snapshot?.ps.projects ?? []);
    return all.filter((project) => matchesFilter(this.list.filter, project.name, project.dir));
  }

  private selectedProject(app: App): Project | undefined {
    return this.projects(app)[this.list.selected];
  }

  render(app: App, width: number, height: number): string[] {
    const volumes = app.snapshot?.volumes?.volumes ?? [];
    const projects = this.projects(app);
    const rows = projects.map((project) => {
      const row = projectRow(project, volumes, app.host.home);
      return [row.name, row.state, row.services, row.volumeSet, row.shared, row.folder];
    });
    const top = [...header(app, 'Portler', 'projects on this machine'), ...warnings(app), ''];
    const table = renderTable(
      app,
      this.list,
      PROJECT_COLUMNS,
      rows,
      width,
      height,
      top,
      (index, column, cell) => (column === 1 ? stateColor(app.theme, rows[index]![1]!)(cell) : cell),
      projects.map((project) => project.dir),
    );
    this.rowLine = table.rowLine;
    return table.lines;
  }

  keys(): string {
    if (this.list.typing) return 'type to filter   enter done   esc done';
    return 'enter open  u up  d down  r restart  v volumes  / filter  R reload  q quit';
  }

  handleKey(app: App, key: string): void {
    // A reload may have sorted the list since the last frame: act on the row that is selected, not on its old place.
    const kept = this.list.follow(this.projects(app).map((project) => project.dir));
    if (!kept && !this.list.typing && ACTION_KEYS.includes(key)) {
      this.list.lost = false;
      app.say('The selected project left the list; check the selection and press again');
      return;
    }
    if (this.list.key(key, this.projects(app).length)) return;
    const project = this.selectedProject(app);
    if (key === 'q' || key === 'escape') app.host.quit(0);
    else if (key === 'v') app.push(new VolumesScreen());
    else if (key === 'R') void app.host.reload();
    else if (!project) return;
    else if (key === 'enter' || key === 'right') app.push(new ProjectScreen(project.dir));
    else if (key === 'u') app.act(planUp(project, { services: [], volumeSet: undefined, share: undefined }, app.snapshot?.volumes?.volumes));
    else if (key === 'd') app.act(planDown(project));
    else if (key === 'r') app.act(planRestart(project));
  }

  click(app: App, line: number): void {
    const index = this.list.start + line - this.rowLine;
    if (line < this.rowLine || index >= this.projects(app).length) return;
    const projects = this.projects(app);
    if (index === this.list.selected) app.push(new ProjectScreen(projects[index]!.dir));
    else this.list.select(index, projects.map((project) => project.dir));
  }

  wheel(app: App, delta: number): void {
    this.list.key(delta > 0 ? 'down' : 'up', this.projects(app).length);
  }
}

/** A project folder that has never run under Portler: `portler up -i` there. */
export function newProject(dir: string): Project {
  return {
    name: path.basename(dir),
    dir,
    folder: 'present',
    status: 'stopped',
    config: { file: null, error: null },
    projectUrl: null,
    lastUpAt: null,
    services: [],
    problems: [],
  };
}

type ProjectRowKind = { kind: 'service'; name: string } | { kind: 'set' } | { kind: 'share' };

const SERVICE_COLUMNS: Column[] = [
  { header: 'SERVICE', flexible: true, min: 8 },
  { header: 'MODE' },
  { header: 'STATE' },
  { header: 'PORT' },
  { header: 'URL', flexible: true, min: 10, optional: true },
];

export class ProjectScreen implements Screen {
  readonly dir: string;
  /** `portler up -i`: the screen the app opened with, which quits after `up`. */
  readonly upOnly: boolean;
  private cursor = 0;
  private readonly picked = new Set<string>();
  private volumeSet: string | null | undefined;
  private share: string | null | undefined;
  /** The `down` then `up` that failed last, which `u` runs again until a run succeeds. */
  private retry: { relaunch: Relaunch; generation: number } | undefined;
  private rowLines: number[] = [];

  constructor(dir: string, options: { upOnly?: boolean } = {}) {
    this.dir = dir;
    this.upOnly = options.upOnly ?? false;
  }

  project(app: App): Project {
    return app.snapshot?.ps.projects.find((project) => project.dir === this.dir) ?? newProject(this.dir);
  }

  private rows(project: Project): ProjectRowKind[] {
    return [...project.services.map((service) => ({ kind: 'service' as const, name: service.name })), { kind: 'set' }, { kind: 'share' }];
  }

  /** After a failed `down` then `up`, the stack may be half down: `u` runs the same steps again, as the screen shows. */
  private done(app: App, code: number, plan: Plan): void {
    if (code === 0) this.retry = undefined;
    if (code === 0 || !plan.again) return;
    this.retry = { relaunch: plan.again, generation: app.generation };
    this.picked.clear();
    for (const name of plan.again.services) this.picked.add(name);
    this.volumeSet = plan.again.volumeSet;
    this.share = plan.again.share;
  }

  private planU(app: App): Outcome {
    const project = this.project(app);
    // Back by another way (r, or portler itself), as a list read after the failure shows: plan from what runs.
    if (this.retry && app.generation > this.retry.generation && !app.loading && retryDone(project, this.retry.relaunch)) this.retry = undefined;
    return this.retry ? planRetry(project, this.retry.relaunch, this.choice(app)) : planUp(project, this.choice(app), app.snapshot?.volumes?.volumes);
  }

  choice(app: App): UpChoice {
    const project = this.project(app);
    const all = project.services.map((service) => service.name);
    return { services: all.filter((name) => this.picked.has(name)), volumeSet: this.volumeSet, share: this.share };
  }

  render(app: App, width: number, height: number): string[] {
    const { theme } = app;
    const project = this.project(app);
    const volumes = app.snapshot?.volumes?.volumes ?? [];
    const now = currentSettings(project, volumes);
    const known = app.snapshot?.ps.projects.some((candidate) => candidate.dir === this.dir) ?? false;
    const state = !app.snapshot ? '' : project.folder === 'gone' ? 'folder gone' : project.status;
    const loading = app.loading ? theme.dim('  loading' + (theme.ellipsis === '…' ? '…' : '...')) : '';
    const lines = [
      `${theme.bold(project.name)}  ${stateColor(theme, project.folder === 'gone' ? 'gone' : project.status)(state)}  ${theme.dim(shortPath(project.dir, app.host.home))}${loading}`,
      ...warnings(app),
      ...(project.config.error ? [theme.red('portler.yml: ' + project.config.error)] : []),
      ...(project.projectUrl ? [theme.dim('proxy ') + project.projectUrl] : []),
      '',
    ];
    this.rowLines = [];
    const rows = this.rows(project);
    this.cursor = Math.max(0, Math.min(this.cursor, rows.length - 1));
    if (project.services.length > 0) {
      const cells = project.services.map((service) => [
        `[${this.picked.has(service.name) ? 'x' : ' '}] ${service.name}`,
        service.mode ?? '-',
        service.status,
        service.port === null ? '-' : String(service.port),
        service.url ?? '-',
      ]);
      const widths = fitColumns(SERVICE_COLUMNS, cells, width);
      lines.push('  ' + theme.bold(tableLine(SERVICE_COLUMNS.map((column) => column.header), widths, undefined, theme.ellipsis)));
      cells.forEach((row, index) => {
        const selected = this.cursor === index;
        this.rowLines.push(lines.length);
        const text = tableLine(row, widths, (column, cell) =>
          selected && column === 0 ? theme.inverse(cell) : column === 2 ? stateColor(theme, project.services[index]!.status)(cell) : cell,
          theme.ellipsis,
        );
        lines.push((selected ? theme.cyan('> ') : '  ') + text);
      });
    } else {
      lines.push(theme.dim(!app.snapshot ? '' : known ? '  no services' : '  all services in portler.yml (Portler lists them after the first up)'));
    }
    lines.push('');
    const change = (next: string | null | undefined, current: string | null | undefined, label: (value: string | null | undefined) => string): string =>
      next === undefined || next === current ? label(current) : `${label(current)} -> ${theme.bold(label(next))}  ${theme.dim('(on next up)')}`;
    const shareLabel = (value: string | null | undefined): string => (value === undefined ? '-' : value === null ? 'off' : value);
    const setting = (index: number, label: string, value: string): void => {
      const selected = this.cursor === index;
      this.rowLines.push(lines.length);
      const name = label.padEnd(12);
      lines.push(`${selected ? theme.cyan('> ') : '  '}${selected ? theme.inverse(name) : name}${value}  ${theme.dim('[change]')}`);
    };
    setting(rows.length - 2, 'Volume set', change(this.volumeSet, now.volumeSet, setLabel));
    setting(rows.length - 1, 'Share', change(this.share, now.share, shareLabel));
    lines.push('');
    const preview = this.planU(app);
    if (!('blocked' in preview)) {
      const shown = preview.steps.map((step) => 'portler ' + step.args.map(shellQuote).join(' ')).join(' && ');
      lines.push(theme.dim('u runs: ') + shown);
    }
    if (lines.length <= height) return lines;
    // Too many services for the terminal: scroll so the cursor's row stays in view.
    const cursorLine = this.rowLines[this.cursor] ?? 0;
    const start = Math.max(0, Math.min(cursorLine - Math.floor(height / 2), lines.length - height));
    this.rowLines = this.rowLines.map((line) => line - start);
    return lines.slice(start, start + height);
  }

  keys(app: App): string {
    const back = this.upOnly ? 'esc quit' : 'esc back';
    const project = this.project(app);
    const dead = project.services.some((service) => service.status === 'dead');
    const run = runningServices(project).length > 0 ? '  d down  r restart  l logs' : dead ? '  r restart  l logs' : '  l logs';
    return `space pick  enter change  u up${run}  v volumes  ${back}`;
  }

  private cursorService(app: App): string | undefined {
    const row = this.rows(this.project(app))[this.cursor];
    return row?.kind === 'service' ? row.name : undefined;
  }

  handleKey(app: App, key: string): void {
    const project = this.project(app);
    const rows = this.rows(project);
    this.cursor = Math.max(0, Math.min(this.cursor, rows.length - 1));
    const picked = this.choice(app).services;
    if (key === 'down' || key === 'j') this.cursor = Math.min(rows.length - 1, this.cursor + 1);
    else if (key === 'up' || key === 'k') this.cursor = Math.max(0, this.cursor - 1);
    else if (key === 'escape' || key === 'q' || key === 'left') app.back();
    else if (key === 'space') {
      const service = this.cursorService(app);
      if (service) {
        if (this.picked.has(service)) this.picked.delete(service);
        else this.picked.add(service);
      }
    } else if (key === 'enter') this.change(app, rows[this.cursor]!);
    else if (key === 'u') app.act(this.planU(app), (code, plan) => this.done(app, code, plan));
    else if (key === 'd') app.act(planDown(project, picked), (code, plan) => this.done(app, code, plan));
    else if (key === 'r') app.act(planRestart(project, picked), (code, plan) => this.done(app, code, plan));
    else if (key === 'l') app.act(planLogs(project, this.cursorService(app)));
    else if (key === 'v') app.push(new VolumesScreen());
    else if (key === 'R') void app.host.reload();
    else if (key === 'c') {
      // Back to what runs: no picked services, volume set or share.
      this.picked.clear();
      this.volumeSet = undefined;
      this.share = undefined;
    }
  }

  private change(app: App, row: ProjectRowKind): void {
    if (row.kind === 'service') {
      const service = row.name;
      if (this.picked.has(service)) this.picked.delete(service);
      else this.picked.add(service);
    } else if (row.kind === 'set') this.pickSet(app);
    else this.pickShare(app);
  }

  private pickSet(app: App): void {
    const volumes = app.snapshot?.volumes?.volumes ?? [];
    const now = currentSettings(this.project(app), volumes).volumeSet;
    const sets = volumeSetsFor(this.dir, volumes);
    if (!sets.includes(null)) sets.unshift(null);
    const options: Array<PickerOption<{ set: string | null } | 'new'>> = sets.map((set) => ({
      label: set === null ? 'base' : set,
      value: { set },
      note: [set === null ? 'no --volume-set' : '', set === now ? 'in use now' : ''].filter(Boolean).join(', ') || undefined,
    }));
    options.push({ label: 'new set...', value: 'new', note: 'a name for a new set' });
    const current = this.volumeSet === undefined ? now : this.volumeSet;
    const index = options.findIndex((option) => option.value !== 'new' && option.value.set === current);
    app.pick('Volume set for the next up', options, index, (value) => {
      if (value === 'new') app.ask('Name of the new volume set', setNameProblem, (name) => (this.volumeSet = name));
      else this.volumeSet = value.set;
    });
  }

  private pickShare(app: App): void {
    const options: Array<PickerOption<string | null | 'ip'>> = [
      { label: 'off', value: null, note: 'only this machine' },
      { label: 'tailscale', value: 'tailscale', note: 'the Tailscale IP' },
      { label: 'tailscale-dns', value: 'tailscale-dns', note: 'the MagicDNS name' },
      { label: 'an IP address...', value: 'ip', note: 'one of this machine' },
    ];
    const current = this.share === undefined ? currentSettings(this.project(app)).share : this.share;
    const index = options.findIndex((option) => option.value === (current ?? null));
    app.pick('Share with a network on the next up', options, index === -1 ? 3 : index, (value) => {
      if (value === 'ip') app.ask('IP address of this machine', shareTargetProblem, (ip) => (this.share = ip));
      else this.share = value;
    });
  }

  click(app: App, line: number): void {
    const index = this.rowLines.indexOf(line);
    if (index === -1) return;
    const rows = this.rows(this.project(app));
    if (index === this.cursor || rows[index]!.kind !== 'service') this.change(app, rows[index]!);
    this.cursor = index;
  }

  wheel(app: App, delta: number): void {
    this.handleKey(app, delta > 0 ? 'down' : 'up');
  }
}

const VOLUME_COLUMNS: Column[] = [
  { header: 'VOLUME', flexible: true, min: 10 },
  { header: 'SET', flexible: true, min: 6 },
  { header: 'PROJECT', flexible: true, min: 8 },
  { header: 'USE' },
  { header: 'SIZE', optional: true },
  { header: 'OWNER', flexible: true, min: 12, optional: true },
];

export class VolumesScreen implements Screen {
  private readonly list = new ListState();
  private rowLine = 0;

  private volumes(app: App): Volume[] {
    const projects = app.snapshot?.ps.projects ?? [];
    return sortVolumes(app.snapshot?.volumes?.volumes ?? []).filter((volume) =>
      matchesFilter(this.list.filter, volume.fullName, volume.owner, volume.volumeSet, volumeProject(volume, projects)),
    );
  }

  render(app: App, width: number, height: number): string[] {
    const { theme } = app;
    const projects = app.snapshot?.ps.projects ?? [];
    const volumes = this.volumes(app);
    const rows = volumes.map((volume) => {
      const row = volumeRow(volume, projects, app.host.home);
      return [row.volume, row.set, row.project, row.use, row.size, row.owner];
    });
    const all = app.snapshot?.volumes?.volumes ?? [];
    const unused = all.filter((volume) => volume.use === 'none').length;
    const summary = app.snapshot?.volumes ? `${all.length} Portler volumes, ${unused} unused` : app.loading ? '' : 'volumes cannot be listed';
    const top = [...header(app, 'All volumes', summary), ...warnings(app), ''];
    const detailLines = 2;
    const table = renderTable(app, this.list, VOLUME_COLUMNS, rows, width, height - detailLines, top, (index, column, cell) => {
      if (column === 3) return stateColor(theme, rows[index]![3] === 'none' ? 'stopped' : rows[index]![3]!)(cell);
      if (column === 5 && volumes[index]!.ownerFolder === 'gone') return theme.red(cell);
      return cell;
    }, volumes.map((volume) => volume.fullName));
    this.rowLine = table.rowLine;
    const selected = volumes[this.list.selected];
    const detail = selected ? this.detail(app, selected) : [];
    return [...table.lines, '', ...detail];
  }

  private detail(app: App, volume: Volume): string[] {
    const { theme } = app;
    const users = volume.users.map((user) => `${user.container} (${user.state}${user.service ? ', ' + user.service : ''})`);
    return [theme.dim(volume.fullName) + (users.length > 0 ? theme.dim('  used by ') + users.join(', ') : '')];
  }

  keys(): string {
    if (this.list.typing) return 'type to filter   enter done   esc done';
    return 'x remove   / filter   R reload   esc back';
  }

  handleKey(app: App, key: string): void {
    const volumes = this.volumes(app);
    const kept = this.list.follow(volumes.map((volume) => volume.fullName));
    if (!kept && !this.list.typing && ACTION_KEYS.includes(key)) {
      this.list.lost = false;
      app.say('The selected volume left the list; check the selection and press again');
      return;
    }
    if (this.list.key(key, volumes.length)) return;
    if (key === 'escape' || key === 'q' || key === 'left') app.back();
    else if (key === 'R') void app.host.reload();
    else if (key === 'x' || key === 'delete') {
      const volume = volumes[this.list.selected];
      if (volume) app.act(planRemoveVolume(volume, app.host.home));
    }
  }

  click(app: App, line: number): void {
    const index = this.list.start + line - this.rowLine;
    const volumes = this.volumes(app);
    if (line >= this.rowLine && index < volumes.length) this.list.select(index, volumes.map((volume) => volume.fullName));
  }

  wheel(app: App, delta: number): void {
    this.list.key(delta > 0 ? 'down' : 'up', this.volumes(app).length);
  }
}
