// The `portler` commands each action runs. Every action is a normal command line an agent could type; the app adds
// nothing to it (never --force), and only decides which command fits and whether to ask first.
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { currentSettings, runningServices, shortPath, type Project, type Volume } from './data.ts';

/** One `portler` command line, run in `cwd`. `env` entries are set for it (an empty value clears a fallback). */
export interface Step {
  cwd: string;
  args: string[];
  env?: Record<string, string>;
}

export interface Plan {
  steps: Step[];
  /** Asked, with y/n, before the steps run. */
  confirm?: string;
  /** After the first step, the app shows its output and asks this before the rest run (`volumes prune`). */
  confirmAfterFirst?: string;
  /** The plan starts services (`portler up -i` quits after it). */
  up?: boolean;
  /** For `down` then `up`: what the second step starts, kept as the screen's choice if a step fails. */
  again?: UpChoice;
}

/** A refused action: the reason is shown instead. */
export interface Blocked {
  blocked: string;
}

export type Outcome = Plan | Blocked;

export function isBlocked(outcome: Outcome): outcome is Blocked {
  return 'blocked' in outcome;
}

/** What the person picked for `up`. `services` empty means all of them. */
export interface UpChoice {
  services: string[];
  /** `null` for the base set, undefined to keep what runs (the base set for a stopped project). */
  volumeSet: string | null | undefined;
  /** `null` for not shared, undefined to keep what runs (not shared for a stopped project). */
  share: string | null | undefined;
  /** `--prod` and `--image` pins a failed relaunch had, for the next `up` of the stopped stack. */
  pins?: string[];
}

// Portler's rules: services as in src/config/loader.ts, sets as a `name:` (1-40 characters, no "--").
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const SET_NAME = /^[a-z0-9](?:[a-z0-9_.-]{0,38}[a-z0-9])?$/;
const VOLUME_NAME = /^portler-[A-Za-z0-9][A-Za-z0-9_.-]*$/;
// `proxy` in `ps --all` is the reverse proxy of a `proxy:` block, which `up` and `restart` start with the stack.
const PROXY = 'proxy';

/** Undefined when Portler takes the name as a volume set. */
export function setNameProblem(name: string): string | undefined {
  if (!name) return 'type a name';
  if (name.length > 40) return 'at most 40 characters';
  if (name.includes('--')) return 'no "--" in a set name';
  if (!SET_NAME.test(name)) return 'a-z, 0-9, _ . and -, starting and ending with a letter or digit';
  return undefined;
}

/** Undefined for an IPv4 or IPv6 address; Portler checks that it is one of this machine's. */
export function shareTargetProblem(target: string): string | undefined {
  return isIP(target) === 0 ? 'one IP address of this machine, like 192.168.1.20' : undefined;
}

function blockedByProject(project: Project): Blocked | undefined {
  if (project.folder === 'gone') return { blocked: `${project.name}'s folder is gone; "portler clean --global" stops what it left running` };
  if (project.folder === 'unknown') return { blocked: `${project.name}'s folder cannot be checked` };
  const odd = project.services.find((service) => !SERVICE_NAME.test(service.name));
  // A name from .portler/pids.json that portler.yml could not have given; as an argument it could be a flag.
  if (odd) return { blocked: `${project.name} records a service named "${odd.name}" that Portler does not accept; use portler itself` };
  return undefined;
}

/** `--file` when `up` last read another file than the folder's portler.yml. */
function fileArgs(project: Project): string[] {
  const file = project.config.file;
  if (!file || ['portler.yml', 'portler.yaml'].some((name) => file === path.join(project.dir, name))) return [];
  return ['--file', file];
}

function isK8s(project: Project): boolean {
  return project.services.some((service) => service.mode === 'k8s' && service.status !== 'stopped');
}

function isProd(project: Project): boolean {
  return runningServices(project).some((service) => service.prod);
}

// The shell that opened the app may set these for one folder; the app's picks apply to every project instead, as
// `ps --all` ignores them too.
const FALLBACKS = ['PORTLER_VOLUME_SET', 'PORTLER_SHARE'];

/** A step with the volume set and share fallbacks of the app's environment cleared. */
function step(cwd: string, args: string[], env: NodeJS.ProcessEnv): Step {
  const cleared = Object.fromEntries(FALLBACKS.filter((name) => env[name]).map((name) => [name, '']));
  return Object.keys(cleared).length > 0 ? { cwd, args, env: cleared } : { cwd, args };
}

function settingArgs(choice: UpChoice, share: boolean): string[] {
  return [...(choice.volumeSet ? ['--volume-set', choice.volumeSet] : []), ...(share && choice.share ? ['--share', choice.share] : [])];
}

/** `--image <service>=<image>` for the pins the running services were started with. */
function imageArgs(project: Project): string[] {
  return runningServices(project).flatMap((service) => (service.image ? ['--image', `${service.name}=${service.image}`] : []));
}

function relaunchArgs(project: Project): string[] {
  return [...(isProd(project) ? ['--prod'] : []), ...imageArgs(project)];
}

function upStep(project: Project, services: readonly string[], choice: UpChoice, env: NodeJS.ProcessEnv, again: boolean): Step {
  const relaunch = again ? relaunchArgs(project) : (choice.pins ?? []);
  return step(project.dir, ['up', '-d', ...services.filter((name) => name !== PROXY), ...relaunch, ...settingArgs(choice, true), ...fileArgs(project)], env);
}

/**
 * `up -d` for a stopped project. With services running, `up` refuses them, so: nothing new to start says so;
 * stopped services with unchanged settings start with `restart <service>`, which keeps the stack's flags; a new volume
 * set or share needs `down` first, which the person confirms.
 */
export function planUp(project: Project, choice: UpChoice, volumes: readonly Volume[] = [], env: NodeJS.ProcessEnv = process.env): Outcome {
  const refused = blockedByProject(project);
  if (refused) return refused;
  const maybeRunning = project.services.filter((service) => service.status === 'unknown').map((service) => service.name);
  if (maybeRunning.length > 0) return { blocked: `Portler cannot tell whether ${maybeRunning.join(', ')} still run${maybeRunning.length === 1 ? 's' : ''}; see portler ps` };
  const running = runningServices(project).map((service) => service.name);
  const wanted = choice.services.length > 0 ? choice.services : project.services.map((service) => service.name);
  if (running.length === 0) return { up: true, steps: [upStep(project, choice.services, choice, env, false)] };
  if (isK8s(project)) return { blocked: `${project.name} runs in Kubernetes; use portler down k8s and portler up k8s -d` };

  const now = currentSettings(project, volumes);
  const prod = isProd(project);
  // An unknown current set counts as changed when services run on several; when none mounts a set volume, the set
  // only matters for the services still to start.
  const setChanged = choice.volumeSet !== undefined && choice.volumeSet !== now.volumeSet && (now.volumeSet !== undefined || now.mixedSets);
  // `now.share` undefined: services run with different shares, so any picked share changes some of them.
  const shareChanged = choice.share !== undefined && choice.share !== now.share;
  if (setChanged || shareChanged) {
    if (prod && shareChanged) return { blocked: `${project.name} runs with --prod, which takes no --share` };
    if (now.mixedSets && choice.volumeSet === undefined) return { blocked: `${project.name}'s services run on different volume sets; pick one first` };
    if (now.share === undefined && choice.share === undefined && running.length > 0) return { blocked: `${project.name}'s services run with different shares; pick one first` };
    const what = [setChanged ? `volume set ${choice.volumeSet ?? 'base'}` : '', shareChanged ? (choice.share ? `share ${choice.share}` : 'no share') : '']
      .filter(Boolean)
      .join(' and ');
    // `down` forgets the stack's share and set, so the new `up` names the ones that stay.
    const picked = choice.services.length > 0 ? [...new Set([...running, ...choice.services])] : running;
    const again: UpChoice = {
      services: picked.length < project.services.length ? picked : [],
      volumeSet: choice.volumeSet === undefined ? now.volumeSet : choice.volumeSet,
      share: choice.share === undefined ? now.share : choice.share,
      pins: relaunchArgs(project),
    };
    return {
      up: true,
      again,
      confirm: `${project.name} runs ${running.length} service${running.length === 1 ? '' : 's'}. Stop ${project.name} and start it again with ${what}?`,
      steps: [step(project.dir, ['down', ...fileArgs(project)], env), upStep(project, again.services, again, env, true)],
    };
  }
  const toStart = wanted.filter((name) => name !== PROXY && !running.includes(name));
  if (toStart.length === 0) {
    const noSet = choice.volumeSet !== undefined && choice.volumeSet !== now.volumeSet ? ' and mount no volume of a set, so the set changes nothing for them' : '';
    return { blocked: `${wanted.length === 1 ? wanted[0] + ' runs' : 'they run'} already${noSet}; r restarts` };
  }
  // `restart` replays each service's recorded set; a service that never ran with one needs the set named.
  const set = settingArgs({ ...choice, volumeSet: choice.volumeSet === undefined ? now.volumeSet : choice.volumeSet }, false);
  return { up: true, steps: [step(project.dir, ['restart', ...toStart, ...set, ...fileArgs(project)], env)] };
}

export function planDown(project: Project, services: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): Outcome {
  const refused = blockedByProject(project);
  if (refused) return refused;
  const live = project.services.filter((service) => service.status === 'running' || service.status === 'unknown').map((service) => service.name);
  if (live.length === 0) return { blocked: `${project.name} is not running` };
  const stopping = services.length > 0 ? services.filter((name) => live.includes(name)) : live;
  if (stopping.length === 0) return { blocked: `${services.join(', ')} ${services.length === 1 ? 'is' : 'are'} not running` };
  const mode = isK8s(project) ? ['k8s'] : [];
  return {
    confirm: `Stop ${services.length > 0 ? stopping.join(', ') + ' in ' + project.name : project.name} (${stopping.length} service${stopping.length === 1 ? '' : 's'})?`,
    steps: [step(project.dir, ['down', ...mode, ...(services.length > 0 ? stopping : []), ...fileArgs(project)], env)],
  };
}

export function planRestart(project: Project, services: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): Outcome {
  const refused = blockedByProject(project);
  if (refused) return refused;
  if (runningServices(project).length === 0) return { blocked: `${project.name} is not running; u starts it` };
  if (isK8s(project)) return { blocked: `${project.name} runs in Kubernetes; use portler down k8s and portler up k8s -d` };
  return { steps: [step(project.dir, ['restart', ...services.filter((name) => name !== PROXY), ...fileArgs(project)], env)] };
}

export function planLogs(project: Project, service?: string, env: NodeJS.ProcessEnv = process.env): Outcome {
  const refused = blockedByProject(project);
  if (refused) return refused;
  return { steps: [step(project.dir, ['logs', ...(service ? [service] : []), '--follow', '--tail', '100', ...fileArgs(project)], env)] };
}

/**
 * What removing a volume runs, if anything. Only a volume nothing uses, and only through `volumes remove` in its
 * project's folder, or `volumes prune` in the checkout a gone linked checkout was made from; Portler checks again.
 */
export function planRemoveVolume(volume: Volume, home: string, exists: (dir: string) => boolean = existsSync): Outcome {
  const name = volume.name ?? volume.fullName;
  if (volume.use === 'running' || volume.use === 'stopped') {
    const by = volume.users.map((user) => user.container).join(', ');
    return { blocked: `${name} is in use by ${by || 'a container'}; ${volume.use === 'running' ? 'stop it' : 'remove the stopped container'} first` };
  }
  if (volume.use !== 'none') return { blocked: `Portler cannot tell what uses ${name}, so it is not removed` };
  if (!VOLUME_NAME.test(volume.fullName)) return { blocked: `"${volume.fullName}" is no Portler volume name` };
  if (volume.ownerKind === 'name') {
    return { blocked: `${name} is a production volume; remove it in the project's folder with "portler volumes remove ${volume.fullName} --prod"` };
  }
  if (volume.ownerKind !== 'folder' || !volume.owner) return { blocked: `${name} has no Portler owner label; Portler does not remove it` };
  if (volume.ownerFolder === 'present') {
    return {
      confirm: `Delete volume ${volume.fullName} and all its data? This cannot be undone.`,
      steps: [{ cwd: volume.owner, args: ['volumes', 'remove', volume.fullName] }],
    };
  }
  if (volume.ownerFolder === 'gone' && volume.source) {
    if (!exists(volume.source)) return { blocked: `${shortPath(volume.source, home)}, the checkout ${name} was copied from, is gone too` };
    return {
      steps: [
        { cwd: volume.source, args: ['volumes', 'prune'] },
        { cwd: volume.source, args: ['volumes', 'prune', '--yes'] },
      ],
      confirmAfterFirst: `Delete every volume listed above (all of ${shortPath(volume.source, home)}'s gone checkouts)?`,
    };
  }
  if (volume.ownerFolder === 'gone') {
    return { blocked: `${shortPath(volume.owner, home)} is gone and was no linked checkout, so no Portler command removes ${name}` };
  }
  return { blocked: `${shortPath(volume.owner, home)} cannot be checked` };
}

// Characters a POSIX shell takes as they are.
const PLAIN = /^[A-Za-z0-9_./:=@%+,-]+$/;

export function shellQuote(word: string): string {
  if (PLAIN.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The command as a person would type it, shown before it runs: `cd ~/dev/todo && portler up -d`. */
export function describeStep(step: Step, home: string): string {
  const cwd = shortPath(step.cwd, home);
  const dir = cwd.startsWith('~/') ? '~/' + cwd.slice(2).split('/').map(shellQuote).join('/') : shellQuote(cwd);
  const env = Object.entries(step.env ?? {}).map(([key, value]) => `${key}=${value === '' ? '' : shellQuote(value)} `);
  return `cd ${dir} && ${env.join('')}portler ${step.args.map(shellQuote).join(' ')}`;
}
