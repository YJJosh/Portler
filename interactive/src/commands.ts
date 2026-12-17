// The `portler` commands each action runs. Every action is a normal command line an agent could type; the app adds
// nothing to it (never --force), and only decides which command fits and whether to ask first.
import { currentSettings, runningServices, shortPath, type Project, type Volume } from './data.ts';

/** One `portler` command line, run in `cwd`. */
export interface Step {
  cwd: string;
  args: string[];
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
  /** `null` for not shared, undefined to keep what runs. */
  share: string | null | undefined;
}

const SET_NAME = /^[a-z0-9_.-]+$/;

/** The rules of `volumes fork` and `--volume-set` for a set name; undefined when the name is fine. */
export function setNameProblem(name: string): string | undefined {
  if (!name) return 'type a name';
  if (name.length > 40) return 'at most 40 characters';
  if (!SET_NAME.test(name)) return 'only a-z, 0-9, _ . and -';
  if (name.includes('--')) return 'no "--" in a set name';
  return undefined;
}

/** A share target the app accepts as typed: Portler checks the IP itself. */
export function shareTargetProblem(target: string): string | undefined {
  if (!target) return 'type an IP address of this machine';
  if (/\s/.test(target) || target.startsWith('-')) return 'one IP address, like 192.168.1.20';
  return undefined;
}

function blockedByFolder(project: Project): Blocked | undefined {
  if (project.folder === 'gone') return { blocked: `${project.name}'s folder is gone; "portler clean --global" stops what it left running` };
  if (project.folder === 'unknown') return { blocked: `${project.name}'s folder cannot be checked` };
  return undefined;
}

function upArgs(services: readonly string[], choice: UpChoice): string[] {
  return [
    'up',
    '-d',
    ...services,
    ...(choice.volumeSet ? ['--volume-set', choice.volumeSet] : []),
    ...(choice.share ? ['--share', choice.share] : []),
  ];
}

/**
 * `up -d` for a stopped project. With services running, `up` refuses them, so: nothing new to start says so;
 * stopped services with unchanged settings start with `restart <service>`, which keeps the stack's flags; a new volume
 * set or share needs `down` first, which the person confirms.
 */
export function planUp(project: Project, choice: UpChoice, volumes: readonly Volume[] = []): Outcome {
  const folder = blockedByFolder(project);
  if (folder) return folder;
  const cwd = project.dir;
  const running = runningServices(project).map((service) => service.name);
  const wanted = choice.services.length > 0 ? choice.services : project.services.map((service) => service.name);
  if (running.length === 0) return { steps: [{ cwd, args: upArgs(choice.services, choice) }] };

  const now = currentSettings(project, volumes);
  const setChanged = choice.volumeSet !== undefined && now.volumeSet !== undefined && choice.volumeSet !== now.volumeSet;
  const shareChanged = choice.share !== undefined && (choice.share ?? null) !== (now.share ?? null);
  if (setChanged || shareChanged) {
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
      steps: [
        { cwd, args: ['down'] },
        { cwd, args: upArgs(again.services, again) },
      ],
    };
  }
  const toStart = wanted.filter((name) => !running.includes(name));
  if (toStart.length === 0) return { blocked: `${wanted.length === 1 ? wanted[0] + ' runs' : 'they run'} already; r restarts` };
  return { steps: [{ cwd, args: ['restart', ...toStart] }] };
}

export function planDown(project: Project, services: readonly string[] = []): Outcome {
  const folder = blockedByFolder(project);
  if (folder) return folder;
  const running = runningServices(project).map((service) => service.name);
  if (running.length === 0) return { blocked: `${project.name} is not running` };
  const stopping = services.length > 0 ? services.filter((name) => running.includes(name)) : running;
  if (stopping.length === 0) return { blocked: `${services.join(', ')} ${services.length === 1 ? 'is' : 'are'} not running` };
  return {
    confirm: `Stop ${services.length > 0 ? stopping.join(', ') + ' in ' + project.name : project.name} (${stopping.length} service${stopping.length === 1 ? '' : 's'})?`,
    steps: [{ cwd: project.dir, args: ['down', ...(services.length > 0 ? stopping : [])] }],
  };
}

export function planRestart(project: Project, services: readonly string[] = []): Outcome {
  const folder = blockedByFolder(project);
  if (folder) return folder;
  if (runningServices(project).length === 0) return { blocked: `${project.name} is not running; u starts it` };
  return { steps: [{ cwd: project.dir, args: ['restart', ...services] }] };
}

export function planLogs(project: Project, service?: string): Outcome {
  const folder = blockedByFolder(project);
  if (folder) return folder;
  return { steps: [{ cwd: project.dir, args: ['logs', ...(service ? [service] : []), '--follow', '--tail', '100'] }] };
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
  if (volume.ownerKind === 'name') {
    return { blocked: `${name} is a production volume; remove it in the project's folder with "portler volumes remove ${name} --prod"` };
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
  return `cd ${dir} && portler ${step.args.map(shellQuote).join(' ')}`;
}
