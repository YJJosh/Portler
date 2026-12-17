import { didYouMean } from '../util/suggest.ts';

import { normalizePvcSizeKey } from '../config/volumes.ts';
import { parseResourceAmounts, parseRunAsUser, type PodSettings } from '../k8s/security.ts';

export interface ParsedArgs {
  file?: string;
  /** `exec`: the service whose `runtime:` entries the command gets. */
  service?: string;
  /** `compose render` / `k8s render`: render from a Cloudler-style `deploy.json` release manifest. */
  release?: string;
  prod?: boolean;
  /** `k8s render --prod/--release`: target Kubernetes namespace. */
  namespace?: string;
  /** `k8s render --prod/--release`: existing Secret name for secretKeyRef env entries. */
  secret?: string;
  /** `k8s render --prod/--release`: storage sizes for `@name` managed volumes (`<volume>=<size>`). */
  pvcSizes?: Record<string, string>;
  /** `k8s render --prod/--release`: Ingress hostname(s) for `proxy.routes`. */
  ingressHosts?: string[];
  /** `k8s render --prod/--release`: optional Ingress class name. */
  ingressClass?: string;
  /** `k8s render --prod/--release`: optional TLS Secret name for Ingress. */
  tlsSecret?: string;
  /** `k8s render --prod/--release`: a NetworkPolicy per service. */
  networkPolicy?: boolean;
  /** `k8s render --prod/--release`: `--requests`, `--limits`, `--run-as-user`, `--restricted`, `--no-restricted` by service. */
  podSettings?: Record<string, PodSettings>;
  /** `k8s render --prod/--release`: existing imagePullSecret name(s). */
  imagePullSecrets?: string[];
  setup?: boolean;
  detach: boolean;
  /** `env --prod`: print secret-looking values instead of masking them. */
  reveal: boolean;
  /** `start`: how long to wait for the rest of the process group after the shell exits. */
  drainMs?: number;
  follow: boolean;
  /** `logs --tail <n>`: start at the last n lines. */
  tail?: number;
  help: boolean;
  global: boolean;
  ports: boolean;
  force: boolean;
  /** `down k8s --volumes`: also delete PersistentVolumeClaims (destroys data). */
  volumes: boolean;
  /** `ps`, `ports`, `env`, `check`, `update --check` and `volumes list`: one JSON value on stdout, for other tools. */
  json: boolean;
  /** `update --check`: only report whether a newer release exists. `lock --check`: only say whether the lock covers the config. */
  check: boolean;
  /** `lock --upgrade`: resolve every entry again. */
  upgrade: boolean;
  /** `volumes prune --yes`: delete what it lists. */
  yes: boolean;
  /** `ps --all`, `volumes --all`: every project on this machine, not only this one. */
  all: boolean;
  volumeSet?: string;
  /** `up --share <target>`: make the stack reachable from other machines. */
  share?: string;
  /** `--image <service>=<image>`: run that Docker service from this image instead of building it (up/restart). */
  images?: Record<string, string>;
  positionals: string[];
  /** The words after `--`, when there is one; they are in `positionals` too. `run` passes them on as a command. */
  passthrough?: string[];
}

/** A command line Portler cannot run as typed: an unknown command, subcommand or flag, or a flag in the wrong place. Exits 2. */
export class UsageError extends Error {}

const KNOWN_FLAGS = [
  '--prod',
  '--setup',
  '--no-setup',
  '--reveal',
  '--drain-ms',
  '--help',
  '--detach',
  '--global',
  '--ports',
  '--force',
  '--follow',
  '--tail',
  '--volumes',
  '--json',
  '--check',
  '--upgrade',
  '--yes',
  '--all',
  '--volume-set',
  '--file',
  '--release',
  '--image',
  '--share',
  '--namespace',
  '--service',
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
];

const POD_SETTING_FLAGS = ['--requests', '--limits', '--run-as-user', '--restricted', '--no-restricted'] as const;
type PodSettingFlag = (typeof POD_SETTING_FLAGS)[number];

// The longest delay a Node timer accepts.
const MAX_DRAIN_MS = 2_147_483_647;

// `-f` is `--follow` for `logs` (as in `docker logs -f`), `--file` elsewhere.
function shortFMeansFollow(command: string): boolean {
  return command === 'logs';
}

// Split at the first "=": neither a service name nor an image reference contains one.
function addImageOverride(parsed: ParsedArgs, spec: string): void {
  const separator = spec.indexOf('=');
  const service = separator > 0 ? spec.slice(0, separator) : '';
  const image = separator >= 0 ? spec.slice(separator + 1) : '';
  if (!service || !image) throw new Error(`--image expects <service>=<image>, got "${spec}"`);
  if (/\s/.test(image)) throw new Error(`--image ${service}: image reference "${image}" must not contain whitespace`);

  parsed.images ??= Object.create(null) as Record<string, string>;
  if (Object.hasOwn(parsed.images, service)) throw new Error(`--image given twice for service "${service}"`);
  parsed.images[service] = image;
}

function addPvcSize(parsed: ParsedArgs, spec: string): void {
  const separator = spec.indexOf('=');
  const rawVolume = separator > 0 ? spec.slice(0, separator) : '';
  const strippedVolume = rawVolume.startsWith('@') ? rawVolume.slice(1) : rawVolume;
  const size = separator >= 0 ? spec.slice(separator + 1) : '';
  if (!strippedVolume || !size) throw new Error(`--pvc-size expects <volume>=<size>, got "${spec}"`);
  if (/\s/.test(strippedVolume) || /\s/.test(size)) throw new Error(`--pvc-size "${spec}" must not contain whitespace`);
  const volume = normalizePvcSizeKey(strippedVolume);

  parsed.pvcSizes ??= Object.create(null) as Record<string, string>;
  if (Object.hasOwn(parsed.pvcSizes, volume)) throw new Error(`--pvc-size given twice for volume "${volume}"`);
  parsed.pvcSizes[volume] = size;
}

// `--requests <service>=cpu=…,memory=…`, `--limits` the same, `--run-as-user <service>=<uid>`, and
// `--restricted <service>` / `--no-restricted <service>`.
function addPodSetting(parsed: ParsedArgs, flag: PodSettingFlag, spec: string): void {
  const toggle = flag === '--restricted' || flag === '--no-restricted';
  const separator = spec.indexOf('=');
  const service = toggle ? spec : separator > 0 ? spec.slice(0, separator) : '';
  const value = toggle ? '' : separator >= 0 ? spec.slice(separator + 1) : '';
  if (!service || (!toggle && !value) || (toggle && spec.includes('='))) {
    throw new Error(`${flag} expects ${toggle ? '<service>' : flag === '--run-as-user' ? '<service>=<uid>' : '<service>=cpu=<amount>,memory=<amount>'}, got "${spec}"`);
  }
  parsed.podSettings ??= Object.create(null) as Record<string, PodSettings>;
  const settings = (parsed.podSettings[service] ??= {});
  const field = toggle ? 'restricted' : flag === '--run-as-user' ? 'runAsUser' : flag === '--requests' ? 'requests' : 'limits';
  if (settings[field] !== undefined) {
    throw new Error(toggle ? `--restricted or --no-restricted given twice for service "${service}"` : `${flag} given twice for service "${service}"`);
  }
  if (field === 'restricted') settings.restricted = flag === '--restricted';
  else if (field === 'runAsUser') settings.runAsUser = parseRunAsUser(value, `--run-as-user ${service}`);
  else settings[field] = parseResourceAmounts(value, `${flag} ${service}`);
}

/** The pod setting flags that were given, for the checks of which command takes which flag. */
export function podSettingFlags(podSettings: Readonly<Record<string, PodSettings>> | undefined): string[] {
  const all = Object.values(podSettings ?? {});
  return [
    ...(all.some((settings) => settings.requests) ? ['--requests'] : []),
    ...(all.some((settings) => settings.limits) ? ['--limits'] : []),
    ...(all.some((settings) => settings.runAsUser !== undefined) ? ['--run-as-user'] : []),
    ...(all.some((settings) => settings.restricted === true) ? ['--restricted'] : []),
    ...(all.some((settings) => settings.restricted === false) ? ['--no-restricted'] : []),
  ];
}

function addUniqueValue(list: string[] | undefined, value: string, flag: string): string[] {
  const next = list ?? [];
  if (next.includes(value)) throw new Error(`${flag} given twice for "${value}"`);
  next.push(value);
  return next;
}

// `--namespace --prod` would otherwise take `--prod` as the name; `--namespace=-x` still can.
function flagValue(args: string[], index: number): string | undefined {
  const value = args[index + 1];
  return value !== undefined && value.startsWith('-') && value !== '-' ? undefined : value;
}

/** `args` is the argv after the command. */
export function parseArgs(args: string[], command = ''): ParsedArgs {
  const positionals: string[] = [];
  const parsed: ParsedArgs = {
    detach: false,
    reveal: false,
    follow: false,
    help: false,
    global: false,
    ports: false,
    force: false,
    volumes: false,
    json: false,
    check: false,
    upgrade: false,
    yes: false,
    all: false,
    positionals,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;

    if (arg === '--') {
      parsed.passthrough = args.slice(index + 1);
      positionals.push(...parsed.passthrough);
      break;
    }

    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
      continue;
    }

    if (arg === '-d' || arg === '--detach') {
      parsed.detach = true;
      continue;
    }

    if (arg === '--prod') {
      parsed.prod = true;
      continue;
    }

    if (arg === '--network-policy') {
      parsed.networkPolicy = true;
      continue;
    }

    if (arg === '--setup' || arg === '--no-setup') {
      const setup = arg === '--setup';
      if (parsed.setup !== undefined && parsed.setup !== setup) throw new Error('--setup and --no-setup cannot be combined');
      parsed.setup = setup;
      continue;
    }

    if (arg === '--global') {
      parsed.global = true;
      continue;
    }

    if (arg === '--reveal') {
      parsed.reveal = true;
      continue;
    }

    if (arg === '--drain-ms' || arg.startsWith('--drain-ms=')) {
      const value = arg === '--drain-ms' ? flagValue(args, index) : arg.slice('--drain-ms='.length);
      if (value === undefined || !/^\d+$/.test(value)) throw new Error('--drain-ms requires a number of milliseconds');
      // Enough digits make Number() Infinity, a deadline never reached, so start
      // would never kill what the shell leaves behind.
      const drainMs = Number(value);
      if (drainMs > MAX_DRAIN_MS) throw new Error(`--drain-ms must be at most ${MAX_DRAIN_MS} (about 24.8 days)`);
      parsed.drainMs = drainMs;
      if (arg === '--drain-ms') index += 1;
      continue;
    }

    if (arg === '--tail' || arg.startsWith('--tail=')) {
      const value = arg === '--tail' ? flagValue(args, index) : arg.slice('--tail='.length);
      if (value === undefined || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('--tail requires a number of lines');
      parsed.tail = Number(value);
      if (arg === '--tail') index += 1;
      continue;
    }

    if (arg === '--ports') {
      parsed.ports = true;
      continue;
    }

    if (arg === '--force') {
      parsed.force = true;
      continue;
    }

    if (arg === '--volumes') {
      parsed.volumes = true;
      continue;
    }

    if (arg === '--json') {
      parsed.json = true;
      continue;
    }

    if (arg === '--yes') {
      parsed.yes = true;
      continue;
    }

    if (arg === '-a' || arg === '--all') {
      parsed.all = true;
      continue;
    }

    if (arg === '--check') {
      parsed.check = true;
      continue;
    }

    if (arg === '--upgrade') {
      parsed.upgrade = true;
      continue;
    }

    if (arg === '--follow' || (arg === '-f' && shortFMeansFollow(command))) {
      parsed.follow = true;
      continue;
    }

    if (arg === '--volume-set') {
      const value = flagValue(args, index);
      if (!value) throw new Error(`${arg} requires a name`);
      parsed.volumeSet = value;
      index += 1;
      continue;
    }

    if (arg.startsWith('--volume-set=')) {
      const value = arg.slice('--volume-set='.length);
      if (!value) throw new Error('--volume-set requires a name');
      parsed.volumeSet = value;
      continue;
    }

    if (arg === '--share' || arg.startsWith('--share=')) {
      const value = arg === '--share' ? flagValue(args, index) : arg.slice('--share='.length);
      if (!value || value.startsWith('-')) throw new Error('--share requires a target: tailscale, tailscale-dns, an IP address or none');
      if (parsed.share !== undefined) throw new Error('--share given twice');
      parsed.share = value;
      if (arg === '--share') index += 1;
      continue;
    }

    if (arg === '-f' || arg === '--file') {
      const value = flagValue(args, index);
      if (!value) throw new Error(`${arg} requires a path`);
      parsed.file = value;
      index += 1;
      continue;
    }

    if (arg.startsWith('--file=')) {
      const value = arg.slice('--file='.length);
      if (!value) throw new Error('--file requires a path');
      parsed.file = value;
      continue;
    }

    if (arg === '--release') {
      const value = flagValue(args, index);
      if (!value) throw new Error('--release requires a path');
      if (parsed.release !== undefined) throw new Error('--release given twice');
      parsed.release = value;
      index += 1;
      continue;
    }

    if (arg.startsWith('--release=')) {
      const value = arg.slice('--release='.length);
      if (!value) throw new Error('--release requires a path');
      if (parsed.release !== undefined) throw new Error('--release given twice');
      parsed.release = value;
      continue;
    }

    const podFlag = POD_SETTING_FLAGS.find((flag) => arg === flag || arg.startsWith(`${flag}=`));
    if (podFlag) {
      const value = arg === podFlag ? flagValue(args, index) : arg.slice(podFlag.length + 1);
      if (!value) throw new Error(`${podFlag} requires a value`);
      addPodSetting(parsed, podFlag, value);
      if (arg === podFlag) index += 1;
      continue;
    }

    if (arg === '--image') {
      const value = flagValue(args, index);
      if (!value) throw new Error('--image requires <service>=<image>');
      addImageOverride(parsed, value);
      index += 1;
      continue;
    }

    if (arg.startsWith('--image=')) {
      const value = arg.slice('--image='.length);
      if (!value) throw new Error('--image requires <service>=<image>');
      addImageOverride(parsed, value);
      continue;
    }

    if (arg === '--service' || arg.startsWith('--service=')) {
      const value = arg === '--service' ? flagValue(args, index) : arg.slice('--service='.length);
      if (!value) throw new Error('--service requires a service name');
      if (parsed.service !== undefined) throw new Error('--service given twice');
      parsed.service = value;
      if (arg === '--service') index += 1;
      continue;
    }

    if (arg === '--namespace' || arg.startsWith('--namespace=')) {
      const value = arg === '--namespace' ? flagValue(args, index) : arg.slice('--namespace='.length);
      if (!value) throw new Error('--namespace requires a name');
      if (parsed.namespace !== undefined) throw new Error('--namespace given twice');
      parsed.namespace = value;
      if (arg === '--namespace') index += 1;
      continue;
    }

    if (arg === '--secret' || arg.startsWith('--secret=')) {
      const value = arg === '--secret' ? flagValue(args, index) : arg.slice('--secret='.length);
      if (!value) throw new Error('--secret requires a name');
      if (parsed.secret !== undefined) throw new Error('--secret given twice');
      parsed.secret = value;
      if (arg === '--secret') index += 1;
      continue;
    }

    if (arg === '--pvc-size' || arg.startsWith('--pvc-size=')) {
      const value = arg === '--pvc-size' ? flagValue(args, index) : arg.slice('--pvc-size='.length);
      if (!value) throw new Error('--pvc-size requires <volume>=<size>');
      addPvcSize(parsed, value);
      if (arg === '--pvc-size') index += 1;
      continue;
    }

    if (arg === '--ingress-host' || arg.startsWith('--ingress-host=')) {
      const value = arg === '--ingress-host' ? flagValue(args, index) : arg.slice('--ingress-host='.length);
      if (!value) throw new Error('--ingress-host requires a hostname');
      parsed.ingressHosts = addUniqueValue(parsed.ingressHosts, value, '--ingress-host');
      if (arg === '--ingress-host') index += 1;
      continue;
    }

    if (arg === '--ingress-class' || arg.startsWith('--ingress-class=')) {
      const value = arg === '--ingress-class' ? flagValue(args, index) : arg.slice('--ingress-class='.length);
      if (!value) throw new Error('--ingress-class requires a class name');
      if (parsed.ingressClass !== undefined) throw new Error('--ingress-class given twice');
      parsed.ingressClass = value;
      if (arg === '--ingress-class') index += 1;
      continue;
    }

    if (arg === '--tls-secret' || arg.startsWith('--tls-secret=')) {
      const value = arg === '--tls-secret' ? flagValue(args, index) : arg.slice('--tls-secret='.length);
      if (!value) throw new Error('--tls-secret requires a Secret name');
      if (parsed.tlsSecret !== undefined) throw new Error('--tls-secret given twice');
      parsed.tlsSecret = value;
      if (arg === '--tls-secret') index += 1;
      continue;
    }

    if (arg === '--image-pull-secret' || arg.startsWith('--image-pull-secret=')) {
      const value = arg === '--image-pull-secret' ? flagValue(args, index) : arg.slice('--image-pull-secret='.length);
      if (!value) throw new Error('--image-pull-secret requires a Secret name');
      parsed.imagePullSecrets = addUniqueValue(parsed.imagePullSecrets, value, '--image-pull-secret');
      if (arg === '--image-pull-secret') index += 1;
      continue;
    }

    // A typo or another tool's flag would otherwise read as a service name.
    if (arg.startsWith('-') && arg !== '-') {
      if (command === 'exec' && positionals.length > 0 && !args.includes('--')) {
        const quote = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`);
        const flags = [...(parsed.service === undefined ? [] : ['--service', parsed.service]), ...(parsed.file === undefined ? [] : ['--file', parsed.file])];
        throw new Error(`exec takes its command after "--": portler exec ${[...flags, '--', ...positionals, ...args.slice(index)].map(quote).join(' ')}`);
      }
      const name = arg.split('=')[0]!;
      // `portler --help` lists the commands, not their flags.
      const help = /^[a-z]/.test(command) && command !== 'help' && command !== 'version' ? `portler ${command} --help` : 'portler --help';
      throw new Error(`unknown flag "${name}"${didYouMean(name, KNOWN_FLAGS)}. Run "${help}" to see the available flags.`);
    }

    positionals.push(arg);
  }

  return parsed;
}
