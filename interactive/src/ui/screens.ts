import path from 'node:path';
import { visibleWidth } from '@earendil-works/pi-tui';
import {
  planDown,
  planGroup,
  planLogs,
  planRemoveVolume,
  planRestart,
  planUp,
  setNameProblem,
  shareTargetProblem,
  shellQuote,
  planRetry,
  type GroupAction,
  type Outcome,
  type Plan,
  type Relaunch,
  type UpChoice,
} from '../commands.ts';
import { currentSettings, runningServices, setLabel, shortPath, title, volumeSetsFor, type Project, type Volume } from '../data.ts';
import {
  filterGroups,
  filterVolumeGroups,
  groupProjects,
  groupState,
  groupVolumes,
  groupWhere,
  instanceRow,
  instanceWhere,
  volumeGroupState,
  volumeInstance,
  type Instance,
  type ProjectGroup,
  type VolumeGroup,
} from '../groups.ts';
import type { App, PickerOption, Screen } from './app.ts';
import { COLUMN_GAP, fitColumns, tableLine, windowStart, type Column } from './table.ts';
import { stateColor } from './theme.ts';

/** Every service the failed relaunch would start runs again. */
function retryDone(project: Project, relaunch: Relaunch): boolean {
  const wanted = relaunch.services.length > 0 ? relaunch.services : project.services.map((service) => service.name);
  return wanted.length > 0 && wanted.every((name) => project.services.some((service) => service.name === name && service.status === 'running'));
}

/** Keys that act on the selected row. */
const ACTION_KEYS = ['enter', 'right', 'space', 'c', 'u', 'd', 'r', 'x', 'delete'];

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
      if (key === 'enter' || key === 'escape' || key === 'down' || key === 'up') {
        this.typing = false;
        return key !== 'down' && key !== 'up';
      }
      if (key === 'backspace') this.filter = this.filter.slice(0, -1);
      else if (key === 'space') this.filter += ' ';
      else if (key.length === 1) this.filter += key;
      else return false;
      this.selected = 0;
      this.selectedKey = undefined;
      this.lost = false;
      return true;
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

/** The widths of a header row: the columns between the first and the last as one. */
function headerWidths(widths: readonly number[]): [number, number, number] {
  const between = widths.slice(1, -1).filter((width) => width > 0);
  return [widths[0]!, between.reduce((sum, width) => sum + width, 0) + COLUMN_GAP * Math.max(0, between.length - 1), widths.at(-1)!];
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
  /** Rows that are a project's header: their first and last cells stay in their columns, and `text` takes the ones between. */
  headers: ReadonlyMap<number, { text: string; style: (text: string) => string }>,
): { lines: string[]; rowLine: number } {
  const { theme } = app;
  const widths = fitColumns(columns, rows, width, 2, Math.max(0, ...[...headers.values()].map((head) => visibleWidth(head.text))));
  const lines = [...top, '  ' + theme.bold(tableLine(columns.map((column) => column.header), widths, undefined, theme.ellipsis))];
  const rowLine = lines.length;
  const filterLine = list.filterLine(app);
  const room = Math.max(1, height - lines.length - (filterLine ? 1 : 0));
  list.follow(keys);
  list.start = windowStart(list.selected, rows.length, room, list.start);
  rows.slice(list.start, list.start + room).forEach((row, offset) => {
    const index = list.start + offset;
    const selected = index === list.selected;
    const head = headers.get(index);
    const text = head
      ? tableLine([row[0]!, head.text, row.at(-1)!], headerWidths(widths), (column, cell) =>
          column === 0 ? (selected ? theme.inverse(cell) : theme.bold(cell)) : column === 1 ? head.style(cell) : theme.dim(cell),
          theme.ellipsis,
        )
      : tableLine(row, widths, (column, cell) => (selected && column === 0 ? theme.inverse(cell) : style(index, column, cell)), theme.ellipsis);
    lines.push((selected ? theme.cyan('> ') : '  ') + text);
  });
  if (rows.length === 0) lines.push(theme.dim(list.filter ? '  nothing matches the filter' : app.loading ? '' : '  nothing here yet'));
  if (filterLine) lines.push(filterLine);
  return { lines, rowLine };
}

/** What the two lists share: projects with rows under them, which fold, filter, and follow the selection. */
abstract class GroupedScreen<Group extends { whole?: Group }, Item> implements Screen {
  protected readonly list = new ListState();
  private rowLine = 0;

  protected abstract groups(app: App): Group[];
  protected abstract items(group: Group): readonly Item[];
  /** Identifies a row across reloads. */
  protected abstract key(row: Row<Group, Item>): string;
  protected abstract startsOpen(group: Group): boolean;
  protected abstract columns: readonly Column[];
  protected abstract cells(app: App, row: Row<Group, Item>): string[];
  protected abstract headerText(app: App, group: Group): { text: string; style: (text: string) => string };
  protected abstract cellStyle(app: App, item: Item, cells: readonly string[], column: number): (text: string) => string;
  protected abstract top(app: App): string[];
  /** What left the list, for the message. */
  protected abstract noun: string;
  protected abstract act(app: App, key: string, row: Row<Group, Item> | undefined): void;
  abstract keys(app: App): string;

  /** With a filter, everything it keeps shows, folded or not. */
  protected isOpen(app: App, group: Group): boolean {
    const initial = this.startsOpen(group.whole ?? group);
    return app.isOpen(`${this.noun}:${this.key({ group })}`, initial) || this.list.filter !== '';
  }

  protected rows(app: App): Array<Row<Group, Item>> {
    return this.groups(app).flatMap((group) => [{ group }, ...(this.isOpen(app, group) ? this.items(group).map((item) => ({ group, item })) : [])]);
  }

  protected selectedRow(app: App): Row<Group, Item> | undefined {
    return this.rows(app)[this.list.selected];
  }

  protected setOpen(app: App, group: Group, open: boolean, select: Row<Group, Item> = { group }): void {
    app.setOpen(`${this.noun}:${this.key({ group })}`, open);
    const keys = this.rows(app).map((row) => this.key(row));
    this.list.select(Math.max(0, keys.indexOf(this.key(select))), keys);
  }

  render(app: App, width: number, height: number): string[] {
    const { theme } = app;
    const rows = this.rows(app);
    const cells = rows.map((row) => {
      const [first, ...rest] = this.cells(app, row);
      return [row.item === undefined ? `${this.isOpen(app, row.group) ? theme.unfolded : theme.folded} ${first}` : `    ${first}`, ...rest];
    });
    const headers = new Map(rows.flatMap((row, index) => (row.item === undefined ? [[index, this.headerText(app, row.group.whole ?? row.group)] as const] : [])));
    const table = renderTable(
      app, this.list, this.columns, cells, width, height, [...this.top(app), ...warnings(app), ''],
      (index, column, cell) => this.cellStyle(app, rows[index]!.item!, cells[index]!, column)(cell),
      rows.map((row) => this.key(row)),
      headers,
    );
    this.rowLine = table.rowLine;
    return table.lines;
  }

  handleKey(app: App, key: string): void {
    // A reload may have sorted the list since the last frame: act on the row that is selected, not on its old place.
    const rows = this.rows(app);
    const kept = this.list.follow(rows.map((row) => this.key(row)));
    if (!kept && !this.list.typing && ACTION_KEYS.includes(key)) {
      this.list.lost = false;
      app.say(`The selected ${this.noun} left the list; check the selection and press again`);
      return;
    }
    const { filter } = this.list;
    if (this.list.key(key, rows.length)) {
      // Typing a filter selects the first match: an instance, when the project itself does not match.
      const found = this.list.typing && this.list.filter !== filter ? this.rows(app) : [];
      if (found.length > 1 && found[0]!.group.whole) this.list.select(1, found.map((candidate) => this.key(candidate)));
      return;
    }
    const row = rows[this.list.selected];
    if (key === 'space' && row) {
      if (this.list.filter) app.say('Clear the filter (esc) to fold projects');
      else this.setOpen(app, row.group, !this.isOpen(app, row.group));
    } else this.act(app, key, row);
  }

  click(app: App, line: number): void {
    const index = this.list.start + line - this.rowLine;
    const rows = this.rows(app);
    if (line < this.rowLine || index >= rows.length) return;
    if (index === this.list.selected) this.act(app, 'enter', rows[index]);
    else this.list.select(index, rows.map((row) => this.key(row)));
  }

  wheel(app: App, delta: number): void {
    this.list.key(delta > 0 ? 'down' : 'up', this.rows(app).length);
  }
}

/** A project's header row, or one of the rows under it. */
interface Row<Group, Item> {
  group: Group;
  item?: Item;
}

const GROUP_ACTIONS: Record<string, GroupAction> = { u: 'start', d: 'stop', r: 'restart' };

export class ProjectListScreen extends GroupedScreen<ProjectGroup, Instance> {
  protected noun = 'project';
  protected columns: Column[] = [
    { header: 'INSTANCE', flexible: true, min: 14, max: 32 },
    { header: 'STATUS' },
    { header: 'SERVICES' },
    { header: 'SET', flexible: true, min: 6 },
    { header: 'SHARE', optional: true },
    { header: 'WHERE', flexible: true, min: 14, optional: true },
  ];

  private volumes(app: App): Volume[] {
    return app.snapshot?.volumes?.volumes ?? [];
  }

  protected groups(app: App): ProjectGroup[] {
    return filterGroups(groupProjects(app.snapshot?.ps.projects ?? [], this.volumes(app)), this.list.filter);
  }

  protected items(group: ProjectGroup): readonly Instance[] {
    return group.instances;
  }

  protected key(row: Row<ProjectGroup, Instance>): string {
    return row.item ? row.item.project.dir : `project:${row.group.main}`;
  }

  protected startsOpen(group: ProjectGroup): boolean {
    return groupState(group).state !== 'stopped';
  }

  protected top(app: App): string[] {
    return header(app, 'Portler', 'projects on this machine');
  }

  protected headerText(app: App, group: ProjectGroup): { text: string; style: (text: string) => string } {
    const { state, text } = groupState(group);
    return { text, style: stateColor(app.theme, state) };
  }

  protected cells(app: App, { group, item }: Row<ProjectGroup, Instance>): string[] {
    if (!item) return [group.name, '', '', '', '', groupWhere(group.whole ?? group, app.host.home)];
    const row = instanceRow(item.project, this.volumes(app));
    return ['  '.repeat(item.depth) + item.name, row.state, row.services, row.volumeSet, row.share, instanceWhere(item, app.host.home)];
  }

  protected cellStyle(app: App, _item: Instance, cells: readonly string[], column: number): (text: string) => string {
    return column === 1 ? stateColor(app.theme, cells[1]!) : column === 5 ? app.theme.dim : (text) => text;
  }

  keys(app: App): string {
    if (this.list.typing) return 'type to filter   enter done   esc done';
    const row = this.selectedRow(app);
    const all = row && !row.item ? ' all' : '';
    return `enter open  space fold/unfold  u up${all}  d down${all}  r restart${all}  v volumes  / filter  c copy path  q quit  R reload`;
  }

  protected act(app: App, key: string, row: Row<ProjectGroup, Instance> | undefined): void {
    if (key === 'q' || key === 'escape') app.host.quit(0);
    else if (key === 'v') app.push(new VolumesScreen());
    else if (key === 'R') void app.host.reload();
    else if (!row) return;
    else if (key === 'c') app.copy(row.item ? row.item.project.dir : row.group.main);
    else if (row.item) {
      const { project } = row.item;
      if (key === 'enter' || key === 'right') app.push(new ProjectScreen(project.dir));
      else if (key === 'u') app.act(planUp(project, { services: [], volumeSet: undefined, share: undefined }, this.volumes(app)));
      else if (key === 'd') app.act(planDown(project));
      else if (key === 'r') app.act(planRestart(project));
    } else {
      // All of the project's checkouts, also the ones a filter hides: the question names them.
      const group = row.group.whole ?? row.group;
      const action = GROUP_ACTIONS[key];
      if (action) app.act(planGroup(action, group, this.volumes(app)));
      else if (key === 'enter' || key === 'right') this.open(app, group);
    }
  }

  /** The main checkout, or a project's only instance. One whose main checkout never ran shows its instances instead. */
  private open(app: App, group: ProjectGroup): void {
    const main = group.instances.find((instance) => instance.checkout.kind === 'main') ?? (group.instances.length === 1 ? group.instances[0] : undefined);
    if (main) app.push(new ProjectScreen(main.project.dir));
    else if (this.list.filter) app.say(`Portler never ran in ${group.name}'s main checkout; open one of its instances`);
    else this.setOpen(app, group, true, { group, item: group.instances[0]! });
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
      `${theme.bold(title(project))}  ${stateColor(theme, project.folder === 'gone' ? 'gone' : project.status)(state)}  ${theme.dim(shortPath(project.dir, app.host.home))}${loading}`,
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
    return `space pick  enter change  u up${run}  v volumes  c copy path  ${back}`;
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
    else if (key === 'c') app.copy(this.dir);
    else if (key === 'backspace') {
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

export class VolumesScreen extends GroupedScreen<VolumeGroup, Volume> {
  protected noun = 'volume';
  protected columns: Column[] = [
    { header: 'VOLUME', flexible: true, min: 14 },
    { header: 'SET', flexible: true, min: 6 },
    { header: 'USE' },
    { header: 'SIZE', optional: true },
    { header: 'INSTANCE', flexible: true, min: 12 },
  ];

  protected groups(app: App): VolumeGroup[] {
    return filterVolumeGroups(groupVolumes(app.snapshot?.volumes?.volumes ?? [], app.host.home), this.list.filter);
  }

  protected items(group: VolumeGroup): readonly Volume[] {
    return group.volumes;
  }

  protected key(row: Row<VolumeGroup, Volume>): string {
    return row.item ? row.item.fullName : `project:${row.group.key}`;
  }

  protected startsOpen(group: VolumeGroup): boolean {
    return volumeGroupState(group).used;
  }

  protected top(app: App): string[] {
    const all = app.snapshot?.volumes?.volumes ?? [];
    const unused = all.filter((volume) => volume.use === 'none').length;
    return header(app, 'All volumes', app.snapshot?.volumes ? `${all.length} Portler volumes, ${unused} unused` : app.loading ? '' : 'volumes cannot be listed');
  }

  protected headerText(app: App, group: VolumeGroup): { text: string; style: (text: string) => string } {
    const { used, text } = volumeGroupState(group);
    return { text, style: used ? app.theme.green : app.theme.dim };
  }

  protected cells(_app: App, { group, item }: Row<VolumeGroup, Volume>): string[] {
    if (!item) return [group.name, '', '', '', group.where];
    return [item.name ?? item.fullName, item.volumeSet ?? (item.ownerKind === 'folder' ? 'base' : '-'), item.use, item.size ?? '-', volumeInstance(item, group)];
  }

  protected cellStyle(app: App, item: Volume, cells: readonly string[], column: number): (text: string) => string {
    if (column === 2) return stateColor(app.theme, cells[2] === 'none' ? 'stopped' : cells[2]!);
    return column === 4 && item.ownerFolder === 'gone' ? app.theme.red : (text) => text;
  }

  override render(app: App, width: number, height: number): string[] {
    const lines = super.render(app, width, height - 2);
    const volume = this.selectedRow(app)?.item;
    return volume ? [...lines, '', this.detail(app, volume)] : lines;
  }

  private detail(app: App, volume: Volume): string {
    const { theme } = app;
    const users = volume.users.map((user) => `${user.container} (${user.state}${user.service ? ', ' + user.service : ''})`);
    const owner = volume.ownerKind === 'folder' && volume.owner ? theme.dim('  of ') + shortPath(volume.owner, app.host.home) : '';
    return theme.dim(volume.fullName) + owner + (users.length > 0 ? theme.dim('  used by ') + users.join(', ') : '');
  }

  keys(app: App): string {
    if (this.list.typing) return 'type to filter   enter done   esc done';
    return `${this.selectedRow(app)?.item ? 'x remove  ' : ''}space fold/unfold  / filter  c copy path  R reload  esc back`;
  }

  protected act(app: App, key: string, row: Row<VolumeGroup, Volume> | undefined): void {
    if (key === 'escape' || key === 'q' || key === 'left') app.back();
    else if (key === 'R') void app.host.reload();
    else if (!row) return;
    else if (key === 'c') {
      const dir = row.item ? (row.item.ownerKind === 'folder' ? row.item.owner : null) : row.group.dir;
      if (dir) app.copy(dir);
      else app.say('Portler knows no folder for it');
    } else if (key === 'x' || key === 'delete') {
      if (row.item) app.act(planRemoveVolume(row.item, app.host.home));
      else app.say('Pick one volume to remove');
    } else if (key === 'enter' && !row.item && !this.list.filter) this.setOpen(app, row.group, !this.isOpen(app, row.group));
  }
}
