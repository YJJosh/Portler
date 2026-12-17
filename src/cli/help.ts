import { PACKAGE_NAME, VERSION } from '../constants.ts';

export function printHelp(): void {
  process.stdout.write(`${PACKAGE_NAME} ${VERSION}

Usage:
  ${PACKAGE_NAME} setup [docker] [service...] [--prod] [--volume-set <name>]
  ${PACKAGE_NAME} start [service] [--prod] [--drain-ms <ms>]
  ${PACKAGE_NAME} up [service...] [--detach] [--share <target>] [--volume-set <name>] [--prod] [--setup|--no-setup] [--image <service>=<image>]
  ${PACKAGE_NAME} up docker [service...] [--detach] [--share <target>] [--volume-set <name>] [--prod] [--setup|--no-setup] [--image <service>=<image>]
  ${PACKAGE_NAME} up k8s [service...] [--detach] [--share <target>] [--image <service>=<image>]
  ${PACKAGE_NAME} down [docker|k8s] [service...] [--volumes] [--force]
  ${PACKAGE_NAME} compose render [service...] [--prod] [--release <path>] [--file <path>] [--image <service>=<image>] [--volume-set <name>]
  ${PACKAGE_NAME} k8s render [service...] [--prod] [--release <path>] [--file <path>] [--image <service>=<image>] [--volume-set <name>] [--namespace <name>] [--secret <name>] [--pvc-size <vol>=<size>] [--ingress-host <fqdn>] [--ingress-class <class>] [--tls-secret <name>] [--image-pull-secret <name>] [--network-policy]
      [--requests <service>=cpu=<n>,memory=<n>] [--limits <service>=cpu=<n>,memory=<n>]
      [--run-as-user <service>=<uid>] [--restricted <service>] [--no-restricted <service>]
  ${PACKAGE_NAME} restart [docker] [service...] [--prod] [--setup|--no-setup] [--image <service>=<image>] [--volume-set <name>]
  ${PACKAGE_NAME} ps [service...] [--json]
  ${PACKAGE_NAME} logs [service...] [-f|--follow] [--tail <n>]
  ${PACKAGE_NAME} ports [--json]
  ${PACKAGE_NAME} env [docker|k8s] [service] [--prod] [--reveal] [--json]
  ${PACKAGE_NAME} run [docker|k8s] [task|service] [--prod] [-- <command>...]
  ${PACKAGE_NAME} exec [--service <name>] -- <command>...   (short: x)
  ${PACKAGE_NAME} clean [--ports] [--global] [--force]
  ${PACKAGE_NAME} volumes [list] [--prod] [--json] [--volume-set <name>]
  ${PACKAGE_NAME} volumes fork <volume> <new-set> [--force] [--prod] [--volume-set <name>]
  ${PACKAGE_NAME} volumes remove <volume> [--force] [--prod] [--volume-set <name>]
  ${PACKAGE_NAME} volumes prune [--yes]
  ${PACKAGE_NAME} check [--json]
  ${PACKAGE_NAME} lock [--upgrade | --check]
  ${PACKAGE_NAME} init
  ${PACKAGE_NAME} update [--check [--json] | --force]

Options:
  -f, --file <path>       Use a specific portler.yml file (not for "init"; for "logs",
                          -f means --follow; use --file there)
  -d, --detach            Start services in the background for "up"
      --share <target>    For "up": also listen on another network, with URLs that
                          work from other machines. <target>: tailscale (Tailscale
                          IP), tailscale-dns (MagicDNS name), an IP address of this
                          machine, or none (env fallback: PORTLER_SHARE). "restart"
                          and a later "up" keep it until "down"
      --prod              Use production overrides for setup, start, up, restart, env, run,
                          volumes, compose render and k8s render
      --release <path>    For "compose render"/"k8s render": render from a deploy.json release
                          manifest (verifies embedded portler.yml sha256 and pins image digests)
      --json              For "ps", "ports", "env", "check", "update --check" and
                          "volumes [list]": print one JSON value instead of text
      --check             For "update": only say whether a newer release exists. For
                          "lock": write nothing, exit 1 unless the lock covers portler.yml
      --upgrade           For "lock": resolve every entry again, not only new ones
      --service <name>    For "exec": that service's runtime: entries instead of the top-level ones
      --reveal            For "env": print values marked "secret: true" (and, with
                          --prod, secret-looking ones) instead of ***
      --drain-ms <ms>     For "start": after the shell exits, wait up to <ms> for the rest
                          of its process group before returning (default 10000)
      --setup             For "up" and "restart": run setup steps again, ignoring their receipts
                          (local/Docker; an if_missing step still skips while its
                          path exists)
      --no-setup          For "up" and "restart": skip setup on this machine (local/Docker);
                          steps built into an image from "runtime:" stay
      --ports             For "clean": only release this project's ports
      --yes               For "volumes prune": delete what it lists
      --global            For "clean": stop the services of projects whose folder is
                          gone, then prune stale entries from the global registry
                          (with --force, reset it if it is corrupt/unreadable)
      --force             For "clean": stop running services first (also recovers
                          from a corrupt .portler/); for "volumes remove": bypass
                          only the in-use check (ownership is always required,
                          and it never runs in a worktree that shares the main
                          checkout's volumes);
                          for "volumes fork": copy a volume a running container
                          mounts (the copy may be inconsistent);
                          for "down": DANGEROUS last resort — signal pids
                          whose identity cannot be verified; for "update":
                          reinstall when this version is the latest
  -f, --follow            Keep streaming new output for "logs" (captured files
                          are followed across service restarts)
      --tail <n>          For "logs": start at the last <n> lines of each service
      --volumes           For "down k8s": ALSO delete PersistentVolumeClaims.
                          Without it, stored data survives a down/up cycle.
      --volume-set <name> Use the <volume>--<name> variant of managed "@" volumes
                          (env fallback: PORTLER_VOLUME_SET)
      --image <service>=<image>
                          For "up"/"restart"/"compose render"/"k8s render": run or render that
                          Docker service from this image instead of building it (repeatable;
                          e.g. the digest reference CI pushed)
      --namespace <name>  For "k8s render --prod/--release": set metadata.namespace on all
                          rendered manifests (omitted by default so kubectl/kustomize chooses)
      --secret <name>     For "k8s render --prod/--release": existing Secret name for
                          secretKeyRef env entries (required when services need secrets)
      --pvc-size <vol>=<size>
                          For "k8s render --prod/--release": PVC storage size for an "@" managed
                          volume (repeatable, e.g. website=1Gi)
      --ingress-host <fqdn>
                          For "k8s render --prod/--release": emit an Ingress for proxy.routes on
                          this hostname (repeatable)
      --ingress-class <class>
                          For "k8s render --prod/--release": Ingress class name (with --ingress-host)
      --tls-secret <name> For "k8s render --prod/--release": TLS Secret name (with --ingress-host)
      --image-pull-secret <name>
                          For "k8s render --prod/--release": imagePullSecret name (repeatable)
      --network-policy    For "k8s render --prod/--release": a NetworkPolicy per service
      --requests <service>=cpu=<n>,memory=<n>
      --limits <service>=cpu=<n>,memory=<n>
                          For "k8s render --prod/--release": the container's resource requests
                          and limits (e.g. web=cpu=250m,memory=256Mi)
      --run-as-user <service>=<uid>
                          For "k8s render --prod/--release": the pod's user, group and fsGroup
      --restricted <service>, --no-restricted <service>
                          For "k8s render --prod/--release": turn the Pod Security "restricted"
                          settings on or off (default: on for an image built from runtime:)
  -h, --help              Show help
  -v, --version           Print the version

Foreground "up": Ctrl-C, SIGTERM or SIGHUP (a closed terminal) during startup cancels
setup, image builds and readiness waits, stops only this run's services (in k8s mode
also deleting the Deployments this run created; ones that ran before stay until
"down k8s") and releases their ports (exit 130/143/129).

"down" only signals a process group whose leader's recorded start token still
matches, so a recycled pid is never killed. "--force" also signals groups whose
identity cannot be proven (legacy entries, unreadable tokens) — never one that
provably belongs to someone else. Inspect the pid first with
"ps -o pid,ppid,lstart,command -p <pid>".

With a "proxy:" block in portler.yml, "ps proxy", "logs proxy" and
"down proxy" select just the reverse proxy; a detached proxy writes
.portler/logs/proxy.log, which "logs" shows with the services.
"proxy.host" overrides its bind address without exposing backends.
"proxy.trusted_proxies" (default []) trusts only exact edge IPs for
validated forwarding metadata; the edge must sanitize client headers.

"up" also refuses surviving process groups whose leader has exited: their PID
entries are kept, and "ps" reports "running (group)" with unverified ownership.

"clean" refuses running services, including containers left by dead supervisors
and containers whose liveness cannot be checked; only --force stops them first.

Ports use TCP by default; per-service "transport: udp" or "tcp+udp" selects UDP
or both. "up k8s" and explicit "env k8s" refuse UDP-only services, since kubectl
port-forward carries only TCP; "tcp+udp" forwards TCP only. "k8s render" renders both.

"up k8s" also checks container liveness for overlaps; "env" preserves their ports.

"env <service>" and "run <service>" use the mode, --prod and --image pin the service
was last started with ("run docker <service>" keeps a recorded --prod too). A task
without a service gets the development env unless --prod is given.

"env" and "down k8s" use the kubectl context "up k8s" deployed to, even after a
context switch; a full "down k8s" clears it. "up k8s" refuses another context
while the project still has Deployments there, or that cluster cannot be asked.
A recorded launch also requires the original KUBECONFIG; names can collide across files.

"runtime:" (node@24, python@3.13, java@21, github:cli/cli@2, mise:jq@1.7, or a list) is downloaded, checked against its published
checksum and put first on PATH for a service's command, setup steps and tasks. "up docker" and "up k8s" build an image
from it for a service without Docker config; its setup steps then run in that build.
"lock" writes portler.lock: each entry's version and, for every machine, the upstream URL
and checksum of its downloads. With that file, every command installs exactly that and
refuses anything else; only "lock" writes it. mise: and swift entries are locked to their version only.

Downloads go through HTTPS_PROXY/NO_PROXY and trust PORTLER_CA_CERTS. Mirror rules
("mirrors: urls:" in ~/.portler/config.yml, or PORTLER_URL_REPLACEMENTS) send them to a
mirror such as JFrog Artifactory; logins come from there or ~/.netrc. None of this goes in
portler.yml: it is about the machine's network. Image builds get the same proxy, CA and
logins (as build secrets), and their apt follows a rule for http://deb.debian.org/debian/.
"mirrors: images:" ("docker.io/": "<registry mirror>/") or PORTLER_IMAGE_REPLACEMENTS send
the images Docker pulls to a registry mirror.

"check" looks up "runtime:" entries on OSV.dev and endoflife.date and reports
"end_of_life" dates; it exits 1 when it finds something, and 3 when only a lookup failed. A
source with nothing for a tool (OSV.dev for java, rust, dotnet, elixir, zig, swift) says "not
covered" and does not fail it.
"ps" and "logs" also exit 3 when the cluster "up k8s" deployed to cannot be asked: "ps"
then lists the services it deployed there as "unknown (cluster unreachable)".

A git worktree or Workler clone gets its own copy of the "@" volumes of the checkout it
was made from on its first "up" ("worktrees: { volumes: fork | empty | share }").
"volumes prune" lists volumes of removed checkouts; with --yes it deletes them.

An env entry with "generate: true" gets a random value Portler generates once and keeps
in ~/.portler/secrets/ (shared with git worktrees). Under --prod, and always in "start",
nothing is generated: the deployment must supply the key, also when an export reads it.

"run" runs a "tasks:" entry, or "run <service> -- <command>", on this machine with
that service's env as seen from here (e.g. \${db.address} is localhost:<port>).
"exec -- <command>" (or "x") runs any command on this machine, in the current folder,
with only the "runtime:" tools first on PATH (a service's with --service): no env, ports or
state. It finds portler.yml in the current folder or above it, up to the git checkout root.

"update" replaces the standalone binary with the newest release, checked against the
release's SHA256SUMS; for npm, npx or a checkout it prints the command to run. Once a
day, commands like "up" and "ps" look up the newest release in the background and, at
most once a day, say on stderr after a command that succeeded when there is one. Not in
CI, as root, when output is not a terminal, or with PORTLER_NO_UPDATE_CHECK=1 or
NO_UPDATE_NOTIFIER set.

Run "${PACKAGE_NAME} init" to write a starter portler.yml (it refuses when portler.yml or portler.yaml exists).

Documentation: https://yjjosh.github.io/Portler
`);
}
