import { PACKAGE_NAME, VERSION } from '../constants.ts';

interface CommandHelp {
  group: 'Run' | 'Inspect' | 'Data' | 'Deploy' | 'Portler';
  /** The line in the main help. */
  summary: string;
  usage: string[];
  /** What the command does, a few lines. */
  about: string;
  /** [flag, description]; a description may span lines. */
  flags: Array<[string, string]>;
  examples: string[];
  /** Details that do not fit a flag. */
  notes?: string;
}

// One entry per command, in the order of the main help. The name is what follows `portler`.
const COMMANDS: Record<string, CommandHelp> = {
  up: {
    group: 'Run',
    summary: 'Start services (-d in the background; docker or k8s for other modes)',
    usage: [
      'up [service...] [--detach] [--share <target>] [--volume-set <name>] [--prod] [--setup|--no-setup] [--image <service>=<image>]',
      'up docker [service...] [--detach] [--share <target>] [--volume-set <name>] [--prod] [--setup|--no-setup] [--image <service>=<image>]',
      'up k8s [service...] [--detach] [--share <target>] [--image <service>=<image>]',
      'up -i',
    ],
    about: `Assigns free ports, runs setup steps and starts the services (and what they depend on).
"up" runs each service on this machine, or in Docker when it has Docker config; "up docker"
runs everything in containers; "up k8s" deploys to the current kubectl context.`,
    flags: [
      ['-d, --detach', 'Start in the background; "portler down" stops them'],
      ['-i, --interactive', `Pick services, volume set and share in a terminal app, then start: "portler up -i",
with no other arguments (services once the folder has run). Needs a terminal and the app
("portler interactive"); scripts and agents use the flags below`],
      ['--share <target>', `Also listen on another network, with URLs that work from other machines.
<target>: tailscale (Tailscale IP), tailscale-dns (MagicDNS name), an IP address
of this machine, or none (env fallback: PORTLER_SHARE). "restart" and a later
"up" keep it until "down"`],
      ['--volume-set <name>', 'Use the <volume>--<name> variant of managed "@" volumes (env fallback: PORTLER_VOLUME_SET)'],
      ['--prod', 'Use the production overrides (not for "up k8s")'],
      ['--setup', 'Run setup steps again, ignoring their receipts (local/Docker; an if_missing step still skips while its path exists)'],
      ['--no-setup', 'Skip setup on this machine (local/Docker); steps built into an image from "runtime:" stay'],
      ['--image <service>=<image>', 'Run that Docker service from this image instead of building it (repeatable; e.g. the digest reference CI pushed)'],
    ],
    examples: ['portler up -d', 'portler up docker -d web', 'portler up -d --volume-set migration', 'portler up -d --share tailscale'],
    notes: `Ctrl-C, SIGTERM or SIGHUP (a closed terminal) during startup, also with -d (not
"up k8s -d"), cancels setup, image builds and pulls and readiness waits, stops only
this run's services (in k8s mode also deleting the Deployments this run created; ones
that ran before stay until "down k8s") and releases their ports (exit 130/143/129).

"up" refuses services that still run, also surviving process groups whose leader has
exited: their PID entries are kept, and "ps" reports "running (group)" with unverified
ownership. "up k8s" also checks container liveness for overlaps.

With a "proxy:" block in portler.yml, "ps proxy", "logs proxy" and "down proxy" select
just the reverse proxy; a detached proxy writes .portler/logs/proxy.log, which "logs"
shows with the services. "proxy.host" overrides its bind address without exposing
backends. "proxy.trusted_proxies" (default []) trusts only exact edge IPs for validated
forwarding metadata; the edge must sanitize client headers.

Ports use TCP by default; per-service "transport: udp" or "tcp+udp" selects UDP or both.
"up k8s" refuses UDP-only services, since kubectl port-forward carries only TCP;
"tcp+udp" forwards TCP only.

"up k8s" refuses another kubectl context while the project still has Deployments there,
or that cluster cannot be asked.

"runtime:" (node@24, python@3.13, java@21, github:cli/cli@2, mise:jq@1.7, or a list) is
downloaded, checked against its published checksum and put first on PATH for a
service's command, setup steps and tasks. "up docker" and "up k8s" build an image from
it for a service without Docker config; its setup steps then run in that build. How
downloads reach a mirror: "portler help lock".

A git worktree or Workler clone gets its own copy of the "@" volumes of the checkout it
was made from on its first "up" ("worktrees: { volumes: fork | empty | share }"). A worktree
moved without "git worktree repair" is refused until it is repaired.

Before anything starts, "up" refuses an existing "@" volume not labelled as this
project's (portler.project), naming the label and the owner it expects; --volume-set
<name> gives this checkout new, empty data instead. A Docker service counts as started
only once its container runs: one that exits first fails with its exit code and the last
lines of its log. Its healthcheck timeout counts from when the container runs, so an
image pull does not use it up; after 10 s without the container, "up" says it waits.`,
  },
  down: {
    group: 'Run',
    summary: 'Stop services and release their ports (-a: every project on this machine)',
    usage: ['down [docker|k8s] [service...] [--volumes] [--force]', 'down --all [--yes]'],
    about: 'Stops the services Portler started for this project (all of them, or the ones named) and releases their ports.\nNamed volumes are never deleted.',
    flags: [
      ['--volumes', 'For "down k8s": ALSO delete PersistentVolumeClaims. Without it, stored data survives a down/up cycle'],
      ['--force', `DANGEROUS last resort: also signal process groups whose identity cannot be
proven (legacy entries, unreadable tokens), never one that provably belongs to
someone else`],
      ['-a, --all', 'From any folder: list what runs in every project Portler knows; with --yes, stop it'],
      ['--yes', 'With --all: stop what it lists. Without it, nothing is stopped'],
    ],
    examples: ['portler down', 'portler down web', 'portler down k8s', 'portler down --all', 'portler down --all --yes'],
    notes: `"down" only signals a process group whose leader's recorded start token still matches,
so a recycled pid is never killed. Inspect a pid first with
"ps -o pid,ppid,lstart,command -p <pid>".

"down k8s" uses the kubectl context "up k8s" deployed to, even after a context switch; a
full "down k8s" clears it. A recorded launch also requires the original KUBECONFIG; names
can collide across files.

"down --all" stops each project by its own .portler/pids.json, as "down" there would,
never with --force, and never loads its portler.yml. It deletes nothing from a cluster,
and leaves what an earlier run or a deleted folder left (see "ps -a"; "clean --global"
stops the latter). It exits 1 when anything listed was left running or not checked.

While another "up", "down" or "restart" runs in the project, "down" waits for it (up to
120 s) and after 2 s names it; Ctrl-C stops the wait.`,
  },
  restart: {
    group: 'Run',
    summary: 'Restart services the way they were started',
    usage: ['restart [docker] [service...] [--prod] [--setup|--no-setup] [--image <service>=<image>] [--volume-set <name>]'],
    about: 'Stops and starts services in the background, keeping their ports and the flags they were started with\n(mode, --prod, --image, --volume-set, --share) unless given new ones.',
    flags: [
      ['--prod', 'Use the production overrides (refused for a service running in the other mode)'],
      ['--setup', 'Run setup steps again, ignoring their receipts'],
      ['--no-setup', 'Skip setup on this machine'],
      ['--image <service>=<image>', 'Run that Docker service from this image (repeatable)'],
      ['--volume-set <name>', 'Use the <volume>--<name> variant of managed "@" volumes'],
    ],
    examples: ['portler restart', 'portler restart web', 'portler restart --volume-set baseline'],
    notes: `Like "up", it refuses an "@" volume not labelled as this project's before it stops
anything, and a Docker service counts as started only once its container runs.

Setup steps and image builds run before anything is stopped, while the old copies still run:
one that fails stops nothing. A step that cannot run next to the old copy (a busy binary,
a migration the old code cannot handle) needs "down", then "up -d".`,
  },
  start: {
    group: 'Run',
    summary: 'Run one service in the foreground, for a container or PaaS',
    usage: ['start [service] [--prod] [--drain-ms <ms>]'],
    about: `Runs one service's command in the foreground with the port from the environment ($PORT),
as a container entrypoint or a PaaS start command would. Records nothing in .portler/.`,
    flags: [
      ['--prod', 'Use the production overrides'],
      ['--drain-ms <ms>', 'After the shell exits, wait up to <ms> for the rest of its process group before returning (default 10000)'],
    ],
    examples: ['portler start web --prod'],
    notes: `"start" generates no "generate: true" values: the deployment must supply the key, also
when an export reads it.`,
  },
  setup: {
    group: 'Run',
    summary: 'Run setup steps without starting anything',
    usage: ['setup [docker] [service...] [--prod] [--volume-set <name>]'],
    about: `Runs the setup steps (installs, builds, code generation) of the project and the named services again.
In a portler.yml without services, only the top-level setup runs.`,
    flags: [
      ['--prod', 'Use the production overrides'],
      ['--volume-set <name>', 'Use the <volume>--<name> variant of managed "@" volumes'],
    ],
    examples: ['portler setup', 'portler setup docker api'],
  },
  run: {
    group: 'Run',
    summary: "Run a task, or a command with a service's env",
    usage: ['run [docker|k8s] [task|service] [--prod] [-- <command>...]'],
    about: `Runs a "tasks:" entry, or "run <service> -- <command>", on this machine with that service's
env as seen from here (e.g. \${db.address} is localhost:<port>). Exits with the command's status.`,
    flags: [['--prod', 'Use the production overrides']],
    examples: ['portler run migrate', 'portler run api -- npm test', "portler run api -- sh -c 'echo $DATABASE_URL'"],
    notes: `"run <service>" uses the mode, --prod and --image pin the service was last started with
("run docker <service>" keeps a recorded --prod too). A task without a service gets the
development env unless --prod is given. Portler options go before "--".

A portler.yml without "services:" works when it has "tasks:", "runtime:" or "setup:";
its tasks then run without a service.`,
  },
  exec: {
    group: 'Run',
    summary: 'Run any command with the "runtime:" tools first on PATH (short: x)',
    usage: ['exec [--service <name>] -- <command>...', 'x [--service <name>] -- <command>...'],
    about: `Runs any command on this machine, in the current folder, with only the "runtime:"
tools first on PATH: no env, ports or state. It finds portler.yml in the current folder or
above it, up to the git checkout root. Exits with the command's status.`,
    flags: [['--service <name>', "That service's runtime: entries (with the top-level ones) instead of only the top-level ones"]],
    examples: ['portler x -- node -v', 'portler x -- npm test', 'portler x --service worker -- go build', 'portler x -- bash'],
    notes: `For a command that needs a service's env (DATABASE_URL), use
"portler run <service> -- <command>". A missing version is downloaded first; with
portler.lock exactly the locked one runs, and Portler never falls back to the shell's
tools. Portler options go before "--". A portler.yml with only "runtime:" (no services) works.`,
  },
  ps: {
    group: 'Inspect',
    summary: 'What runs in this project (-a: every project on this machine)',
    usage: ['ps [service...] [--json]', 'ps --all [--json]'],
    about: `Lists the services Portler started for this project: mode, pid, status, port, URL and container.
With --all, from any folder: every project Portler knows on this machine (each that "up" or
"restart" ran in, and what still runs), running ones first, then the stopped ones. Each is
named by its folder, as in "down --all", with its "name:" after it when that differs.`,
    flags: [
      ['-a, --all', 'Every project on this machine, not only this one. Read-only: starts, stops and changes nothing'],
      ['--json', 'Print one JSON value instead of the table'],
    ],
    examples: ['portler ps', 'portler ps web --json', 'portler ps -a', 'portler ps -a --json'],
    notes: `Status "starting": it runs, but the "up" or "restart" that started it still waits for it
to be ready ("status" stays "running" in --json, with "starting": true). "running (group)": the
leader exited but its process group lives on; ownership is unverified. "dead (stale)": it
exited. "unknown": its container could not be inspected.

"ps" exits 3 when the cluster "up k8s" deployed to cannot be asked; it then lists the
services it deployed there as "unknown (cluster unreachable)". "ps --all" exits 3 when that
happens for any project. A folder that is gone, a portler.yml that cannot be loaded or a
Docker that does not answer is a warning, and the list goes on.`,
  },
  logs: {
    group: 'Inspect',
    summary: 'Show service output',
    usage: ['logs [service...] [-f|--follow] [--tail <n>]'],
    about: 'Prints what the services wrote, from .portler/logs/ (detached services), their containers or their pods.',
    flags: [
      ['-f, --follow', 'Keep streaming new output, across service restarts (not for up k8s pods). Here -f means --follow; use --file for a portler.yml'],
      ['--tail <n>', 'Start at the last <n> lines of each service'],
    ],
    examples: ['portler logs web', 'portler logs -f --tail 100'],
    notes: '"logs" exits 3 when the cluster "up k8s" deployed to cannot be asked.',
  },
  ports: {
    group: 'Inspect',
    summary: "This project's assigned ports, also while nothing runs",
    usage: ['ports [--json]'],
    about: `Prints the port and URL each service of this project gets, from .portler/state.json,
whether or not it runs. Use it to know a port before "up", or in scripts; use "ps"
to see what runs.`,
    flags: [['--json', 'Print one JSON value instead of the table']],
    examples: ['portler ports', "portler ports --json | jq -r '.services[] | select(.name==\"api\") | .url'"],
  },
  env: {
    group: 'Inspect',
    summary: 'The env a service gets',
    usage: ['env [docker|k8s] [service] [--prod] [--reveal] [--json]'],
    about: "Prints the environment Portler gives a service (or the project's PORTLER_* variables), assigning ports when needed.",
    flags: [
      ['--prod', 'Show the production view'],
      ['--reveal', 'Print values marked "secret: true" (and, with --prod, secret-looking ones) instead of ***'],
      ['--json', 'Print one JSON value instead of text'],
    ],
    examples: ['portler env api', 'portler env docker api --json'],
    notes: `"env <service>" uses the mode, --prod and --image pin the service was last started
with. "env" keeps the ports of running services. "env k8s" refuses UDP-only services and
uses the kubectl context "up k8s" deployed to.
On this machine it adds what the runtime: entries set (GOROOT, JAVA_HOME), installing
a missing one first; when that fails, it warns and leaves them out.

An env entry with "generate: true" gets a random value Portler generates once and keeps
in ~/.portler/secrets/ (shared with git worktrees). Under --prod nothing is generated:
the deployment must supply the key, also when an export reads it.

In a portler.yml without services, "env" prints the PORTLER_* variables and the top-level env.`,
  },
  check: {
    group: 'Inspect',
    summary: 'Known vulnerabilities and end-of-life dates of "runtime:" tools',
    usage: ['check [--json]'],
    about: `Looks up "runtime:" entries on OSV.dev and endoflife.date and reports advisories and
"end_of_life" dates.`,
    flags: [['--json', 'Print one JSON value instead of text']],
    examples: ['portler check', 'portler check --json'],
    notes: `Exits 1 when it finds something, and 3 when only a lookup failed. A source with nothing
for a tool (OSV.dev for java, rust, dotnet, elixir, zig, swift) says "not covered" and
does not fail it. A portler.yml with only "runtime:" (no services) works.`,
  },
  volumes: {
    group: 'Data',
    summary: 'List, copy and remove "@" volumes (-a: every project\'s)',
    usage: [
      'volumes [list] [--prod] [--json] [--volume-set <name>]',
      'volumes [list] --all [--json]',
      'volumes fork <volume> <new-set> [--force] [--prod] [--volume-set <name>]',
      'volumes fork-set <new-set> [--prod] [--volume-set <from>]',
      'volumes remove <volume> [--force] [--prod] [--volume-set <name>]',
      'volumes remove-set <set> [--yes] [--prod]',
      'volumes prune [--yes]',
    ],
    about: `Works on the Docker volumes Portler manages for "@name" volumes. "list" (or "ls") shows them
with their set, size, users and checkout; "fork" copies one into a new volume set, and
"fork-set" every volume of the active set (all or none); "remove" (or "rm") deletes one
this project owns, and "remove-set" a whole set; "prune" lists volumes of removed checkouts.
"list --all", from any folder, shows every Portler volume on this machine: its project and
folder (also when the folder is gone), size, and whether a running container, a stopped one
or nothing uses it.`,
    flags: [
      ['-a, --all', 'For "list": every Portler volume on this machine. Read-only; exits 3 when Docker does not answer'],
      ['--json', 'For "list": print one JSON value instead of the table'],
      ['--volume-set <name>', 'The active volume set: a short <volume> name means its variant, and "fork-set" copies it'],
      ['--prod', 'Work on the production volumes of a project that sets "name:"'],
      ['--force', `For "remove": bypass only the in-use check (ownership is always required, and it
never runs in a worktree that shares the main checkout's volumes). For "fork": copy
a volume a running container mounts (the copy may be inconsistent)`],
      ['--yes', 'For "prune" and "remove-set": delete what it lists (without it, "remove-set" exits 1)'],
    ],
    examples: [
      'portler volumes',
      'portler volumes -a',
      'portler volumes fork-set migration',
      'portler up -d --volume-set migration',
      'portler volumes remove-set migration --yes',
      'portler volumes fork postgres-data experiment',
      'portler volumes remove postgres-data--experiment',
    ],
    notes: `"fork-set" refuses while a running container uses a volume of the set, and "remove-set"
while any container does: stop it first (portler down). Neither takes --force. "remove-set"
never removes the base set.`,
  },
  clean: {
    group: 'Data',
    summary: "Reset this project's state; --global cleans up after deleted projects",
    usage: ['clean [--ports] [--global] [--force]'],
    about: "Removes this project's .portler/ state and releases its ports.",
    flags: [
      ['--ports', "Only release this project's ports"],
      ['--global', `Stop the services of projects whose folder is gone, then prune stale entries from
the global registry (with --force, reset it if it is corrupt/unreadable)`],
      ['--force', 'Stop running services first (also recovers from a corrupt .portler/)'],
    ],
    examples: ['portler clean', 'portler clean --ports', 'portler clean --global'],
    notes: `"clean" refuses running services, including containers left by dead supervisors and
containers whose liveness cannot be checked; only --force stops them first.`,
  },
  'compose render': {
    group: 'Deploy',
    summary: 'Write a Docker Compose file',
    usage: ['compose render [service...] [--prod] [--release <path>] [--file <path>] [--image <service>=<image>] [--volume-set <name>]'],
    about: 'Prints a Docker Compose file for the project on stdout.',
    flags: [
      ['--prod', 'Use the production overrides'],
      ['--release <path>', 'Render from a deploy.json release manifest (verifies the embedded portler.yml sha256 and pins image digests, labelling those services with the release)'],
      ['--image <service>=<image>', 'Render that Docker service from this image (repeatable)'],
      ['--volume-set <name>', 'Use the <volume>--<name> variant of managed "@" volumes'],
    ],
    examples: ['portler compose render --prod > compose.yml'],
  },
  'k8s render': {
    group: 'Deploy',
    summary: 'Write Kubernetes manifests',
    usage: [
      'k8s render [service...] [--prod] [--release <path>] [--file <path>] [--image <service>=<image>] [--volume-set <name>]',
      '    [--namespace <name>] [--secret <name>] [--pvc-size <vol>=<size>] [--ingress-host <fqdn>] [--ingress-class <class>]',
      '    [--tls-secret <name>] [--image-pull-secret <name>] [--network-policy]',
      '    [--requests <service>=cpu=<n>,memory=<n>] [--limits <service>=cpu=<n>,memory=<n>]',
      '    [--run-as-user <service>=<uid>] [--restricted <service>] [--no-restricted <service>]',
    ],
    about: 'Prints Kubernetes manifests for the project on stdout. The flags after --volume-set apply with --prod or --release.',
    flags: [
      ['--prod', 'Use the production overrides'],
      ['--release <path>', 'Render from a deploy.json release manifest (verifies the embedded portler.yml sha256 and pins image digests)'],
      ['--image <service>=<image>', 'Render that Docker service from this image (repeatable)'],
      ['--volume-set <name>', 'Use the <volume>--<name> variant of managed "@" volumes'],
      ['--namespace <name>', 'Set metadata.namespace on all rendered manifests (omitted by default so kubectl/kustomize chooses)'],
      ['--secret <name>', 'Existing Secret name for secretKeyRef env entries (required when services need secrets)'],
      ['--pvc-size <vol>=<size>', 'PVC storage size for an "@" managed volume (repeatable, e.g. website=1Gi)'],
      ['--ingress-host <fqdn>', 'Emit an Ingress for proxy.routes on this hostname (repeatable)'],
      ['--ingress-class <class>', 'Ingress class name (with --ingress-host)'],
      ['--tls-secret <name>', 'TLS Secret name (with --ingress-host)'],
      ['--image-pull-secret <name>', 'imagePullSecret name (repeatable)'],
      ['--network-policy', 'A NetworkPolicy per service'],
      ['--requests, --limits <service>=cpu=<n>,memory=<n>', "The container's resource requests and limits (e.g. web=cpu=250m,memory=256Mi)"],
      ['--run-as-user <service>=<uid>', "The pod's user, group and fsGroup"],
      ['--restricted, --no-restricted <service>', 'Turn the Pod Security "restricted" settings on or off (default: on for an image built from runtime:)'],
    ],
    examples: ['portler k8s render --prod --namespace shop --secret shop-env > k8s.yml'],
    notes: '"k8s render" renders both transports of a "tcp+udp" port.',
  },
  lock: {
    group: 'Deploy',
    summary: 'Pin "runtime:" downloads in portler.lock',
    usage: ['lock [--upgrade | --check]'],
    about: `Writes portler.lock: each "runtime:" entry's version and, for every machine, the upstream
URL and checksum of its downloads. With that file, every command installs exactly that and
refuses anything else; only "lock" writes it. mise: and swift entries are locked to their
version only. A portler.yml with only "runtime:" (no services) works.`,
    flags: [
      ['--upgrade', 'Resolve every entry again, not only new ones'],
      ['--check', 'Write nothing; exit 1 unless the lock covers portler.yml and has a download of each entry for this machine, the one installed here'],
    ],
    examples: ['portler lock', 'portler lock --check'],
    notes: `Downloads go through HTTPS_PROXY/NO_PROXY, or for a protocol the env leaves unset the
"proxy:" of ~/.portler/config.yml, and trust PORTLER_CA_CERTS. A failed download names the
mirror URL it asked, the upstream one and the proxy. Mirror rules
("mirrors: urls:" in ~/.portler/config.yml, or PORTLER_URL_REPLACEMENTS) send them to a
mirror such as JFrog Artifactory; logins come from there or ~/.netrc. None of this goes in
portler.yml: it is about the machine's network. Image builds get the same proxy, CA and
logins (as build secrets), and their apt follows a rule for http://deb.debian.org/debian/.
"mirrors: images:" ("docker.io/": "<registry mirror>/") or PORTLER_IMAGE_REPLACEMENTS send
the images Docker pulls to a registry mirror. An admin policy can set the mirrors, CA files and
proxy for the machine, and lock the mirrors or the proxy; "portler policy" shows where each
comes from.`,
  },
  init: {
    group: 'Portler',
    summary: 'Write a starter portler.yml',
    usage: ['init'],
    about: 'Writes a starter portler.yml in this folder. Refuses when portler.yml or portler.yaml exists.',
    flags: [],
    examples: ['portler init'],
  },
  update: {
    group: 'Portler',
    summary: 'Update Portler',
    usage: ['update [--check [--json] | --force]'],
    about: `Replaces the standalone binary with the newest release, checked against the release's
SHA256SUMS, and the interactive app with it when that is installed: both, or on a failure
neither. For npm, npx or a checkout it prints the command to run.`,
    flags: [
      ['--check', 'Only say whether a newer release exists'],
      ['--json', 'With --check: print one JSON value instead of text'],
      ['--force', 'Reinstall when this version is the latest'],
    ],
    examples: ['portler update', 'portler update --check'],
    notes: `Once a day, commands like "up" and "ps" look up the newest release in the background
and, at most once a day, say on stderr after a command that succeeded when there is one.
Not in CI, as root, when output is not a terminal, or with PORTLER_NO_UPDATE_CHECK=1 or
NO_UPDATE_NOTIFIER set. An admin policy can turn both off (see "portler policy").`,
  },
  interactive: {
    group: 'Portler',
    summary: 'Show, install or remove the interactive app ("portler -i" opens it)',
    usage: ['interactive [--json]', 'interactive install', 'interactive remove'],
    about: `Without a word after it, says whether the interactive app is installed and for which version.
"install" downloads the app of this Portler version (about 0.5 MB) from its release, checked
against SHA256SUMS, into ~/.portler/interactive/. "remove" deletes it; Portler stays as it is.`,
    flags: [['--json', 'Print one JSON value instead of text']],
    examples: ['portler interactive install', 'portler interactive', 'portler interactive remove'],
    notes: `Only the standalone binary installs the app this way; "portler -i" also offers it when it
is missing. An npm install uses the portler-interactive package instead. "portler update"
updates the app with Portler. An admin policy that turns updates off turns the install off
too. Scripts and agents have no use for it.`,
  },
  policy: {
    group: 'Portler',
    summary: "Show this machine's admin policy, and where each network and update setting comes from",
    usage: ['policy [--json]'],
    about: `Shows the admin policy file (/etc/portler/policy.yml, on macOS
/Library/Application Support/Portler/policy.yml), and each mirror rule, CA file, proxy and
update setting with where it comes from: the policy, the environment or the user config.`,
    flags: [['--json', 'Print one JSON value instead of text']],
    examples: ['portler policy', 'portler policy --json'],
    notes: `A policy Portler cannot trust or read (not root's, writable by others, a symlink, an
unknown key) stops every command but help. One whose only problem is a newer version lets
update, down, ps and logs run without it, with a warning. A proxy login shows as ***.`,
  },
};

const GROUPS = ['Run', 'Inspect', 'Data', 'Deploy', 'Portler'] as const;

const DOCS = 'https://yjjosh.github.io/Portler';

function mainHelp(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length)) + 2;
  const groups = GROUPS.map((group) => {
    const lines = Object.entries(COMMANDS)
      .filter(([, help]) => help.group === group)
      .map(([name, help]) => `  ${name.padEnd(width)}${help.summary}`);
    return `${group}\n${lines.join('\n')}`;
  });
  return `${PACKAGE_NAME} ${VERSION}: run a project's services on free ports, on this machine, in Docker or in Kubernetes

Usage: ${PACKAGE_NAME} <command> [options]

${groups.join('\n\n')}

Common options
  -f, --file <path>  Use another portler.yml (not for "init", "update", "policy" and "interactive"; in "logs", -f is --follow)
  -i, --interactive  "portler -i": a terminal app for your projects and volumes (see "portler interactive")
  -h, --help         Show help
  -v, --version      Print the version

"${PACKAGE_NAME} help <command>" or "${PACKAGE_NAME} <command> --help" shows a command's flags and examples.
Documentation: ${DOCS}
`;
}

function indent(text: string, by: string): string {
  return text.split('\n').map((line) => (line === '' ? '' : `${by}${line}`)).join('\n');
}

const LINE_WIDTH = 92;

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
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

// Long-only flags line up after a short one's "-d, ".
function flagLabel(flag: string): string {
  return flag.startsWith('--') ? `    ${flag}` : flag;
}

function commandHelp(name: string, help: CommandHelp): string {
  const usage = help.usage.map((line) => (line.startsWith(' ') ? `  ${' '.repeat(PACKAGE_NAME.length)} ${line.trimStart()}` : `  ${PACKAGE_NAME} ${line}`)).join('\n');
  const labels = help.flags.map(([flag]) => flagLabel(flag));
  const width = Math.min(Math.max(0, ...labels.map((label) => label.length)) + 2, 30);
  const flags = help.flags.map(([, text], index) => {
    const label = labels[index]!;
    const [first = '', ...rest] = wrap(text, LINE_WIDTH - 2 - width);
    const pad = ' '.repeat(width);
    const head = label.length + 2 > width ? `  ${label}\n  ${pad}${first}` : `  ${label.padEnd(width)}${first}`;
    return [head, ...rest.map((line) => `  ${pad}${line}`)].join('\n');
  });
  const sections = [
    `${PACKAGE_NAME} ${name}: ${help.summary}`,
    `Usage:\n${usage}`,
    help.about,
    ...(flags.length > 0 ? [`Options:\n${flags.join('\n')}`] : []),
    `Examples:\n${help.examples.map((example) => `  ${example}`).join('\n')}`,
    ...(help.notes ? [`Notes:\n${indent(help.notes, '  ')}`] : []),
    ...(name === 'init' || name === 'update' || name === 'policy' || name === 'interactive' ? [] : [`Also: ${name === 'logs' ? '--file' : '-f, --file'} <path> uses another portler.yml.`]),
    `Documentation: ${DOCS}/reference/cli/${name.replace(' ', '-')}`,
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
