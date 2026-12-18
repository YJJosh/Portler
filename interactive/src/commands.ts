// The `portler` commands each action runs. Every action is a normal command line an agent could type; the app adds
// nothing to it (never --force), and only decides which command fits and whether to ask first.
import { existsSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { currentSettings, runningServices, shortPath, title, type Project, type Service, type Volume } from './data.ts';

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
  /** For `down` then `up`: what the second step starts, which `u` runs again if a step fails. */
  again?: Relaunch;
  /** For a whole project: checkouts the steps leave out, each with the reason. Shown with the question. */
  skipped?: string[];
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
}

// Portler's rules: services as in src/config/loader.ts, sets as a `name:` (1-40 characters, no "--").
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const SET_NAME = /^[a-z0-9](?:[a-z0-9_.-]{0,38}[a-z0-9])?$/;
const VOLUME_NAME = /^portler-[A-Za-z0-9][A-Za-z0-9_.-]*$/;
// `proxy` in `ps --all` is the reverse proxy of a `proxy:` block, which `up` and `restart` start with the stack.
const PROXY = 'proxy';
const MODE_WORDS = ['docker', 'k8s'];

/** The services to name on the command line: without the proxy of a `proxy:` block (a service may be named proxy too). */
function named(project: Project, services: readonly string[]): string[] {
  return project.projectUrl ? services.filter((name) => name !== PROXY) : [...services];
}

/** Picked services that all drop out (only the proxy) would leave a command for the whole stack. */
function onlyProxy(project: Project, services: readonly string[]): Blocked | undefined {
  return services.length > 0 && named(project, services).length === 0 ? { blocked: 'the proxy starts and stops with the stack; pick a service' } : undefined;
}

/** Undefined when Portler takes the name as a volume set. */
export function setNameProblem(name: string): string | undefined {
  if (!name) return 'type a name';
  if (name.length > 40) return 'at most 40 characters';
  if (name.includes('--')) return 'no "--" in a set name';
  if (!SET_NAME.test(name)) return 'a-z, 0-9, _ . and -, starting and ending with a letter or digit';
  return undefined;
}

function addressList(addresses: readonly string[]): BlockList {
  const list = new BlockList();
  for (const address of addresses) list.addAddress(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
  return list;
}

/**
 * Undefined for an address of this machine that Portler can share on (`resolveShare` in src/share/settings.ts); asked
 * before a `down`, as `up` would refuse the address only after it.
 */
export function shareTargetProblem(
  target: string,
  own: readonly string[] = Object.values(os.networkInterfaces()).flatMap((entries) => (entries ?? []).map((entry) => entry.address)),
): string | undefined {
  const family = isIP(target);
  if (family === 0 || target.includes('%')) return 'one IP address of this machine, like 192.168.1.20';
  const type = family === 6 ? 'ipv6' : 'ipv4';
  if (addressList(['0.0.0.0', '::']).check(target, type)) return 'one address of this machine, not every network';
  const loopback = addressList(['::1']);
  loopback.addSubnet('127.0.0.0', 8);
  if (loopback.check(target, type)) return 'other machines cannot reach a loopback address';
  return addressList(own).check(target, type) ? undefined : 'no network interface of this machine has that address';
}

function blockedByProject(project: Project): Blocked | undefined {
  if (project.folder === 'gone') return { blocked: `${title(project)}'s folder is gone; "portler clean --global" stops what it left running` };
  if (project.folder === 'unknown') return { blocked: `${title(project)}'s folder cannot be checked` };
  const odd = project.services.find((service) => !SERVICE_NAME.test(service.name));
  // A name from .portler/pids.json that portler.yml could not have given; as an argument it could be a flag.
  if (odd) return { blocked: `${title(project)} records a service named "${odd.name}" that Portler does not accept; use portler itself` };
  // As the first argument, `docker` and `k8s` name a mode, so `down k8s` would stop the whole stack.
  const mode = project.services.find((service) => MODE_WORDS.includes(service.name));
  if (mode) return { blocked: `${title(project)} has a service named "${mode.name}", which Portler reads as a mode; use portler itself` };
  return undefined;
}

/** `--file` when `up` last read another file than the folder's portler.yml (Portler prefers it to portler.yaml). */
function fileArgs(project: Project): string[] {
  const file = project.config.file;
  if (!file || file === path.join(project.dir, 'portler.yml')) return [];
  return ['--file', file];
}

function isK8s(project: Project): boolean {
  return project.services.some((service) => service.mode === 'k8s' && service.status !== 'stopped');
}

// The shell that opened the app may set these for one folder; the app's picks apply to every project instead, as
// `ps --all` ignores them too.
const FALLBACKS = ['PORTLER_VOLUME_SET', 'PORTLER_SHARE'];

/** A step with the volume set and share fallbacks of the app's environment cleared. */
function step(cwd: string, args: string[], env: NodeJS.ProcessEnv): Step {
  const cleared = Object.fromEntries(FALLBACKS.filter((name) => env[name]).map((name) => [name, '']));
  return Object.keys(cleared).length > 0 ? { cwd, args, env: cleared } : { cwd, args };
}

function settingArgs(choice: Pick<UpChoice, 'volumeSet' | 'share'>, share: boolean): string[] {
  return [...(choice.volumeSet ? ['--volume-set', choice.volumeSet] : []), ...(share && choice.share ? ['--share', choice.share] : [])];
}

/** What a `down` then `up` starts again; kept, when a step fails, as the plan `u` runs again. */
export interface Relaunch {
  /** Empty: all services. */
  services: string[];
  volumeSet: string | null | undefined;
  share: string | null | undefined;
  /** The `--prod`, `--no-setup` and `--image` pins of the services it starts, read before the `down`. */
  pins: string[];
}

/**
 * `--prod` when every running service runs with it (every dead one, when none runs); undefined when only some do. The
 * proxy of a `proxy:` block is Portler's own and records no --prod.
 */
function prodArgs(project: Project): string[] | undefined {
  const counted = (services: Service[]): Service[] => services.filter((service) => !(project.projectUrl !== null && service.name === PROXY));
  const running = counted(runningServices(project));
  const pool = running.length > 0 ? running : counted(project.services.filter((service) => service.status === 'dead'));
  const prod = pool.filter((service) => service.prod).length;
  if (prod === 0) return [];
  return prod === pool.length ? ['--prod'] : undefined;
}

/** `--no-setup` when every running service was started with it; undefined when only some were. */
function setupArgs(project: Project): string[] | undefined {
  const running = runningServices(project).filter((service) => !(project.projectUrl !== null && service.name === PROXY));
  const without = running.filter((service) => service.setup === false).length;
  if (without === 0) return [];
  return without === running.length ? ['--no-setup'] : undefined;
}

function mixedSetup(project: Project): Blocked {
  return { blocked: `${title(project)} runs some services with --no-setup and some without; use portler itself` };
}

/** The picked services Portler has no record of: `restart` would start them in local mode on the base set. */
function stoppedOf(project: Project, services: readonly string[]): string[] {
  return named(project, services).filter((name) => project.services.some((service) => service.name === name && service.status === 'stopped'));
}

function mixedProd(project: Project): Blocked {
  return { blocked: `${title(project)} runs some services with --prod and some without; use portler itself` };
}

/** `--image` pins recorded for the services an `up` starts (Portler refuses a pin for one it does not start). */
function pinsFor(project: Project, services: readonly string[], prod: readonly string[]): string[] {
  const pinned = project.services.filter(
    (service) => (service.status === 'running' || service.status === 'dead') && service.image && (services.length === 0 || services.includes(service.name)),
  );
  return [...prod, ...pinned.flatMap((service) => ['--image', `${service.name}=${service.image}`])];
}

function relaunchSteps(project: Project, relaunch: Relaunch, env: NodeJS.ProcessEnv): Step[] {
  return [
    step(project.dir, ['down', ...fileArgs(project)], env),
    step(project.dir, ['up', '-d', ...named(project, relaunch.services), ...relaunch.pins, ...settingArgs(relaunch, true), ...fileArgs(project)], env),
  ];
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
  const proxyOnly = onlyProxy(project, choice.services);
  if (proxyOnly) return proxyOnly;
  const all = project.services.map((service) => service.name);
  const running = runningServices(project).map((service) => service.name);
  const wanted = choice.services.length > 0 ? choice.services : all;
  // A dead pod forward counts too: Kubernetes stacks are left to the CLI.
  if (isK8s(project)) return { blocked: `${title(project)} runs in Kubernetes; use portler down k8s and portler up k8s -d` };
  // The proxy of a `proxy:` block starts with any `up` or `restart`, so a dead one is no dead service of the stack.
  const dead = project.services.filter((service) => service.status === 'dead' && !(project.projectUrl !== null && service.name === PROXY));
  if (running.length === 0 && dead.length > 0) {
    // Portler still records how they ran (--prod, images, set, run mode); `restart` starts them again that way.
    if (choice.volumeSet !== undefined || choice.share !== undefined) {
      return { blocked: `${title(project)}'s services died; backspace clears the picks so u starts them again as they ran, or run portler down first` };
    }
    const fresh = stoppedOf(project, choice.services);
    if (fresh.length > 0) {
      const names = dead.map((service) => service.name).join(', ');
      return { blocked: `${names} died; backspace clears the picks so u starts ${dead.length === 1 ? 'it' : 'them'} again first, then pick ${fresh.join(', ')}` };
    }
    const prod = prodArgs(project);
    if (!prod) return mixedProd(project);
    return { up: true, steps: [step(project.dir, ['restart', ...named(project, choice.services), ...prod, ...fileArgs(project)], env)] };
  }
  if (running.length === 0) {
    return { up: true, steps: [step(project.dir, ['up', '-d', ...named(project, choice.services), ...settingArgs(choice, true), ...fileArgs(project)], env)] };
  }
  const prod = prodArgs(project);
  if (!prod) return mixedProd(project);

  const setup = setupArgs(project);

  const now = currentSettings(project, volumes);
  const target = choice.volumeSet === undefined ? now.volumeSet : choice.volumeSet;
  // `restart` replays a dead service's recorded set, for its dependencies too, and has no flag for the base set: on
  // base, a dead service recorded on a set is left to `down` first. (A stopped service has no record, so no set.)
  const onSet = target === null ? dead.filter((service) => service.volumeSet) : [];
  if (onSet.length > 0) {
    const names = onSet.map((service) => service.name).join(', ');
    return { blocked: `${names} died on volume set ${onSet[0]!.volumeSet}, and restart would start ${onSet.length === 1 ? 'it' : 'them'} there again; run portler down first, then u` };
  }
  // An unknown current set counts as changed when services run on several; when none mounts a set volume, the set
  // only matters for the services still to start.
  const setChanged = choice.volumeSet !== undefined && choice.volumeSet !== now.volumeSet && (now.volumeSet !== undefined || now.mixedSets);
  // `now.share` undefined: services run with different shares, so any picked share changes some of them.
  const shareChanged = choice.share !== undefined && choice.share !== now.share;
  if ((setChanged || shareChanged) && dead.length > 0) {
    // Their records (--prod, images, set) would be lost by `down`, and the JSON cannot say all of them.
    const names = dead.map((service) => service.name).join(', ');
    return { blocked: `${names} died; u with nothing new picked starts ${dead.length === 1 ? 'it' : 'them'} again as recorded, or run portler down first` };
  }
  // The proxy of a `proxy:` block is a local process in either mode.
  const live = runningServices(project).filter((service) => !(project.projectUrl !== null && service.name === PROXY));
  if (setChanged || shareChanged) {
    // A stack with only containers may come from `up docker` or from plain `up`; the app leaves starting it anew
    // with other settings to the user.
    if (live.length > 0 && live.every((service) => service.mode === 'docker')) {
      return { blocked: `${title(project)} runs only in containers; to change its settings run portler down, then portler up -d (or portler up docker -d) with the new ones` };
    }
    if (prod.length > 0 && shareChanged && choice.share) return { blocked: `${title(project)} runs with --prod, which takes no --share` };
    if (now.mixedSets && choice.volumeSet === undefined) return { blocked: `${title(project)}'s services run on different volume sets; pick one first` };
    if (now.share === undefined && choice.share === undefined) return { blocked: `${title(project)}'s services run with different shares; pick one first` };
    // Only `up` reads Tailscale's status, after the `down`.
    const tailscaleNote = shareChanged && choice.share?.startsWith('tailscale') ? ' If Portler cannot use Tailscale here, it stays stopped.' : '';
    // `up` would run the skipped setup steps (migrations, seeds).
    if (!setup) return mixedSetup(project);
    const what = [setChanged ? `volume set ${target ?? 'base'}` : '', shareChanged ? (choice.share ? `share ${choice.share}` : 'no share') : '']
      .filter(Boolean)
      .join(' and ');
    // `down` forgets the stack's flags, so the new `up` names what ran and what is picked.
    const starts = named(project, [...new Set([...running, ...choice.services])]);
    // Only the proxy running: `up` starts the whole stack.
    const services = starts.length === 0 || named(project, all).every((name) => starts.includes(name)) ? [] : starts;
    const relaunch: Relaunch = { services, volumeSet: target, share: choice.share === undefined ? now.share : choice.share, pins: pinsFor(project, services, [...prod, ...setup]) };
    return {
      up: true,
      again: relaunch,
      confirm: `${title(project)} runs ${running.length} service${running.length === 1 ? '' : 's'}. Stop ${title(project)} and start it again with ${what}?${tailscaleNote}`,
      steps: relaunchSteps(project, relaunch, env),
    };
  }
  const toStart = named(project, wanted).filter((name) => !running.includes(name));
  if (toStart.length === 0) {
    const noSet = choice.volumeSet !== undefined && choice.volumeSet !== now.volumeSet ? ` and ${wanted.length === 1 ? 'mounts' : 'mount'} no volume of a set, so the set changes nothing` : '';
    return { blocked: `${wanted.length === 1 ? wanted[0] + ' runs' : 'they run'} already${noSet}; r restarts` };
  }
  // `restart` replays each service's recorded run mode, set, setup choice and --prod; one that never ran with them needs them named.
  const modes = new Set(live.map((service) => service.runMode ?? (service.mode === 'docker' ? 'unknown' : 'local')));
  if (modes.size > 1 || modes.has('unknown')) {
    return { blocked: `Portler cannot tell whether ${title(project)} was started with "portler up docker"; run portler restart [docker] ${toStart.join(' ')} yourself` };
  }
  const fresh = stoppedOf(project, toStart).length > 0;
  if (fresh && !setup) return mixedSetup(project);
  return { up: true, steps: [step(project.dir, ['restart', ...(modes.has('docker') ? ['docker'] : []), ...toStart, ...prod, ...(fresh ? setup! : []), ...settingArgs({ volumeSet: target, share: null }, false), ...fileArgs(project)], env)] };
}

/**
 * `u` after a `down` then `up` failed: the same two steps again, as the stack may be half down and no longer show
 * what ran. A volume set, share or services picked since replace the ones of the failed `up`.
 */
export function planRetry(project: Project, relaunch: Relaunch, choice: UpChoice, env: NodeJS.ProcessEnv = process.env): Outcome {
  const refused = blockedByProject(project);
  if (refused) return refused;
  const maybeRunning = project.services.filter((service) => service.status === 'unknown').map((service) => service.name);
  if (maybeRunning.length > 0) return { blocked: `Portler cannot tell whether ${maybeRunning.join(', ')} still run${maybeRunning.length === 1 ? 's' : ''}; see portler ps` };
  if (isK8s(project)) return { blocked: `${title(project)} runs in Kubernetes; use portler down k8s and portler up k8s -d` };
  const proxyOnly = onlyProxy(project, choice.services);
  if (proxyOnly) return proxyOnly;
  const services = choice.services;
  const pins: string[] = [];
  for (let index = 0; index < relaunch.pins.length; index += 1) {
    const arg = relaunch.pins[index]!;
    if (arg !== '--image') pins.push(arg);
    else if (services.length === 0 || services.includes(relaunch.pins[index + 1]!.split('=')[0]!)) pins.push(arg, relaunch.pins[index + 1]!);
    if (arg === '--image') index += 1;
  }
  const next: Relaunch = {
    services,
    volumeSet: choice.volumeSet === undefined ? relaunch.volumeSet : choice.volumeSet,
    share: choice.share === undefined ? relaunch.share : choice.share,
    pins,
  };
  if (pins.includes('--prod') && next.share) return { blocked: `${title(project)} ran with --prod, which takes no --share` };
  return {
    up: true,
    again: next,
    confirm: `The last start of ${title(project)} failed. Stop what still runs and start it again?`,
    steps: relaunchSteps(project, next, env),
  };
}

export function planDown(project: Project, services: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): Outcome {
  const refused = blockedByProject(project);
  if (refused) return refused;
  const live = project.services.filter((service) => service.status === 'running' || service.status === 'unknown').map((service) => service.name);
  if (live.length === 0) return { blocked: `${title(project)} is not running` };
  const stopping = services.length > 0 ? services.filter((name) => live.includes(name)) : live;
  if (stopping.length === 0) return { blocked: `${services.join(', ')} ${services.length === 1 ? 'is' : 'are'} not running` };
  const mode = isK8s(project) ? ['k8s'] : [];
  return {
    confirm: `Stop ${services.length > 0 ? stopping.join(', ') + ' in ' + title(project) : title(project)} (${stopping.length} service${stopping.length === 1 ? '' : 's'})?`,
    steps: [step(project.dir, ['down', ...mode, ...(services.length > 0 ? stopping : []), ...fileArgs(project)], env)],
  };
}

export function planRestart(project: Project, services: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): Outcome {
  const refused = blockedByProject(project);
  if (refused) return refused;
  const dead = project.services.some((service) => service.status === 'dead');
  if (runningServices(project).length === 0 && !dead) return { blocked: `${title(project)} is not running; u starts it` };
  if (isK8s(project)) return { blocked: `${title(project)} runs in Kubernetes; use portler down k8s and portler up k8s -d` };
  const proxyOnly = onlyProxy(project, services);
  if (proxyOnly) return proxyOnly;
  const fresh = stoppedOf(project, services);
  if (fresh.length > 0) return { blocked: `${fresh.join(', ')} ${fresh.length === 1 ? 'is' : 'are'} not running; u starts ${fresh.length === 1 ? 'it' : 'them'}` };
  const prod = prodArgs(project);
  if (!prod) return mixedProd(project);
  return { steps: [step(project.dir, ['restart', ...named(project, services), ...prod, ...fileArgs(project)], env)] };
}

export type GroupAction = 'start' | 'stop' | 'restart';

/**
 * One action on every checkout of a project: the steps each would run on its own, after one question that names
 * them. A checkout whose own action is refused is left out, with the reason.
 */
export function planGroup(
  action: GroupAction,
  group: { name: string; instances: ReadonlyArray<{ name: string; project: Project }> },
  volumes: readonly Volume[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Outcome {
  const steps: Step[] = [];
  const names: string[] = [];
  const skipped: string[] = [];
  for (const { name, project: known } of group.instances) {
    // Beside each other, the checkouts go by their own names in the reasons.
    const project = group.instances.length > 1 ? { ...known, name, checkout: null } : known;
    const outcome =
      action === 'start'
        ? planUp(project, { services: [], volumeSet: undefined, share: undefined }, volumes, env)
        : action === 'stop'
          ? planDown(project, [], env)
          : planRestart(project, [], env);
    if (isBlocked(outcome)) skipped.push(group.instances.length === 1 || outcome.blocked.startsWith(`${name} `) || outcome.blocked.startsWith(`${name}'`) ? outcome.blocked : `${name}: ${outcome.blocked}`);
    else {
      steps.push(...outcome.steps);
      names.push(name);
    }
  }
  if (steps.length === 0) return { blocked: skipped.length === 1 ? skipped[0]! : `nothing to ${action} in ${group.name}: ${skipped.join('; ')}` };
  const verb = { start: 'Start', stop: 'Stop', restart: 'Restart' }[action];
  return { confirm: `${verb} ${names.length} instance${names.length === 1 ? '' : 's'} of ${group.name}: ${names.join(', ')}?`, steps, skipped };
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
export function planRemoveVolume(volume: Volume, home: string, exists: (dir: string) => boolean = existsSync, env: NodeJS.ProcessEnv = process.env): Outcome {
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
      steps: [step(volume.owner, ['volumes', 'remove', volume.fullName], env)],
    };
  }
  if (volume.ownerFolder === 'gone' && volume.source && path.isAbsolute(volume.source)) {
    if (!exists(volume.source)) return { blocked: `${shortPath(volume.source, home)}, the checkout ${name} was copied from, is gone too` };
    return {
      steps: [
        step(volume.source, ['volumes', 'prune'], env),
        step(volume.source, ['volumes', 'prune', '--yes'], env),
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
