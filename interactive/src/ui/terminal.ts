// The real terminal: pi-tui's alternate screen draws the app; a command runs on the normal screen, as if typed.
import { ProcessTerminal, TuiAltScreen, type Component, type TuiMouseEvent, type TuiMouseEventResult } from '@earendil-works/pi-tui';
import { copyText, runTool } from '../clipboard.ts';
import { describeStep, type Plan } from '../commands.ts';
import { readSnapshot, runInTerminal, runningChild, type Runner } from '../portler.ts';
import { App, type Host, type Screen } from './app.ts';
import type { Theme } from './theme.ts';

class Root implements Component {
  capturesViewportInput = true;
  app: App | undefined;
  rows: () => number;

  constructor(rows: () => number) {
    this.rows = rows;
  }

  render(width: number): string[] {
    return this.app ? this.app.render(width, Math.max(1, this.rows())) : [];
  }

  handleInput(data: string): void {
    this.app?.handleInput(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.app) return undefined;
    if (event.type === 'click' && event.button === 'left') this.app.click(event.y);
    else if (event.type === 'wheel' && event.wheelDelta) this.app.wheel(event.wheelDelta);
    else return undefined;
    return { handled: true };
  }

  invalidate(): void {}
}

// Keys that arrive this soon after the question were typed before it showed (they waited in the terminal while a
// command ran); they are dropped, so a "y" typed early never answers a question the person has not read.
const TYPED_AHEAD_MS = 150;
// The same signal again within this time is the same event, delivered twice.
const REPEAT_MS = 1000;
// How long a signalled command gets to stop what it started before the app exits anyway.
const GRACE_MS = 10_000;

/**
 * The first key typed after the question showed: Ctrl-C wins in a chunk of several keys, otherwise the first one
 * counts. "eof" when the terminal closed.
 */
function waitForKey(): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (stdin.readableEnded) {
      resolve('eof');
      return;
    }
    const shown = Date.now();
    const done = (key: string): void => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      resolve(key);
    };
    const onData = (data: Buffer): void => {
      const text = data.toString('utf8');
      if (text.includes('\x03')) done('\x03');
      else if (Date.now() - shown >= TYPED_AHEAD_MS && text.length > 0) done(text[0]!);
    };
    const onEnd = (): void => done('eof');
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.resume();
  });
}

export interface StartOptions {
  runner: Runner;
  theme: Theme;
  home: string;
  cwd: string;
  first: Screen;
  /** After a plan's last step, quit with its exit code instead of going back (`portler up -i`). */
  quitAfterUp?: boolean;
}

/** Runs the app until the person quits; resolves with the exit code. */
export function startApp(options: StartOptions): Promise<number> {
  const terminal = new ProcessTerminal();
  const root = new Root(() => terminal.rows);
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true, copyOnSelect: false });
  let finish: (code: number) => void = () => {};
  const done = new Promise<number>((resolve) => (finish = resolve));
  let loads = 0;
  // Stopped once only: while a command runs the app is already put away.
  let shown = true;
  const hide = (): void => {
    if (shown) tui.stop({ preserveScreen: true });
    shown = false;
  };

  const host: Host = {
    home: options.home,
    requestRender: () => tui.requestRender(),
    copy: (text) => copyText(text, { env: process.env, platform: process.platform, write: (data) => terminal.write(data), run: runTool }),
    quit: (code) => {
      hide();
      finish(code);
    },
    reload: async () => {
      const load = ++loads;
      app.loading = true;
      tui.requestRender();
      try {
        const snapshot = await readSnapshot(options.runner, options.cwd, (projects) => {
          if (load === loads) app.setSnapshot(projects, undefined, true);
        });
        if (load === loads) app.setSnapshot(snapshot);
      } catch (error) {
        if (load === loads) app.setSnapshot(undefined, (error as Error).message);
      }
    },
    run: async (plan: Plan) => {
      hide();
      const { bold, dim } = options.theme;
      let code = 0;
      for (const [index, step] of plan.steps.entries()) {
        process.stdout.write(`\n${bold('$ ' + describeStep(step, options.home))}\n`);
        code = await runInTerminal(options.runner, step);
        if (code !== 0) {
          const left = plan.steps.slice(index + 1);
          if (left.length > 0) process.stdout.write(`\n${dim(['Not run:', ...left.map((next) => '$ ' + describeStep(next, options.home))].join('\n'))}\n`);
          break;
        }
        if (index === 0 && plan.confirmAfterFirst && plan.steps.length > 1) {
          process.stdout.write(`\n${bold(plan.confirmAfterFirst)} [y/N] `);
          const answer = await waitForKey();
          process.stdout.write('\n');
          if (answer === '\x03' || answer === 'eof') {
            const quit = answer === 'eof' ? code : 130;
            finish(quit);
            return quit;
          }
          if (answer !== 'y' && answer !== 'Y') break;
        }
      }
      // A failed up goes back to the screen, which keeps the choice for another try.
      if (options.quitAfterUp && plan.up && code === 0) {
        finish(code);
        return code;
      }
      process.stdout.write(`\n${dim(code === 0 ? 'done.' : `exit code ${code}.`)} ${dim('Press any key to go back, q to quit.')}`);
      const key = await waitForKey();
      process.stdout.write('\n');
      if (key === 'q' || key === 'eof' || key === '\x03') {
        finish(key === '\x03' ? 130 : code);
        return code;
      }
      tui.start();
      shown = true;
      tui.requestRender(true);
      void host.reload();
      return code;
    },
  };

  // A closed terminal (SIGHUP) or a kill (SIGTERM) restores the screen and passes the signal on to a running command.
  // A running command gets the time to stop what it started; a second signal exits at once. A closed terminal
  // signals the whole group and "portler -i" forwards one more, so the same signal within a second is one.
  let first: { signal: string; at: number } | undefined;
  for (const [signal, code] of [['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.on(signal, () => {
      const child = runningChild;
      const exit = (): void => {
        hide();
        process.exit(code);
      };
      if (first) {
        if (first.signal !== signal || Date.now() - first.at >= REPEAT_MS) exit();
        return;
      }
      first = { signal, at: Date.now() };
      if (!child || child.exitCode !== null || child.signalCode !== null) exit();
      child!.once('exit', exit);
      // A command still running then gets the signal from the app (it may have been sent to the app alone), and the
      // app exits: nothing outlives it without a terminal.
      setTimeout(() => {
        if (child!.exitCode === null && child!.signalCode === null) child!.kill(signal);
        exit();
      }, GRACE_MS).unref();
      // A closed terminal sends SIGHUP to the command itself (it runs in the terminal's foreground group); a second
      // one would cut its clean-up short. SIGTERM is sent to the app alone, so it is passed on.
      if (signal === 'SIGTERM') child!.kill(signal);
    });
  }

  const app = new App(host, options.theme, options.first);
  root.app = app;
  tui.addChild(root);
  tui.setFocus(root);
  tui.start();
  void host.reload();
  return done;
}
