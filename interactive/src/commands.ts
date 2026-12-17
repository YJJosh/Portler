// The `portler` commands each action runs. Every action is a normal command line an agent could type; the app adds
// nothing to it (never --force), and only decides which command fits and whether to ask first.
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
  /** `null` for the base set, undefined to leave it to Portler (PORTLER_VOLUME_SET, or the base set). */
  volumeSet: string | null | undefined;
  /** `null` for not shared, undefined to keep what runs (or PORTLER_SHARE). */
  share: string | null | undefined;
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

/** The set and share flags, and env that clears a fallback the person overrode with "base" or "off". */
function settingsFor(choice: UpChoice, env: NodeJS.ProcessEnv, share: boolean): { args: string[]; env?: Record<string, string> } {
  const args: string[] = [];
  const cleared: Record<string, string> = {};
  if (choice.volumeSet) args.push('--volume-set', choice.volumeSet);
  else if (choice.volumeSet === null && env.PORTLER_VOLUME_SET) cleared.PORTLER_VOLUME_SET = '';
  if (share && choice.share) args.push('--share', choice.share);
  else if (share && choice.share === null && env.PORTLER_SHARE) args.push('--share', 'none');
  return Object.keys(cleared).length > 0 ? { args, env: cleared } : { args };
}

function upStep(project: Project, services: readonly string[], choice: UpChoice, env: NodeJS.ProcessEnv, prod: boolean): Step {
  const settings = settingsFor(choice, env, true);
  const args = ['up', '-d', ...services.filter((name) => name !== PROXY), ...(prod ? ['--prod'] : []), ...settings.args, ...fileArgs(project)];
  return settings.env ? { cwd: project.dir, args, env: settings.env } : { cwd: project.dir, args };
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
  if (running.length === 0) return { steps: [upStep(project, choice.services, choice, env, false)] };
  if (isK8s(project)) return { blocked: `${project.name} runs in Kubernetes; use portler down k8s and portler up k8s -d` };

  const now = currentSettings(project, volumes);
  const prod = isProd(project);
  const setChanged = choice.volumeSet !== undefined && now.volumeSet !== undefined && choice.volumeSet !== now.volumeSet;
  const shareChanged = choice.share !== undefined && (choice.share ?? null) !== (now.share ?? null);
  if (setChanged || shareChanged) {
    if (prod && shareChanged) return { blocked: `${project.name} runs with --prod, which takes no --share` };
    if (now.mixedSets && choice.volumeSet === undefined) return { blocked: `${project.name}'s services run on different volume sets; pick one first` };
    const what = [setChanged ? `volume set ${choice.volumeSet ?? 'base'}` : '', shareChanged ? (choice.share ? `share ${choice.share}` : 'no share') : '']
      .filter(Boolean)
      .join(' and ');
    // `down` forgets the stack's share and set, so the new `up` names the ones that stay.
    const again: UpChoice = {
      services: choice.services.length > 0 ? choice.services : running.length < project.services.length ? running : [],
      volumeSet: choice.volumeSet === undefined ? now.volumeSet : choice.volumeSet,
      share: choice.share === undefined ? now.share : choice.share,
    };
    return {
      confirm: `${project.name} runs ${running.length} service${running.length === 1 ? '' : 's'}. Stop ${project.name} and start it again with ${what}?`,
      steps: [{ cwd: project.dir, args: ['down', ...fileArgs(project)] }, upStep(project, again.services, again, env, prod)],
    };
  }
  const toStart = wanted.filter((name) => name !== PROXY && !running.includes(name));
  if (toStart.length === 0) return { blocked: `${wanted.length === 1 ? wanted[0] + ' runs' : 'they run'} already; r restarts` };
  // `restart` replays each service's recorded set; a service that never ran with one needs the set named.
  const settings = settingsFor({ ...choice, volumeSet: choice.volumeSet === undefined ? now.volumeSet : choice.volumeSet }, env, false);
  const args = ['restart', ...toStart, ...settings.args, ...fileArgs(project)];
  return { steps: [settings.env ? { cwd: project.dir, args, env: settings.env } : { cwd: project.dir, args }] };
}

export function planDown(project: Project, services: readonly string[] = []): Outcome {
  const refused = blockedByProject(project);
  if (refused) return refused;
  const live = project.services.filter((service) => service.status === 'running' || service.status === 'unknown').map((service) => service.name);
  if (live.length === 0) return { blocked: `${project.name} is not running` };
  const stopping = services.length > 0 ? services.filter((name) => live.includes(name)) : live;
  if (stopping.length === 0) return { blocked: `${services.join(', ')} ${services.length === 1 ? 'is' : 'are'} not running` };
  const mode = isK8s(project) ? ['k8s'] : [];
  return {
    confirm: `Stop ${services.length > 0 ? stopping.join(', ') + ' in ' + project.name : project.name} (${stopping.length} service${stopping.length === 1 ? '' : 's'})?`,
    steps: [{ cwd: project.dir, args: ['down', ...mode, ...(services.length > 0 ? stopping : []), ...fileArgs(project)] }],
  };
}

export function planRestart(project: Project, services: readonly string[] = []): Outcome {
  const refused = blockedByProject(project);
  if (refused) return refused;
  if (runningServices(project).length === 0) return { blocked: `${project.name} is not running; u starts it` };
  if (isK8s(project)) return { blocked: `${project.name} runs in Kubernetes; use portler down k8s and portler up k8s -d` };
  return { steps: [{ cwd: project.dir, args: ['restart', ...services, ...fileArgs(project)] }] };
}

export function planLogs(project: Project, service?: string): Outcome {
  const refused = blockedByProject(project);
  if (refused) return refused;
  return { steps: [{ cwd: project.dir, args: ['logs', ...(service ? [service] : []), '--follow', '--tail', '100', ...fileArgs(project)] }] };
}

/**
 * What removing a volume runs, if anything. Only a volume nothing uses, and only through `volumes remove` in its
 * project's folder, or `volumes prune` in the checkout a gone linked checkout was made from; Portler checks again.
 */
export function planRemoveVolume(volume: Volume, home: string): Outcome {
  const name = volume.name ?? volume.fullName;
  if (volume.use === 'running' || volume.use === 'stopped') {
    const by = volume.users.map((user) => user.container).join(', ');
    return { blocked: `${name} is in use by ${by || 'a container'}; stop it first` };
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
