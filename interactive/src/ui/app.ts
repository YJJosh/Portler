// The app without a terminal: screens, dialogs and what runs. `Host` is the terminal side (src/ui/terminal.ts), and a
// fake one in the tests, so every screen can be rendered and driven as text.
import { decodePrintableKey, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { describeStep, isBlocked, type Outcome, type Plan } from '../commands.ts';
import type { Snapshot } from '../portler.ts';
import { windowStart } from './table.ts';
import type { Theme } from './theme.ts';

export interface Host {
  /** Runs the plan's steps in the terminal, with the app put away, then reloads. Resolves with the last exit code. */
  run(plan: Plan): Promise<number>;
  reload(): Promise<void>;
  quit(code: number): void;
  requestRender(): void;
  /** Puts text on the clipboard; false when nothing here is known to take it. */
  copy(text: string): Promise<boolean>;
  readonly home: string;
}

export interface Screen {
  /** The body, at most `height` lines. */
  render(app: App, width: number, height: number): string[];
  /** The key hints at the bottom. */
  keys(app: App): string;
  handleKey(app: App, key: string): void;
  /** A click on body line `line`. */
  click?(app: App, line: number): void;
  wheel?(app: App, delta: number): void;
}

export interface PickerOption<T> {
  label: string;
  value: T;
  note?: string;
}

interface ConfirmDialog {
  kind: 'confirm';
  question: string;
  detail: string[];
  /** A yes counts only once the last line of `detail` was shown; arrows scroll them. */
  readAll: boolean;
  /** The first line of `detail` shown, and whether there is more below it. */
  start: number;
  below: number;
  read?: boolean;
  onYes: () => void;
}

interface PickerDialog {
  kind: 'picker';
  title: string;
  options: Array<PickerOption<unknown>>;
  selected: number;
  /** The first option shown, when they do not all fit. */
  start: number;
  onPick: (value: unknown) => void;
}

interface InputDialog {
  kind: 'input';
  title: string;
  value: string;
  problem: (value: string) => string | undefined;
  error?: string;
  onDone: (value: string) => void;
}

type Dialog = ConfirmDialog | PickerDialog | InputDialog;

/** A key as text: a printable character, or pi-tui's name for it. */
export function keyName(data: string): string {
  for (const key of ['enter', 'escape', 'up', 'down', 'left', 'right', 'space', 'backspace', 'delete', 'tab', 'pageUp', 'pageDown', 'home', 'end', 'ctrl+c'] as const) {
    if (matchesKey(data, key)) return key;
  }
  return decodePrintableKey(data) ?? (data.length === 1 && data >= ' ' ? data : '');
}

/** Key hints on up to `max` lines, never broken inside a hint; hints are separated by two or more spaces. */
export function keyLines(hints: string, width: number, max: number): string[] {
  const lines: string[] = [];
  for (const hint of hints.split(/ {2,}/)) {
    const last = lines.at(-1);
    if (last !== undefined && (lines.length === max || visibleWidth(last) + 2 + visibleWidth(hint) <= width)) lines[lines.length - 1] = `${last}  ${hint}`;
    else lines.push(hint);
  }
  return lines;
}

const PASTE = /^\x1b\[200~([\s\S]*)\x1b\[201~$/;

/** Pasted text as one line of printable characters, or undefined when `data` is no paste. */
export function pastedText(data: string): string | undefined {
  const match = PASTE.exec(data);
  if (!match) return undefined;
  return match[1]!.replace(/[\r\n]+$/, '').replace(/[\x00-\x1f\x7f]/g, '');
}

export class App {
  readonly host: Host;
  readonly theme: Theme;
  snapshot: Snapshot | undefined;
  loading = true;
  loadError: string | undefined;
  /** One line of feedback: why an action was refused, or what failed. */
  message: string | undefined;
  private readonly stack: Screen[] = [];
  private dialog: Dialog | undefined;
  private bodyLines = 0;
  /** The frame line of the first picker option shown, and how many are shown. */
  private optionsTop = 0;
  private optionsShown = 0;
  /** Whether the last frame showed the whole confirm question: only then does y answer it. */
  private confirmFits = false;

  constructor(host: Host, theme: Theme, first: Screen) {
    this.host = host;
    this.theme = theme;
    this.stack.push(first);
  }

  get screen(): Screen {
    return this.stack.at(-1)!;
  }

  get depth(): number {
    return this.stack.length;
  }

  push(screen: Screen): void {
    this.stack.push(screen);
    this.message = undefined;
    this.host.requestRender();
  }

  /** Back one screen; on the first screen, quits. */
  back(): void {
    if (this.stack.length === 1) {
      this.host.quit(0);
      return;
    }
    this.stack.pop();
    this.message = undefined;
    this.host.requestRender();
  }

  say(message: string | undefined): void {
    this.message = message;
    this.host.requestRender();
  }

  /** Projects folded or unfolded, by list and project, while the app runs. */
  private readonly folds = new Map<string, boolean>();

  /** `initial` decides the first time a project shows; after that only the person folds it. */
  isOpen(key: string, initial: boolean): boolean {
    if (!this.folds.has(key)) this.folds.set(key, initial);
    return this.folds.get(key)!;
  }

  setOpen(key: string, open: boolean): void {
    this.folds.set(key, open);
  }

  private inputs = 0;

  /** Copies a folder and says so; the path is in the message, so it can also be selected by hand. */
  copy(dir: string): void {
    const input = this.inputs;
    void this.host.copy(dir).then((copied) => {
      // A clipboard tool can take a moment; its answer does not replace what a later key showed.
      if (input === this.inputs) this.say(copied ? `copied ${dir}` : `no clipboard: ${dir}`);
    });
  }

  /** Counts the lists read completely, so a screen can tell a fresh list from the one before an action. */
  generation = 0;

  /** `stillLoading`: the volume list is still to come; until then the previous one stays. */
  setSnapshot(snapshot: Snapshot | undefined, error?: string, stillLoading = false): void {
    if (snapshot && stillLoading && this.snapshot?.volumes) snapshot = { ...snapshot, volumes: this.snapshot.volumes };
    if (snapshot !== this.snapshot && this.dialog?.kind === 'confirm') {
      // The question was built from the lists before; what it would run may no longer fit.
      this.dialog = undefined;
      this.message = 'The lists changed; press the key again';
    }
    this.snapshot = snapshot ?? this.snapshot;
    this.loadError = error;
    this.loading = stillLoading;
    if (snapshot && !stillLoading && !error) this.generation += 1;
    this.host.requestRender();
  }

  /** Shows why the action is refused, or asks first when the plan says so, then runs it; `onDone` gets the exit code. */
  act(outcome: Outcome, onDone?: (code: number, plan: Plan) => void): void {
    if (isBlocked(outcome)) {
      this.say(outcome.blocked);
      return;
    }
    if (this.loading) {
      this.say('Still reading what runs; try again in a moment');
      return;
    }
    if (this.loadError) {
      this.say('The lists could not be read again, so they may be old; R reloads');
      return;
    }
    const run = (): void => {
      this.message = undefined;
      void this.host.run(outcome).then((code) => {
        onDone?.(code, outcome);
        this.host.requestRender();
      });
    };
    if (outcome.confirm) {
      const skipped = (outcome.skipped ?? []).map((reason) => `left out: ${reason}`);
      this.confirm(outcome.confirm, [...outcome.steps.map((step) => '$ ' + describeStep(step, this.host.home)), ...skipped], run, outcome.skipped !== undefined);
    }
    else run();
  }

  confirm(question: string, detail: string[], onYes: () => void, readAll = false): void {
    this.dialog = { kind: 'confirm', question, detail, readAll, start: 0, below: 0, onYes };
    // Until a frame shows the whole question, y does nothing (keys typed together arrive before the frame).
    this.confirmFits = false;
    this.host.requestRender();
  }

  pick<T>(title: string, options: Array<PickerOption<T>>, selected: number, onPick: (value: T) => void): void {
    this.dialog = { kind: 'picker', title, options, selected: Math.max(0, selected), start: 0, onPick: onPick as (value: unknown) => void };
    this.host.requestRender();
  }

  ask(title: string, problem: (value: string) => string | undefined, onDone: (value: string) => void): void {
    this.dialog = { kind: 'input', title, value: '', problem, onDone };
    this.host.requestRender();
  }

  get hasDialog(): boolean {
    return this.dialog !== undefined;
  }

  handleInput(data: string): void {
    this.inputs += 1;
    const key = keyName(data);
    if (key === 'ctrl+c') {
      this.host.quit(130);
      return;
    }
    const pasted = pastedText(data);
    if (pasted !== undefined) {
      if (this.dialog?.kind === 'input') {
        this.dialog.value += pasted;
        this.dialog.error = undefined;
      }
    } else if (this.dialog) this.dialogKey(this.dialog, key);
    else {
      this.message = undefined;
      this.screen.handleKey(this, key);
    }
    this.host.requestRender();
  }

  private dialogKey(dialog: Dialog, key: string): void {
    if (key === 'escape') {
      this.dialog = undefined;
      return;
    }
    if (dialog.kind === 'confirm') {
      if ((key === 'y' || key === 'Y') && this.confirmFits) {
        this.dialog = undefined;
        dialog.onYes();
      } else if (key === 'n' || key === 'N' || key === 'enter') this.dialog = undefined;
      else if (dialog.readAll && (key === 'down' || key === 'j') && dialog.below > 0) dialog.start += 1;
      else if (dialog.readAll && (key === 'up' || key === 'k')) dialog.start = Math.max(0, dialog.start - 1);
    } else if (dialog.kind === 'picker') {
      if (key === 'up' || key === 'k') dialog.selected = Math.max(0, dialog.selected - 1);
      else if (key === 'down' || key === 'j') dialog.selected = Math.min(dialog.options.length - 1, dialog.selected + 1);
      else if (key === 'enter' || key === 'space') {
        this.dialog = undefined;
        dialog.onPick(dialog.options[dialog.selected]!.value);
      }
    } else if (key === 'enter') {
      const error = dialog.problem(dialog.value);
      if (error) dialog.error = error;
      else {
        this.dialog = undefined;
        dialog.onDone(dialog.value);
      }
    } else if (key === 'backspace') {
      dialog.value = dialog.value.slice(0, -1);
      dialog.error = undefined;
    } else if (key.length === 1) {
      dialog.value += key;
      dialog.error = undefined;
    }
  }

  click(line: number): void {
    this.inputs += 1;
    if (this.dialog) {
      if (this.dialog.kind === 'picker') {
        const index = this.dialog.start + line - this.optionsTop;
        if (line >= this.optionsTop && line < this.optionsTop + this.optionsShown && index < this.dialog.options.length) {
          const dialog = this.dialog;
          this.dialog = undefined;
          dialog.onPick(dialog.options[index]!.value);
        }
      }
    } else if (line < this.bodyLines) {
      this.message = undefined;
      this.screen.click?.(this, line);
    }
    this.host.requestRender();
  }

  wheel(delta: number): void {
    if (!this.dialog) this.screen.wheel?.(this, delta);
    this.host.requestRender();
  }

  /** The whole frame: body, then a dialog or the message, then the key hints. */
  render(width: number, height: number): string[] {
    const { theme } = this;
    const bottom: string[] = [];
    this.optionsShown = 0;
    // The frame never gets taller than the screen: options and confirm lines give way first.
    const maxOptions = Math.max(1, Math.min(Math.max(3, Math.floor(height / 2) - 3), height - 4));
    if (this.dialog) bottom.push(...this.renderDialog(this.dialog, width, maxOptions, Math.max(2, height - 2)));
    // Wrapped, not cut: a copied path must show whole.
    else bottom.push(...(this.message ? wrapTextWithAnsi(theme.yellow(this.message), Math.max(10, width)).slice(0, Math.max(1, height - 2)) : ['']));
    if (this.dialog) bottom.push(theme.dim(this.dialogKeys(this.dialog)));
    else bottom.push(...keyLines(this.screen.keys(this), width, height >= 12 ? 2 : 1).map((line) => theme.dim(line)));
    const bodyHeight = Math.max(0, height - bottom.length);
    // The frame keeps its last rows, so a dialog taller than the screen loses its top: the question.
    if (bottom.length > height) this.confirmFits = false;
    if (this.dialog?.kind === 'confirm') bottom[bottom.length - 1] = theme.dim(this.dialogKeys(this.dialog));
    const body = this.screen.render(this, width, bodyHeight).slice(0, bodyHeight);
    this.bodyLines = body.length;
    this.optionsTop = bodyHeight + 2;
    const padding = Array<string>(Math.max(0, bodyHeight - body.length)).fill('');
    // On one row only the key hints fit.
    return [...body, ...padding, ...bottom].slice(-Math.max(1, height)).map((line) => truncateToWidth(line, width, theme.ellipsis));
  }

  private renderDialog(dialog: Dialog, width: number, maxOptions: number, maxLines: number): string[] {
    const { theme } = this;
    const rule = theme.dim(theme.rule.repeat(Math.max(1, Math.min(width, 80))));
    // Wrapped, not cut: the volume or service names in a question must stay readable.
    const wrap = (line: string): string[] => wrapTextWithAnsi(line, Math.max(10, width));
    if (dialog.kind === 'confirm') {
      // On a short screen the question stays and the command lines are cut, never the other way round.
      const whole = wrap(theme.bold(dialog.question));
      const question = whole.slice(0, maxLines);
      // Narrower than wrapped text can get, the frame cuts it.
      this.confirmFits = question.length === whole.length && width >= 10;
      const room = maxLines - question.length - 1;
      const detail = dialog.detail.flatMap((line) => wrap(theme.dim(line)));
      if (dialog.readAll) {
        // Once the end was shown, scrolling back up keeps the yes.
        const lines = Math.max(0, room);
        dialog.start = Math.max(0, Math.min(dialog.start, detail.length - lines));
        dialog.below = lines === 0 ? 0 : detail.length - dialog.start - lines;
        if (lines > 0 && dialog.below <= 0) dialog.read = true;
        this.confirmFits &&= dialog.read === true;
        return [...(room >= 0 ? [rule] : []), ...question, ...detail.slice(dialog.start, dialog.start + lines)];
      }
      const shown = detail.length > room ? [...detail.slice(0, Math.max(0, room - 1)), theme.dim(`${theme.ellipsis} ${detail.length - Math.max(0, room - 1)} more lines`)].slice(0, Math.max(0, room)) : detail;
      return [...(room >= 0 ? [rule] : []), ...question, ...shown];
    }
    if (dialog.kind === 'picker') {
      dialog.start = windowStart(dialog.selected, dialog.options.length, maxOptions, dialog.start);
      const shown = dialog.options.slice(dialog.start, dialog.start + maxOptions);
      this.optionsShown = shown.length;
      const more = dialog.options.length > shown.length ? theme.dim(`  (${dialog.selected + 1}/${dialog.options.length})`) : '';
      return [
        rule,
        theme.bold(dialog.title) + more,
        ...shown.map((option, offset) => {
          const index = dialog.start + offset;
          const label = `${index === dialog.selected ? '> ' : '  '}${option.label}${option.note ? theme.dim('  ' + option.note) : ''}`;
          return index === dialog.selected ? theme.inverse(label) : label;
        }),
      ];
    }
    return [rule, theme.bold(dialog.title), `> ${dialog.value}_`, dialog.error ? theme.red(dialog.error) : ''];
  }

  private dialogKeys(dialog: Dialog): string {
    if (dialog.kind === 'confirm') {
      if (this.confirmFits) return 'y yes   n no';
      return dialog.readAll && dialog.below > 0 ? `down shows ${dialog.below} more line${dialog.below === 1 ? '' : 's'}, then y   n no` : 'too small to show the question: make the terminal larger, or n';
    }
    if (dialog.kind === 'picker') return 'enter pick   esc cancel';
    return 'enter done   esc cancel';
  }

}
