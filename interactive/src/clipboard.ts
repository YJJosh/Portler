// `c` copies a path: through the terminal (OSC 52), which also works over SSH, and with this machine's clipboard tool.
import { spawn } from 'node:child_process';

// A clipboard tool that waits for a display must not hold the app.
const TOOL_TIMEOUT_MS = 1500;

export interface Clipboard {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** Writes to the terminal the app draws on. */
  write(data: string): void;
  /** Runs a tool with `input` on its stdin; true when it exits with 0 in time. */
  run(file: string, args: string[], input: string | Buffer): Promise<boolean>;
}

export function runTool(file: string, args: string[], input: string | Buffer, timeoutMs = TOOL_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    // Its output goes nowhere: xclip and wl-copy stay behind to serve the text and would hold a pipe open.
    // pbcopy reads its input as UTF-8 only with such a locale.
    const env = process.platform === 'darwin' ? { ...process.env, LC_ALL: 'en_US.UTF-8' } : process.env;
    const child = spawn(file, args, { stdio: ['pipe', 'ignore', 'ignore'], env });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(false);
    }, timeoutMs);
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      resolve(ok);
    };
    child.once('error', () => done(false));
    child.once('exit', (code) => done(code === 0));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** This machine's clipboard tool, when there is a desktop it could write to. */
function localTool({ env, platform }: Clipboard): { file: string; args: string[]; utf16?: boolean } | undefined {
  if (platform === 'darwin') return { file: 'pbcopy', args: [] };
  if (env.WSL_DISTRO_NAME) return { file: 'clip.exe', args: [], utf16: true };
  if (env.WAYLAND_DISPLAY) return { file: 'wl-copy', args: [] };
  if (env.DISPLAY) return { file: 'xclip', args: ['-selection', 'clipboard'] };
  return undefined;
}

/** False when nothing here is known to take the text. A terminal does not answer OSC 52, so one that usually takes it counts. */
export async function copyText(text: string, clipboard: Clipboard): Promise<boolean> {
  const { env } = clipboard;
  // Over SSH a tool would fill the clipboard of the machine the app runs on, not the one in front of the person.
  const remote = Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);
  const tool = remote ? undefined : localTool(clipboard);
  const viaTool = tool ? clipboard.run(tool.file, tool.args, tool.utf16 ? Buffer.from(text, 'utf16le') : text) : Promise.resolve(false);
  return (await Promise.all([viaTool, viaTerminal(text, clipboard)])).includes(true);
}

async function viaTerminal(text: string, { env, write, run }: Clipboard): Promise<boolean> {
  const term = env.TERM ?? '';
  if (term === '' || term === 'dumb' || term === 'linux') return false;
  // tmux by default ignores OSC 52 from a program; -w passes its buffer on to the terminal around it.
  const viaTmux = env.TMUX ? await run('tmux', ['load-buffer', '-w', '-'], text) : undefined;
  if (viaTmux) return true;
  write(`\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`);
  // A tmux without -w (before 3.2), Terminal.app, terminals on an older VTE (GNOME Terminal) and GNU screen drop it.
  return viaTmux === undefined && env.TERM_PROGRAM !== 'Apple_Terminal' && !env.VTE_VERSION && !env.STY;
}
