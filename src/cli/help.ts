import { PACKAGE_NAME, VERSION } from '../constants.ts';

interface CommandHelp {
  group: 'Run' | 'Inspect' | 'Data' | 'Deploy' | 'Portler';
  /** The line in the main help: at most 62 characters, so it fits 80 columns. */
  summary: string;
  /** Without `portler`. A long line wraps between its `[...]` parts. */
  usage: string[];
  /** What the command does. Paragraphs wrap; one whose lines start with a space prints as written. */
  about: string;
  /** [flag, description]. A flag of '' makes the description a heading inside the list. */
  flags: Array<[string, string]>;
  /** A command, or [command, what it does]. */
  examples: Array<string | [string, string]>;
  /** What surprises, one paragraph each. The rest is on the command's page in the docs. */
  notes?: string[];
}

// One entry per command, in the order of the main help. The name is what follows `portler`.
const COMMANDS: Record<string, CommandHelp> = {
  up: {
    group: 'Run',
    summary: 'Start services (-d: background; docker or k8s: in that mode)',
    usage: ['up [docker|k8s] [service...] [options]', 'up -i'],
    about: `Gives each service a free port, runs the setup steps and starts the services you name and what they depend on. Without names it starts all of them.

  up          Each service on this machine, or in Docker when it has Docker
              config (image:, build:, volumes:)
  up docker   Every service in a container
  up k8s      Every service in the cluster of the current kubectl context`,
    flags: [
      ['-d, --detach', 'Start in the background. "portler down" stops the services'],
      ['-i, --interactive', 'Pick services, volume set and share in the terminal app, then start. Takes no other arguments and needs a terminal ("portler help interactive")'],
      ['--share <target>', 'Also listen on another network, so other machines can open the URLs. <target>: tailscale, tailscale-dns, an IP address of this machine, or none. Stays on for "restart" and a later "up", until "down". Not with --prod. Env: PORTLER_SHARE'],
      ['--image <service>=<image>', 'Run that Docker service from this image instead of building it (repeatable)'],
      ['', 'Not for "up k8s":'],
      ['--volume-set <name>', 'Use the <volume>--<name> variant of each managed "@" volume. Env: PORTLER_VOLUME_SET'],
      ['--prod', 'Use the "prod:" overrides'],
      ['--setup', 'Run the setup steps again, also those that already ran. An if_missing step still skips while its path exists'],
      ['--no-setup', 'Run no setup step on this machine. Steps built into an image from "runtime:" still run'],
    ],
    examples: [
      ['portler up', 'in the foreground; Ctrl-C stops it'],
      ['portler up -d', 'in the background'],
      ['portler up -d web', 'web and what it depends on'],
      ['portler up docker -d', 'every service in a container'],
      ['portler up -d --volume-set migration', 'on another copy of the data'],
      ['portler up -d --share tailscale', 'reachable from your tailnet'],
    ],
    notes: [
      'Portler does not start a service on this machine or in Docker again after a crash or a reboot, also not with --prod. Use Docker Compose ("portler compose render --prod"), systemd or Cloudler for that.',
      '"up" refuses when a service it would start still runs. Use "portler restart" for that.',
      'Ctrl-C while "up" still starts things, also with -d (not "up k8s -d"), stops what this run started and frees its ports. What ran before stays.',
      'A git worktree or Workler clone gets its own copy of the "@" volumes on its first "up".',
      '"up" never starts another project ("projects:"). When a service reads the address of one that does not run, "up" stops and prints the command to start it.',
    ],
  },
  down: {
    group: 'Run',
    summary: 'Stop services and free their ports (-a: in every project)',
    usage: ['down [docker|k8s] [service...] [--volumes] [--force]', 'down --all [--yes]'],
    about: 'Stops the services Portler started for this project, all of them or the ones you name, and frees their ports. It never deletes named volumes.',
    flags: [
      ['-a, --all', 'From any folder: list what runs in every project on this machine. Stops nothing without --yes'],
      ['--yes', 'With --all: stop what it lists'],
      ['--volumes', 'With "down k8s": also delete the stored data. Without service names it deletes the whole namespace, with names their PersistentVolumeClaims'],
      ['--force', 'Dangerous, a last resort: also signal process groups that Portler cannot prove are its own. Never one that provably belongs to someone else'],
    ],
    examples: [
      'portler down',
      ['portler down web', 'only web; what depends on it keeps running'],
      'portler down k8s',
      ['portler down --all', 'list what runs on this machine'],
      ['portler down --all --yes', 'and stop it'],
    ],
    notes: [
      '"down" signals a process only when its recorded start still matches, so it never kills another program that got the same pid.',
      '"down --all" never uses --force and deletes nothing from a cluster. With --yes it exits 1 when something it listed still runs.',
      'While another "up", "down" or "restart" runs in the project, "down" waits for it, up to 120 s.',
    ],
  },
  restart: {
    group: 'Run',
    summary: 'Restart services the way they were started',
    usage: ['restart [docker] [service...] [options]'],
    about: 'Stops the services you name and starts them again in the background. Without names it restarts every service in portler.yml, and starts those that did not run. Services keep what they were started with (the mode, --prod, --no-setup, --image, --volume-set, --share), unless you give new flags. They keep their ports where that is possible, and the restart says when one moved.',
    flags: [
      ['--prod', 'Use the "prod:" overrides'],
      ['--setup', 'Run the setup steps again, also those that already ran'],
      ['--no-setup', 'Run no setup step on this machine'],
      ['--image <service>=<image>', 'Run that Docker service from this image (repeatable)'],
      ['--volume-set <name>', 'Use the <volume>--<name> variant of each managed "@" volume'],
    ],
    examples: ['portler restart', 'portler restart web', 'portler restart --volume-set baseline'],
    notes: [
      'Setup steps and image builds run before anything stops. When one fails, the services keep running.',
      'A step that cannot run next to the running service (a busy binary, a migration the old code cannot handle) needs "portler down", then "portler up -d".',
    ],
  },
  start: {
    group: 'Run',
    summary: 'Run one service in the foreground, for a container or PaaS',
    usage: ['start [service] [--prod] [--drain-ms <ms>]'],
    about: "Runs one service's command in the foreground, on the port the environment gives it ($PORT), as a container entrypoint or a PaaS start command does. It writes nothing to .portler/ and does not start the command again when it ends: the platform or systemd does.",
    flags: [
      ['--prod', 'Use the "prod:" overrides'],
      ['--drain-ms <ms>', 'After the command exits, wait up to <ms> for the rest of its process group (default 10000)'],
    ],
    examples: ['portler start web --prod'],
    notes: ['"start" generates no "generate" values and reads no other project ("projects:"). The deployment must supply those keys.'],
  },
  setup: {
    group: 'Run',
    summary: 'Run setup steps without starting anything',
    usage: ['setup [docker] [service...] [--prod] [--volume-set <name>]'],
    about: 'Runs the setup steps (installs, builds, code generation) of the project and of the services you name again, with the services they depend on. Without names: of every service. In a portler.yml without services, only the top-level setup runs.',
    flags: [
      ['--prod', 'Use the "prod:" overrides'],
      ['--volume-set <name>', 'Use the <volume>--<name> variant of each managed "@" volume'],
    ],
    examples: ['portler setup', 'portler setup docker api'],
    notes: ['A value read from another project ("projects:") that does not run is left out, with a warning. With "required: true" on the key, "setup" stops.'],
  },
  run: {
    group: 'Run',
    summary: "Run a task, or a command with a service's env",
    usage: ['run [docker|k8s] [task|service] [--prod] [-- <command>...]'],
    about: `Runs a "tasks:" entry, or any command with a service's env, on this machine. Addresses are as seen from here: \${db.address} is localhost:<port>. Exits with the command's status. Without a name it lists the tasks.`,
    flags: [['--prod', 'Use the "prod:" overrides']],
    examples: [
      ['portler run', 'list the tasks'],
      'portler run migrate',
      'portler run api -- npm test',
      "portler run api -- sh -c 'echo $DATABASE_URL'",
    ],
    notes: [
      'Portler\'s own options go before "--".',
      '"run <service>" uses the mode, --prod and --image the service was last started with.',
      'A typed docker or k8s is refused when "up" could not start the service, or one it depends on, in that mode. A task without a service is not checked.',
      'A value read from another project ("projects:") that does not run is left out, with a warning.',
      'Use "portler exec" for a command that only needs the "runtime:" tools.',
    ],
  },
  exec: {
    group: 'Run',
    summary: 'Run a command with the "runtime:" tools on PATH (short: x)',
    usage: ['exec [--service <name>] -- <command>...', 'x [--service <name>] -- <command>...'],
    about: 'Runs any command on this machine, in the current folder, with the "runtime:" tools first on PATH. It sets no env, takes no ports and writes no state. It finds portler.yml in the current folder or above it, up to the git checkout root. Exits with the command\'s status.',
    flags: [['--service <name>', "Also use that service's runtime: entries, not only the top-level ones"]],
    examples: ['portler x -- node -v', 'portler x -- npm test', 'portler x --service worker -- go build', 'portler x -- bash'],
    notes: [
      'A missing version is downloaded first. With a portler.lock, exactly the locked version runs. Portler never falls back to the tools of your shell.',
      'Use "portler run" for a command that needs a service\'s env (DATABASE_URL).',
    ],
  },
  ps: {
    group: 'Inspect',
    summary: 'What runs in this project (-a: every project on this machine)',
    usage: ['ps [service...] [--json]', 'ps --all [--json]'],
    about: 'Lists the services Portler started for this project: mode, pid, status, port, URL and container.',
    flags: [
      ['-a, --all', 'From any folder: every project on this machine that Portler knows, running ones first. Changes nothing'],
      ['--json', 'Print one JSON value instead of the table'],
    ],
    examples: ['portler ps', 'portler ps web --json', 'portler ps -a'],
    notes: [
      `Status:
  starting            It runs, but "up" or "restart" still waits for it
  running (group)     Its main process exited, others of its group still run
  dead (stale)        It exited
  stopped by restart  A restart stopped it and did not start it again
  unknown             Its container or cluster could not be asked`,
      '"ps" exits 3 when the cluster "up k8s" deployed to cannot be asked.',
    ],
  },
  logs: {
    group: 'Inspect',
    summary: 'Show service output',
    usage: ['logs [service...] [-f|--follow] [--tail <n>]'],
    about: 'Prints what the services wrote: from .portler/logs/ for services started with -d, from their containers, or from their pods.',
    flags: [
      ['-f, --follow', 'Keep printing new output, also after a service restarts (not for "up k8s" pods). Here -f is --follow, not --file'],
      ['--tail <n>', 'Start at the last <n> lines of each service'],
    ],
    examples: ['portler logs web', 'portler logs -f --tail 100'],
    notes: ['"logs" exits 3 when the cluster "up k8s" deployed to cannot be asked.'],
  },
  ports: {
    group: 'Inspect',
    summary: "This project's assigned ports, also while nothing runs",
    usage: ['ports [--json]'],
    about: 'Prints the port and URL each service of this project has, whether it runs or not. A new project has none until the first "up" or "env". "ps" shows what runs.',
    flags: [['--json', 'Print one JSON value instead of the table']],
    examples: ['portler ports', "portler ports --json | jq -r '.services[] | select(.name==\"api\") | .url'"],
  },
  env: {
    group: 'Inspect',
    summary: 'The env a service gets',
    usage: ['env [docker|k8s] [service] [--prod] [--reveal] [--json]'],
    about: "Prints the environment Portler gives a service. Without a service, it prints the project's PORTLER_* variables and the top-level env. It assigns ports when the project has none yet.",
    flags: [
      ['--prod', 'Show the production view'],
      ['--reveal', 'Print the values that are masked as ***: secrets, and what reads one'],
      ['--json', 'Print one JSON value instead of text'],
    ],
    examples: ['portler env api', 'portler env api --reveal', 'portler env docker api --json'],
    notes: [
      '"env <service>" uses the mode, --prod and --image the service was last started with, and the ports of running services.',
      'A value read from another project ("projects:") that does not run is left out, with a warning.',
    ],
  },
  check: {
    group: 'Inspect',
    summary: 'Vulnerabilities and end-of-life dates of "runtime:" tools',
    usage: ['check [--json]'],
    about: 'Looks up the "runtime:" entries on OSV.dev and endoflife.date, and reports known vulnerabilities and "end_of_life" dates.',
    flags: [['--json', 'Print one JSON value instead of text']],
    examples: ['portler check', 'portler check --json'],
    notes: ['Exits 1 when it finds something, and 3 when it found nothing but could not look everything up.'],
  },
  volumes: {
    group: 'Data',
    summary: 'List, copy and remove "@" volumes (-a: every project\'s)',
    usage: [
      'volumes [list] [--json] [--prod] [--volume-set <name>]',
      'volumes [list] --all [--json]',
      'volumes fork <volume> <new-set> [--force] [--prod] [--volume-set <name>]',
      'volumes fork-set <new-set> [--prod] [--volume-set <from>]',
      'volumes remove <volume> [--force] [--prod] [--volume-set <name>]',
      'volumes remove-set <set> [--yes] [--prod]',
      'volumes prune [--yes]',
    ],
    about: `Works on the Docker volumes Portler manages for "@name" volumes.

  list (ls)     Show them with their set, size, users and checkout
  fork          Copy one volume into a new volume set
  fork-set      Copy every volume of the active set into a new set, all or none
  remove (rm)   Delete one volume this project owns
  remove-set    Delete a whole set, never the base set
  prune         List the volumes of removed checkouts`,
    flags: [
      ['-a, --all', 'With "list", from any folder: every Portler volume on this machine, with its project, folder and size, and whether a container uses it. Changes nothing'],
      ['--json', 'With "list": print one JSON value instead of the table'],
      ['--volume-set <name>', 'The active volume set. A short <volume> name then means its variant, and "fork-set" copies that set'],
      ['--prod', 'Work on the production volumes of a project that sets "name:"'],
      ['--yes', 'With "prune" and "remove-set": delete what it lists. Without it, "prune" only lists and "remove-set" exits 1'],
      ['--force', 'With "remove": skip Portler\'s check that no running container uses the volume. Docker itself still refuses a volume a container mounts. With "fork": copy a volume a running container uses; the copy may be inconsistent'],
    ],
    examples: [
      'portler volumes',
      ['portler volumes -a', 'on the whole machine'],
      ['portler volumes fork-set migration', 'copy all data into a new set'],
      ['portler up -d --volume-set migration', 'and run on it'],
      ['portler volumes remove-set migration --yes', 'throw it away'],
      'portler volumes fork postgres-data experiment',
      'portler volumes remove postgres-data--experiment',
    ],
    notes: [
      '"remove" and "remove-set" only delete volumes this project owns, also with --force. "prune --yes" deletes the unused volumes of checkouts of this project that are gone.',
      '"fork-set" refuses while a running container uses a volume of the set, and "remove-set" while any container does. Run "portler down" first.',
      '"volumes --all" exits 3 when Docker does not answer.',
    ],
  },
  clean: {
    group: 'Data',
    summary: "Reset this project's state (--global: after deleted projects)",
    usage: ['clean [--ports] [--global] [--force]'],
    about: "Removes this project's .portler/ folder and frees its ports. It refuses while services run.",
    flags: [
      ['--ports', "Only free this project's ports"],
      ['--force', 'Stop running services first. Also for a .portler/ folder that is corrupt'],
      ['--global', 'For the whole machine: stop the services of projects whose folder is gone, and remove stale entries from the port registry. With --force, also reset a registry that cannot be read'],
    ],
    examples: ['portler clean', 'portler clean --ports', 'portler clean --global'],
  },
  'compose render': {
    group: 'Deploy',
    summary: 'Write a Docker Compose file',
    usage: ['compose render [service...] [options]'],
    about: 'Prints a Docker Compose file for the project on stdout. With --prod or --release, Docker starts a crashed container again and limits its log.',
    flags: [
      ['--prod', 'Use the "prod:" overrides'],
      ['--release <path>', 'Render from a deploy.json release manifest: checks the sha256 of the portler.yml in it and pins its image digests'],
      ['--image <service>=<image>', 'Render that Docker service from this image (repeatable)'],
      ['--volume-set <name>', 'Use the <volume>--<name> variant of each managed "@" volume'],
    ],
    examples: ['portler compose render --prod > compose.yml'],
  },
  'k8s render': {
    group: 'Deploy',
    summary: 'Write Kubernetes manifests',
    usage: ['k8s render [service...] [options]'],
    about: 'Prints Kubernetes manifests for the project on stdout. Without --prod or --release they are the manifests "up k8s" applies: it then assigns ports and also writes the manifests to .portler/k8s/.',
    flags: [
      ['--prod', 'Use the "prod:" overrides'],
      ['--release <path>', 'Render from a deploy.json release manifest: checks the sha256 of the portler.yml in it and pins its image digests'],
      ['', 'Only with --prod or --release:'],
      ['--image <service>=<image>', 'Render that Docker service from this image (repeatable)'],
      ['--volume-set <name>', 'Use the <volume>--<name> variant of each managed "@" volume'],
      ['--namespace <name>', 'Set metadata.namespace on every manifest. Without it, kubectl or kustomize chooses'],
      ['--secret <name>', 'The existing Secret that secret env values come from. Required when a service has secrets'],
      ['--pvc-size <vol>=<size>', 'Storage size of an "@" volume, such as website=1Gi (repeatable)'],
      ['--ingress-host <fqdn>', 'Write an Ingress for proxy.routes on this hostname (repeatable)'],
      ['--ingress-class <class>', 'The Ingress class (with --ingress-host)'],
      ['--tls-secret <name>', 'The TLS Secret of the Ingress (with --ingress-host)'],
      ['--image-pull-secret <name>', 'An imagePullSecret (repeatable)'],
      ['--network-policy', 'Write a NetworkPolicy per service'],
      ['--requests <service>=cpu=<n>,memory=<n>', "The container's resource requests, such as web=cpu=250m,memory=256Mi"],
      ['--limits <service>=cpu=<n>,memory=<n>', "The container's resource limits"],
      ['--run-as-user <service>=<uid>', "The pod's user, group and fsGroup"],
      ['--restricted <service>', 'Turn the Pod Security "restricted" settings on. They are on by default for an image built from "runtime:"'],
      ['--no-restricted <service>', 'Turn them off'],
    ],
    examples: [
      ['portler k8s render', 'secrets print as ***; real files: .portler/k8s/'],
      'portler k8s render --prod --namespace shop --secret shop-env > k8s.yml',
    ],
  },
  lock: {
    group: 'Deploy',
    summary: 'Pin "runtime:" downloads in portler.lock',
    usage: ['lock [--upgrade | --check]'],
    about: 'Writes portler.lock: the exact version of each "runtime:" entry and, for every machine type, the URL and checksum of its download. With that file, every command installs exactly that and refuses anything else. Only "lock" writes it. Commit it.',
    flags: [
      ['--upgrade', 'Resolve every entry again, not only new ones'],
      ['--check', 'Write nothing. Exit 1 unless the lock covers portler.yml and has a download of each entry for this machine'],
    ],
    examples: ['portler lock', ['portler lock --check', 'in CI: fail when the lock is out of date']],
    notes: [
      'mise: and swift entries are locked to their version only.',
      'Behind a company proxy or mirror: the settings are in ~/.portler/config.yml, not in portler.yml. See https://yjjosh.github.io/Portler/guide/mirrors',
    ],
  },
  init: {
    group: 'Portler',
    summary: 'Write a portler.yml for this project',
    usage: ['init'],
    about: 'Writes a portler.yml for the JavaScript apps it finds here (Next.js, Nuxt, Vite, Astro, React Router, Create React App, Node.js servers), with PostgreSQL, MySQL or Redis when an app has a client for it. Without one it writes a sample to adapt. Refuses when portler.yml or portler.yaml exists.',
    flags: [],
    examples: ['portler init'],
  },
  update: {
    group: 'Portler',
    summary: 'Update Portler',
    usage: ['update [--check [--json] | --force]'],
    about: "Replaces the standalone binary with the newest release, checked against the release's SHA256SUMS. An installed interactive app is updated with it: both, or on a failure neither. For an npm install, npx or a checkout it prints the command to run.",
    flags: [
      ['--check', 'Only say whether a newer release exists'],
      ['--json', 'With --check: print one JSON value instead of text'],
      ['--force', 'Reinstall when this version is the latest'],
    ],
    examples: ['portler update', 'portler update --check'],
    notes: [
      'Once a day, Portler looks up the newest release in the background and tells you after a command when there is one. Not in CI, as root or when output is not a terminal. PORTLER_NO_UPDATE_CHECK=1 turns it off.',
      'An admin policy can turn off both the lookup and "update" ("portler policy" shows it).',
    ],
  },
  interactive: {
    group: 'Portler',
    summary: 'Show, install or remove the app that "portler -i" opens',
    usage: ['interactive [--json]', 'interactive install', 'interactive remove'],
    about: `"portler -i" opens the interactive app, a terminal app for your projects and volumes. It offers to install the app when it is missing.

  interactive           Say whether the app is installed, and for which version
  interactive install   Download the app of this Portler version (about 0.5 MB),
                        checked against the release's SHA256SUMS, into
                        ~/.portler/interactive/
  interactive remove    Delete it. Portler stays as it is`,
    flags: [['--json', 'Print one JSON value instead of text']],
    examples: ['portler interactive install', 'portler -i'],
    notes: [
      'Only the standalone binary installs the app this way. With an npm install or a checkout, the app is the portler-interactive command on your PATH.',
      '"portler update" updates the app with Portler. An admin policy that turns updates off turns this install off too.',
      'The app is for people at a terminal. Scripts and agents use the normal commands.',
    ],
  },
  policy: {
    group: 'Portler',
    summary: 'Show the admin policy and where each setting comes from',
    usage: ['policy [--json]'],
    about: 'Shows the admin policy file of this machine (/etc/portler/policy.yml, on macOS /Library/Application Support/Portler/policy.yml). It also lists each mirror rule, CA file, proxy and update setting with where it comes from: the policy, the environment or the user config.',
    flags: [['--json', 'Print one JSON value instead of text']],
    examples: ['portler policy', 'portler policy --json'],
    notes: [
      'A policy Portler cannot trust or read (not owned by root, writable by others, a symlink, an unknown key) stops every command except help and version.',
      'A proxy login shows as ***.',
    ],
  },
};

const GROUPS = ['Run', 'Inspect', 'Data', 'Deploy', 'Portler'] as const;

const DOCS = 'https://yjjosh.github.io/Portler';

/** No line of any help is longer, so it reads well in a terminal of 80 columns. */
export const HELP_WIDTH = 80;

function mainHelp(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length)) + 2;
  const groups = GROUPS.map((group) => {
    const lines = Object.entries(COMMANDS)
      .filter(([, help]) => help.group === group)
      .map(([name, help]) => `  ${name.padEnd(width)}${help.summary}`);
    return `${group}\n${lines.join('\n')}`;
  });
  return `${PACKAGE_NAME} ${VERSION}: run a project's services, each on a free port

Usage: ${PACKAGE_NAME} <command> [options]

${groups.join('\n\n')}

Options
  -f, --file <path>  Use another portler.yml (in "logs", -f is --follow)
  -i, --interactive  "portler -i" opens a terminal app for your projects
  -h, --help         Show help
  -v, --version      Print the version

Flags and examples of a command: ${PACKAGE_NAME} help <command>
Documentation: ${DOCS}
`;
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  // A short quoted command such as "portler down" stays on one line.
  for (const word of text.match(/\(?"[^"]{1,28}"\S*|\S+/g) ?? []) {
    if (line !== '' && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === '' ? word : `${line} ${word}`;
    }
  }
  if (line !== '') lines.push(line);
  return lines;
}

/** Paragraphs, each wrapped and indented by `by`. A paragraph with a line that starts with a space is a table: its lines stay. */
function paragraphs(text: string, by = ''): string {
  return text
    .split('\n\n')
    .map((paragraph) => (/^ /m.test(paragraph) ? paragraph.split('\n') : wrap(paragraph, HELP_WIDTH - by.length)).map((line) => `${by}${line}`).join('\n'))
    .join('\n\n');
}

// "[--volume-set <name>]" and "<service>=<image>" stay whole.
function usageLine(line: string): string {
  const words = line.match(/\[[^\]]*\]|\S+/g) ?? [];
  const first = `  ${PACKAGE_NAME}`;
  const lines: string[] = [];
  let current = first;
  for (const word of words) {
    if (current !== first && current.length + 1 + word.length > HELP_WIDTH) {
      lines.push(current);
      current = `      ${word}`;
    } else {
      current = `${current} ${word}`;
    }
  }
  return [...lines, current].join('\n');
}

// Long-only flags line up after a short one's "-d, ".
function flagLabel(flag: string): string {
  return flag.startsWith('--') ? `    ${flag}` : flag;
}

function flagList(flags: CommandHelp['flags']): string {
  const labels = flags.map(([flag]) => flagLabel(flag));
  const width = Math.min(Math.max(0, ...labels.map((label) => label.length)) + 2, 26);
  const pad = ' '.repeat(width);
  return flags
    .map(([flag, text], index) => {
      if (flag === '') return `${index === 0 ? '' : '\n'}  ${text}`;
      const label = labels[index]!;
      const [first = '', ...rest] = wrap(text, HELP_WIDTH - 2 - width);
      const head = label.length + 2 > width ? `  ${label}\n  ${pad}${first}` : `  ${label.padEnd(width)}${first}`;
      return [head, ...rest.map((line) => `  ${pad}${line}`)].join('\n');
    })
    .join('\n');
}

// `--file` closes the first group, before a heading such as "Only with --prod".
function withFileFlag(flags: CommandHelp['flags'], fileFlag: string | undefined): CommandHelp['flags'] {
  if (fileFlag === undefined) return flags;
  const heading = flags.findIndex(([flag]) => flag === '');
  const at = heading === -1 ? flags.length : heading;
  return [...flags.slice(0, at), [fileFlag, 'Use another portler.yml'], ...flags.slice(at)];
}

function exampleList(examples: CommandHelp['examples']): string {
  const commands = examples.map((example) => (typeof example === 'string' ? example : example[0]));
  const explained = examples.filter((example) => typeof example !== 'string');
  const fits = (width: number) => explained.every((example) => 2 + width + 2 + example[1].length <= HELP_WIDTH);
  const all = Math.max(0, ...commands.map((command) => command.length)) + 2;
  const width = fits(all) ? all : Math.max(0, ...explained.map((example) => example[0].length)) + 2;
  return examples.map((example) => (typeof example === 'string' ? `  ${example}` : `  ${example[0].padEnd(width)}# ${example[1]}`)).join('\n');
}

function commandHelp(name: string, help: CommandHelp): string {
  const takesFile = !(name === 'init' || name === 'update' || name === 'policy' || name === 'interactive');
  const sections = [
    `${PACKAGE_NAME} ${name}: ${help.summary}`,
    `Usage:\n${help.usage.map(usageLine).join('\n')}`,
    paragraphs(help.about),
    ...(help.flags.length > 0 || takesFile
      ? [`Options:\n${flagList(withFileFlag(help.flags, takesFile ? (name === 'logs' ? '--file <path>' : '-f, --file <path>') : undefined))}`]
      : []),
    `Examples:\n${exampleList(help.examples)}`,
    ...(help.notes ? [`Notes:\n${help.notes.map((note) => paragraphs(note, '  ')).join('\n\n')}`] : []),
    `More: ${DOCS}/reference/cli/${name.replace(' ', '-')}`,
  ];
  return `${sections.join('\n\n')}\n`;
}

/** The entry for `words` (`["compose", "render"]`, `["up", "k8s"]`), or undefined. `compose` and `k8s` alone mean their render. */
function findCommand(words: readonly string[]): [string, CommandHelp] | undefined {
  const [first, second] = words;
  if (first === undefined) return undefined;
  if (first === 'compose' || first === 'k8s') {
    if (second === undefined || second === 'render') return [`${first} render`, COMMANDS[`${first} render`]!];
    return undefined;
  }
  const name = first === 'x' ? 'exec' : first;
  return Object.hasOwn(COMMANDS, name) ? [name, COMMANDS[name]!] : undefined;
}

/** The help for `words`: one command's (`["up"]`, `["compose", "render"]`), else the main help; `found` false for words that name no command. */
export function helpText(words: readonly string[] = []): { text: string; found: boolean } {
  const found = findCommand(words);
  return found ? { text: commandHelp(found[0], found[1]), found: true } : { text: mainHelp(), found: words.length === 0 };
}

/** The main help, or one command's (`portler help up`, `portler up --help`). False, printing nothing, for words that
 * name no command: the caller reports a usage error. */
export function printHelp(words: readonly string[] = []): boolean {
  const help = helpText(words);
  if (help.found) process.stdout.write(help.text);
  return help.found;
}

/** Every command the help covers, as typed after `portler`. */
export const HELP_COMMANDS: readonly string[] = Object.keys(COMMANDS);
