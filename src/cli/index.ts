import { VERSION } from '../constants.ts';
import { isForwardSpec, runForwardSupervisor } from '../k8s/index.ts';
import { abandonedStalledReader } from '../process/relay.ts';
import { abandonedLookups } from './bounded-runner.ts';
import { parseArgs, podSettingFlags, UsageError } from './args.ts';
import type { ParsedArgs } from './args.ts';
import { commandCheck } from './commands/check.ts';
import { commandLock } from './commands/lock.ts';
import { commandClean } from './commands/clean.ts';
import { commandCompose } from './commands/compose.ts';
import { commandDown } from './commands/down.ts';
import { commandDownAll } from './commands/down-all.ts';
import { commandEnv } from './commands/env.ts';
import { commandExec } from './commands/exec.ts';
import { commandInit } from './commands/init.ts';
import { commandInteractive } from './commands/interactive.ts';
import { commandK8s } from './commands/k8s.ts';
import { commandLogs } from './commands/logs.ts';
import { commandPolicy } from './commands/policy.ts';
import { commandPorts } from './commands/ports.ts';
import { commandPs } from './commands/ps.ts';
import { commandPsAll } from './commands/ps-all.ts';
import { commandRestart } from './commands/restart.ts';
import { commandRun } from './commands/run.ts';
import { commandStart } from './commands/start.ts';
import { commandSetup } from './commands/setup.ts';
import { unpauseLeftovers } from '../volumes/index.ts';
import { commandUp } from './commands/up.ts';
import { commandUpdate } from './commands/update.ts';
import { commandVolumes } from './commands/volumes.ts';
import { commandVolumesAll } from './commands/volumes-all.ts';
import { assertUsablePortlerDir } from '../state/index.ts';
import { warnOfNewerPortler } from '../config/portler-version.ts';
import { updateNotice } from '../update/index.ts';
import { currentPolicy, NewerPolicyError, setNewerPolicyAside } from '../net/settings.ts';
import { printHelp } from './help.ts';
import { interactiveArgs, runInteractive, withoutInteractiveForHelp } from './interactive.ts';
import { keepRunningWhenOutputCloses, outputFailed } from './output.ts';
import { printable } from '../util/terminal.ts';
import { didYouMean } from '../util/suggest.ts';
import { describeStateError } from '../util/state-errors.ts';

// `down` needs POSIX process groups and OS process start times; Windows has neither,
// so `down` would leak processes. See "Supported platforms" in README.
function ensureSupportedPlatform(): void {
  if (process.platform === 'linux' || process.platform === 'darwin') return;

  throw new Error(
    'Portler supports Linux and macOS only. Its process lifecycle relies on POSIX process groups ' +
      '(so "portler down" can stop a service and everything it spawned) and on OS process start times ' +
      '(so a recycled pid is never signalled) — neither has a safe Windows equivalent today, and a port would ' +
      'leak processes on every "down". Please run Portler under WSL2.',
  );
}

export { UsageError } from './args.ts';

function usage<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

/** The flags each command takes; `help.ts` lists them in its help. */
export const COMMAND_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  up: new Set(['--detach', '--volume-set', '--file', '--prod', '--setup', '--no-setup', '--image', '--share']),
  setup: new Set(['--volume-set', '--file', '--prod']),
  start: new Set(['--file', '--prod', '--drain-ms']),
  down: new Set(['--force', '--volumes', '--file', '--all']),
  restart: new Set(['--volume-set', '--file', '--prod', '--setup', '--no-setup', '--image']),
  clean: new Set(['--global', '--ports', '--force', '--file']),
  ps: new Set(['--file', '--json', '--all']),
  logs: new Set(['--follow', '--tail', '--file']),
  ports: new Set(['--file', '--json']),
  env: new Set(['--file', '--prod', '--reveal', '--json']),
  run: new Set(['--file', '--prod']),
  exec: new Set(['--file', '--service']),
  volumes: new Set(['--force', '--volume-set', '--file', '--prod', '--json', '--yes', '--all']),
  compose: new Set(['--file', '--prod', '--release', '--image', '--volume-set']),
  k8s: new Set([
    '--file',
    '--prod',
    '--release',
    '--image',
    '--volume-set',
    '--namespace',
    '--secret',
    '--pvc-size',
    '--ingress-host',
    '--ingress-class',
    '--tls-secret',
    '--image-pull-secret',
    '--network-policy',
    '--requests',
    '--limits',
    '--run-as-user',
    '--restricted',
    '--no-restricted',
  ]),
  check: new Set(['--file', '--json']),
  lock: new Set(['--file', '--check', '--upgrade']),
  init: new Set(),
  update: new Set(['--check', '--force', '--json']),
  policy: new Set(['--json']),
  interactive: new Set(['--json']),
};

/** What `portler <word>` takes as a command, also as `portler help <word>`. */
const COMMAND_NAMES: readonly string[] = [...Object.keys(COMMAND_FLAGS), 'help', 'x'];

/** `help` and `version` have no page of their own: their help is the main help. */
const MAIN_HELP_WORDS = new Set(['help', 'version']);

/** The words after `portler volumes` that name a subcommand; the volumes help covers them all. */
const VOLUMES_SUBCOMMANDS = new Set(['list', 'ls', 'fork', 'fork-set', 'remove', 'rm', 'remove-set', 'prune']);

function unknownCommand(words: readonly string[]): UsageError {
  const [first = '', second] = words;
  // `portler compose foo --help` says what `portler compose foo` says.
  if (COMMAND_NAMES.includes(first) && second !== undefined) {
    return new UsageError(`unknown ${first} subcommand "${second}". Run "portler ${first} --help" to see its usage.`);
  }
  return new UsageError(`unknown command "${first}"${didYouMean(first, [...COMMAND_NAMES, 'version'])}. Run "portler --help" to see the commands.`);
}

/** The flags that take the next word as their value, which is never the command. */
const VALUE_FLAGS = new Set([
  '-f', '--file', '--volume-set', '--image', '--release', '--namespace', '--tail', '--drain-ms', '--share', '--service', '--secret',
  '--pvc-size', '--ingress-host', '--ingress-class', '--tls-secret', '--image-pull-secret', '--requests', '--limits', '--run-as-user',
  '--restricted', '--no-restricted',
]);

/** `portler -f other.yml ps`: flags go after the command. */
function flagBeforeCommand(rawArgs: readonly string[]): UsageError {
  let at = 0;
  while (at < rawArgs.length && rawArgs[at]!.startsWith('-')) at += VALUE_FLAGS.has(rawArgs[at]!) ? 2 : 1;
  const command = rawArgs[at];
  // In `logs`, -f is --follow.
  const flags = rawArgs.slice(0, Math.min(at, rawArgs.length)).map((word) => (word === '-f' ? '--file' : word));
  const quote = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`);
  if (command === undefined || !COMMAND_NAMES.includes(command)) {
    return new UsageError(`"${rawArgs[0]}" goes after the command: portler <command> ${flags.map(quote).join(' ')}. Run "portler --help" to see the commands.`);
  }
  return new UsageError(`"${rawArgs[0]}" goes after the command: portler ${[command, ...flags, ...rawArgs.slice(at + 1)].map(quote).join(' ')}`);
}

function validateCommandFlags(command: string, args: ParsedArgs): void {
  const used = [
    ...(args.prod ? ['--prod'] : []),
    ...(args.setup !== undefined ? [args.setup ? '--setup' : '--no-setup'] : []),
    ...(args.detach ? ['--detach'] : []),
    ...(args.follow ? ['--follow'] : []),
    ...(args.tail !== undefined ? ['--tail'] : []),
    ...(args.global ? ['--global'] : []),
    ...(args.ports ? ['--ports'] : []),
    ...(args.force ? ['--force'] : []),
    ...(args.volumes ? ['--volumes'] : []),
    ...(args.json ? ['--json'] : []),
    ...(args.check ? ['--check'] : []),
    ...(args.upgrade ? ['--upgrade'] : []),
    ...(args.yes ? ['--yes'] : []),
    ...(args.all ? ['--all'] : []),
    ...(args.volumeSet !== undefined ? ['--volume-set'] : []),
    ...(args.share !== undefined ? ['--share'] : []),
    ...(args.file !== undefined ? ['--file'] : []),
    ...(args.release !== undefined ? ['--release'] : []),
    ...(args.images !== undefined ? ['--image'] : []),
    ...(args.namespace !== undefined ? ['--namespace'] : []),
    ...(args.service !== undefined ? ['--service'] : []),
    ...(args.secret !== undefined ? ['--secret'] : []),
    ...(args.pvcSizes !== undefined ? ['--pvc-size'] : []),
    ...(args.ingressHosts !== undefined ? ['--ingress-host'] : []),
    ...(args.ingressClass !== undefined ? ['--ingress-class'] : []),
    ...(args.tlsSecret !== undefined ? ['--tls-secret'] : []),
    ...(args.imagePullSecrets !== undefined ? ['--image-pull-secret'] : []),
    ...(args.networkPolicy ? ['--network-policy'] : []),
    ...podSettingFlags(args.podSettings),
    ...(args.reveal ? ['--reveal'] : []),
    ...(args.drainMs !== undefined ? ['--drain-ms'] : []),
  ];
  const allowed = COMMAND_FLAGS;
  // `down --all` lists what it would stop, and stops it with --yes; plain `down` takes no --yes.
  const commandAllowed = command === 'down' && args.all ? new Set([...allowed.down!, '--yes']) : allowed[command];
  if (!commandAllowed) {
    // Before any check of the working folder, so a typo says so wherever it is typed.
    if (command !== 'help') throw unknownCommand([command]);
    return;
  }

  const unsupported = used.filter((flag) => !commandAllowed.has(flag));
  if (unsupported.length > 0) throw new Error(`${unsupported.join(', ')} ${unsupported.length === 1 ? 'does' : 'do'} not apply to "portler ${command}"`);
  if (command === 'update' && args.json && !args.check) throw new UsageError('--json only applies to "portler update --check"');
  if (command === 'lock' && args.check && args.upgrade) throw new UsageError('--check writes nothing, so it does not go with --upgrade');

  if (['ports', 'init', 'check', 'lock', 'update', 'policy'].includes(command) && args.positionals.length > 0) {
    throw new Error(`${command} does not accept positional arguments`);
  }
}

export async function main(rawArgs = process.argv.slice(2)): Promise<number> {
  // What an earlier call in this process set (tests call main more than once) is not this command's.
  warnOfNewerPortler(undefined);
  if (rawArgs.length === 0) {
    printHelp();
    return 0;
  }

  rawArgs = withoutInteractiveForHelp(rawArgs);
  // `x` is short for `exec`, as in mise.
  const command = rawArgs[0] === 'x' ? 'exec' : rawArgs[0]!;

  // Hidden: the port-forward supervisor `up k8s` spawns (src/k8s/forward-supervisor.ts).
  if (command === '__k8s-forward') {
    const spec: unknown = JSON.parse(rawArgs[1] ?? 'null');
    if (!isForwardSpec(spec)) throw new Error('__k8s-forward expects a forward spec JSON argument');
    return runForwardSupervisor(spec);
  }

  const interactive = interactiveArgs(rawArgs);
  if (interactive) {
    ensureSupportedPlatform();
    checkPolicy('interactive');
    return runInteractive(interactive);
  }

  const atStart = ['--help', '-h', '--version', '-v', 'version'].includes(command);
  if (!atStart && !COMMAND_NAMES.includes(command)) {
    // Before the flags are read, so `portler upp --tail 5` names the command, not the flag.
    throw command.startsWith('-') ? flagBeforeCommand(rawArgs) : unknownCommand([command]);
  }

  const args = usage(() => parseArgs(rawArgs.slice(1), command));

  if (command === '--help' || command === '-h' || command === 'help' || args.help) {
    // `portler up --help`, `portler compose render --help`; `portler --help up` and `portler help up --help` too.
    const words = command === 'help' || command.startsWith('-') ? args.positionals : [command, ...args.positionals];
    // `portler volumes nope --help` says what `portler volumes nope` says.
    if (words[0] === 'volumes' && words[1] !== undefined && !VOLUMES_SUBCOMMANDS.has(words[1])) throw unknownCommand(words);
    if (!printHelp(MAIN_HELP_WORDS.has(words[0] ?? '') ? [] : words)) throw unknownCommand(words);
    return 0;
  }

  if (command === '--version' || command === '-v' || command === 'version') {
    if (rawArgs.length > 1) throw new UsageError(`${command} takes no arguments or flags`);
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  // After --help/--version, which must work anywhere (`npm run smoke`), and before
  // anything touches processes or state.
  ensureSupportedPlatform();
  usage(() => validateCommandFlags(command, args));
  if (command !== 'help') checkPolicy(command);
  if (usesProjectState(command, args)) await assertUsablePortlerDir(process.cwd(), { stopOnly: ['down', 'ps', 'logs'].includes(command) });

  // `--all` reads other projects' files: their `version:` warning belongs to a command run in their folder.
  if (!args.all) warnOfNewerPortler((warning) => process.stderr.write(`[portler] warning: ${printable(warning)}\n`));
  // `--all` works on other projects: it unpauses nothing here (`down --all --yes` does, before it stops anything).
  if (UNPAUSING_COMMANDS.has(command) && !args.all) await unpauseLeftovers();
  const exitCode = await runCommand(command, args);
  // `--all` works on other projects: no background release check either.
  if (!args.all) await updateNotice(command, args.json, exitCode);
  return exitCode;
}

// Commands that work with this project's containers; any of them unpauses one an interrupted volume copy left paused.
const UNPAUSING_COMMANDS = new Set(['up', 'down', 'restart', 'ps', 'volumes', 'start', 'logs']);

// What still runs when the policy's only problem is a `version` newer than this Portler: the update that reads it, and
// what stops or shows what runs.
const NEWER_POLICY_COMMANDS = new Set(['update', 'down', 'ps', 'logs']);

/** A policy Portler cannot trust or read stops every command but help, so a broken one never half applies. One that
 * is only too new lets NEWER_POLICY_COMMANDS run without it, with a warning. */
function checkPolicy(command: string): void {
  try {
    currentPolicy();
  } catch (error) {
    // Its `install` and the question of `-i` read the policy themselves, to show what a newer one says; the rest downloads nothing.
    if (error instanceof NewerPolicyError && command === 'interactive') return;
    if (!(error instanceof NewerPolicyError) || !NEWER_POLICY_COMMANDS.has(command)) throw error;
    setNewerPolicyAside();
    process.stderr.write(`[portler] warning: the admin policy ${printable(error.file)} is newer than this Portler reads, so its mirror, CA and proxy settings do not apply to this command; update Portler to a version that reads it, or ask whoever manages this machine\n`);
  }
}

// Every command but these reads or writes `.portler/` in the working directory, so a new one is checked by default.
function usesProjectState(command: string, args: ParsedArgs): boolean {
  // Every project's, from any folder (also the home folder, whose `.portler` is the global one).
  if (args.all) return false;
  if (['init', 'update', 'help', 'check', 'lock', 'compose', 'start', 'exec', 'policy', 'interactive'].includes(command)) return false;
  if (command === 'clean') return !args.global || args.ports;
  if (command === 'k8s') return !args.prod && args.release === undefined;
  return true;
}

async function runCommand(command: string, args: ParsedArgs): Promise<number> {
  switch (command) {
    case 'start':
      return commandStart(args);
    case 'setup':
      return commandSetup(args);
    case 'up':
      return commandUp(args);
    case 'down':
      return args.all ? commandDownAll(args) : commandDown(args);
    case 'restart':
      return commandRestart(args);
    case 'clean':
      return commandClean(args);
    case 'ps':
      return args.all ? commandPsAll(args) : commandPs(args);
    case 'logs':
      return commandLogs(args);
    case 'ports':
      return commandPorts(args);
    case 'env':
      return commandEnv(args);
    case 'run':
      return commandRun(args);
    case 'exec':
      return commandExec(args);
    case 'volumes':
      return args.all ? commandVolumesAll(args) : commandVolumes(args);
    case 'compose':
      return commandCompose(args);
    case 'k8s':
      return commandK8s(args);
    case 'check':
      return commandCheck(args);
    case 'lock':
      return commandLock(args);
    case 'init':
      return commandInit();
    case 'update':
      return commandUpdate(args);
    case 'policy':
      return commandPolicy(args);
    case 'interactive':
      return commandInteractive(args);
    default:
      throw unknownCommand([command]);
  }
}

export async function runCli(): Promise<void> {
  keepRunningWhenOutputCloses();
  try {
    const exitCode = await main();
    process.exitCode = exitCode;
  } catch (error) {
    process.stderr.write(`[portler] error: ${printable(describeStateError(error) ?? (error as Error).message)}\n`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
  // The work is done, but its output is incomplete.
  if (outputFailed()) process.exitCode ||= 1;
  // A write to a reader that stopped reading stays pending, and Node waits for it before it exits; so does the open
  // pipe of a lookup `--all` gave up on.
  if (abandonedStalledReader() || abandonedLookups()) process.exit();
}
