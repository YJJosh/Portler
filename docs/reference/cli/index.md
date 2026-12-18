# CLI overview

```text
portler setup [docker] [service...] [--prod] [--volume-set <name>]
portler start [service] [--prod] [--drain-ms <ms>]
portler up [service...] [--detach] [--share <target>] [--prod] [--setup|--no-setup] [--volume-set <name>] [--image <service>=<image>]
portler up docker [service...] [--detach] [--share <target>] [--prod] [--setup|--no-setup] [--volume-set <name>] [--image <service>=<image>]
portler up k8s [service...] [--detach] [--share <target>] [--image <service>=<image>]
portler up -i
portler down [docker|k8s] [service...] [--volumes] [--force]
portler down --all [--yes]
portler compose render [service...] [--prod] [--release <path>] [--file <path>] [--image <service>=<image>] [--volume-set <name>]
portler k8s render [service...] [--prod] [--release <path>] [--file <path>] [--image <service>=<image>] [--volume-set <name>] [--namespace <name>] [--secret <name>] [--pvc-size <vol>=<size>] [--ingress-host <fqdn>] [--ingress-class <class>] [--tls-secret <name>] [--image-pull-secret <name>] [--network-policy] [--requests <service>=…] [--limits <service>=…] [--run-as-user <service>=<uid>] [--restricted <service>] [--no-restricted <service>]
portler restart [docker] [service...] [--prod] [--setup|--no-setup] [--image <service>=<image>] [--volume-set <name>]
portler ps [service...] [--json]
portler ps --all [--json]
portler logs [service...] [-f|--follow] [--tail <n>]
portler ports [--json]
portler env [docker|k8s] [service] [--prod] [--reveal] [--json]
portler run [docker|k8s] [task|service] [--prod] [-- <command>...]
portler exec [--service <name>] -- <command>...    (short: portler x)
portler clean [--ports] [--global] [--force]
portler volumes [list] [--prod] [--json] [--volume-set <name>]
portler volumes [list] --all [--json]
portler volumes fork <volume> <new-set> [--force] [--prod] [--volume-set <name>]
portler volumes fork-set <new-set> [--prod] [--volume-set <from>]
portler volumes remove <volume> [--force] [--prod] [--volume-set <name>]
portler volumes remove-set <set> [--yes] [--prod]
portler volumes prune [--yes]
portler check [--json]
portler lock [--upgrade | --check]
portler init
portler update [--check [--json] | --force]
portler interactive [--json]
portler interactive install | remove
portler policy [--json]
```

## Global options

| Flag | Description |
| --- | --- |
| `-f, --file <path>` | Use a specific portler.yml file (not for `init`; for `logs`, `-f` means `--follow`; use `--file` there) |
| `-i, --interactive` | `portler -i` opens the [interactive app](/guide/interactive) on the project list, `portler up -i` on this folder's project. Needs a terminal: without one it exits 2. Not for scripts or agents |
| `-h, --help` | Show help (also `portler help`). `portler <command> --help` or `portler help <command>` shows one command's flags, examples and notes; for a command that does not exist it exits 2, as `portler <command>` does. Further words, such as service names, do not change which help it shows |
| `-v, --version` | Print the version (also `portler version`) |

Portler options go after the command (`portler ps --file other.yml`; `portler -f other.yml ps` is a usage error that shows this order) and before `--`: everything after it is the command `run` or `exec` runs.

## Command options

| Flag | Applies to | Description |
| --- | --- | --- |
| `--prod` | `setup`, `start`, `up`, `restart`, `env`, `run`, `volumes`, `compose render`, `k8s render` | Use production overrides (not `up k8s`; `restart` refuses to change a running service's mode) |
| `--release <path>` | `compose render`, `k8s render` | Render from a `deploy.json` release manifest (verifies embedded `portler.yml` SHA-256 and pins image digests) |
| `--setup` / `--no-setup` | `up`, `restart` | Force / skip setup (not Kubernetes) |
| `-d, --detach` | `up` | Start services in the background |
| `--share <target>` | `up` | Also listen on another network (`tailscale`, `tailscale-dns`, a machine IP, or `none`; env fallback: `PORTLER_SHARE`). Refused under `--prod` except `--share none`, and `PORTLER_SHARE` is ignored under `--prod` |
| `-a, --all` | `ps`, `volumes [list]`, `down` | Every project, or every Portler volume, on this machine, from any folder; read-only, except `down --all --yes`, which stops what runs ([`ps --all`](/reference/cli/ps#all-projects-ps-all), [`volumes --all`](/reference/cli/volumes#volumes-all), [`down --all`](/reference/cli/down#every-project-down-all)) |
| `--yes` | `down --all`, `volumes prune` | Do it: stop what `down --all` lists / delete what `volumes prune` lists. Without it, both only list |
| `--json` | `ps`, `ports`, `env`, `check`, `update --check`, `interactive`, `policy`, `volumes [list]` | Print one JSON value on stdout instead of text; see [JSON output](#json-output) |
| `--check` | `update`, `lock` | Only say whether a newer release exists / write nothing and exit 1 unless `portler.lock` covers `portler.yml` |
| `--service <name>` | `exec` | Run with that service's `runtime:` entries instead of the top-level ones |
| `--upgrade` | `lock` | Resolve every entry again, not only new ones |
| `-f, --follow` | `logs` | Keep streaming new output |
| `--tail <n>` | `logs` | Start at the last `<n>` lines of each service |
| `--reveal` | `env` | Print values marked `secret: true` (and, in the production view, secret-looking ones) instead of `***` |
| `--drain-ms <ms>` | `start` | After the shell exits, wait up to `<ms>` for the rest of its process group (default 10000) |
| `--image <service>=<image>` | `up`, `restart`, `compose render`, `k8s render` | Run or render that Docker service from this image instead of building it (repeatable) |
| `--volumes` | `down k8s` | Also delete the project's PersistentVolumeClaims |
| `--ports` | `clean` | Only release this project's ports |
| `--global` | `clean` | Stop the services of projects whose folder is gone, then prune stale entries from the global registry |
| `--force` | `clean`, `volumes remove`, `volumes fork`, `down`, `update` | Stop running services first (or, with `clean --global`, reset a corrupt registry) / remove or copy a volume in use / **dangerous last resort:** signal a pid `down` cannot identify ([PID safety](/reference/cli/down#pid-safety)) / reinstall when this version is the latest |
| `--volume-set <name>` | `setup`, `up`, `restart`, `volumes`, `compose render`, `k8s render` | Use the `<volume>--<name>` variants of managed `@` volumes (env fallback: `PORTLER_VOLUME_SET`, ignored by `compose render` and `k8s render`) |
| `--namespace <name>` | `k8s render` | Set `metadata.namespace` on rendered production manifests |
| `--secret <name>` | `k8s render` | Existing Secret name for `secretKeyRef` env entries (`--prod`/`--release`) |
| `--pvc-size <vol>=<size>` | `k8s render` | Storage size for an `@name` PVC (`--prod`/`--release`, repeatable) |
| `--ingress-host <fqdn>` | `k8s render` | Hostname for generated `Ingress` from `proxy.routes` (`--prod`/`--release`, repeatable) |
| `--ingress-class <class>` | `k8s render` | Ingress class name (with `--ingress-host`) |
| `--tls-secret <name>` | `k8s render` | TLS Secret name for generated `Ingress` (with `--ingress-host`) |
| `--image-pull-secret <name>` | `k8s render` | Existing image pull Secret name (`--prod`/`--release`, repeatable) |
| `--network-policy` | `k8s render` | A NetworkPolicy per service (`--prod`/`--release`) |
| `--requests`, `--limits <service>=cpu=<n>,memory=<n>` | `k8s render` | Container resource requests and limits (`--prod`/`--release`) |
| `--run-as-user <service>=<uid>` | `k8s render` | The pod's user, group and fsGroup (`--prod`/`--release`) |
| `--restricted`, `--no-restricted <service>` | `k8s render` | Pod Security "restricted" settings on or off (`--prod`/`--release`) |

## Run modes

`docker` and `k8s` are reserved words selecting the [Docker](/guide/docker#docker-mode-portler-up-docker) and [Kubernetes](/guide/kubernetes) run modes, and cannot be used as service names:

```bash
portler up             # local mode (Docker only for services with Docker config)
portler up docker      # everything runs in containers (Docker config, or an image built from runtime:)
portler up k8s         # everything runs in a local Kubernetes cluster
```

## Piping output

A command keeps doing its work when the program reading its output stops early, as in `portler restart | head -1`: Portler drops the rest of its output and exits with the command's own status. When a write fails for another reason, such as a full disk, the command still finishes but exits 1. Setup steps keep running too, because Portler passes their output on through its own pipe. When a setup step leaves a process in the background that still holds that pipe, Portler warns, drops that process's output, and the process may stop once Portler exits; send its output to a file. `logs` ends quietly instead, and so does `logs --follow` at its next line.

The command you give `portler run` or `portler exec` writes to the pipe directly, so it may stop early, as it would without Portler.

## JSON output

With `--json`, a command prints exactly one JSON value on stdout and nothing else; notices and warnings stay on stderr, and the [new release notice](/reference/cli/update#new-release-notice) is off. Fields are camelCase, and a field that does not apply is `null` rather than missing. Each command's page describes its fields. A command that fails prints nothing on stdout, so check the exit code before you parse. Portler adds fields in later releases but does not rename or remove one without a note in the release notes.

```bash
portler ports --json | jq -r '.services[] | select(.name == "api") | .url'
portler env api --json | jq -r .DATABASE_URL
```

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | The command failed: an invalid `portler.yml`, a service that did not start, a failed download, and so on. The message on stderr says why. `check` also exits 1 when it found an advisory or an end of life |
| `2` | Portler could not read the command line: an unknown command, subcommand or flag, a flag before the command or one the command or subcommand does not take, a missing flag value or argument, an extra argument, help for a command that does not exist, or a service or task name that `portler.yml` does not have. The message names the help to read, or the names there are (`Available services: web, db.`) |
| `3` | A lookup could not be made: `check` when a network lookup failed (network, rate limit) and nothing else was found; `ps` and `logs` when the cluster `up k8s` deployed to could not be asked (`ps --all`: for any project), so what they show may be incomplete; `volumes --all` when Docker, or a lookup, did not answer |

[`portler run`](/reference/cli/run), [`portler exec`](/reference/cli/exec) and [`portler start`](/reference/cli/start) exit with the status of the command they run. A foreground `portler up` stopped with Ctrl-C exits 130, and 143 when it gets SIGTERM.

## Commands

| Command | Description |
| --- | --- |
| [`portler setup`](/reference/cli/setup) | Run installation/build/generation without starting services |
| [`portler start`](/reference/cli/start) | Run one foreground local process for deployment |
| [`portler up`](/reference/cli/up) | Start services (local, Docker, or Kubernetes mode) |
| [`portler down`](/reference/cli/down) | Stop services started by Portler (`--all --yes`: in every project on this machine) |
| [`portler restart`](/reference/cli/restart) | Restart services in the background |
| [`portler ps`](/reference/cli/ps) | Show running services (`--all`: every project on this machine) |
| [`portler logs`](/reference/cli/logs) | Show captured output of detached services |
| [`portler ports`](/reference/cli/ports) | Show this project's assigned ports, also while nothing runs |
| [`portler env`](/reference/cli/env) | Print resolved environment values |
| [`portler run`](/reference/cli/run) | Run a task or a command with a service's environment |
| [`portler exec`](/reference/cli/exec) | Run any command with the `runtime:` tools first on `PATH` (short: `portler x`) |
| [`portler clean`](/reference/cli/clean) | Remove runtime files and release ports |
| [`portler volumes`](/reference/cli/volumes) | List, fork, and remove managed volumes (`--all`: every Portler volume on this machine) |
| [`portler compose render`](/reference/cli/compose-render) | Render a plain Docker Compose file from `portler.yml` or `deploy.json` |
| [`portler k8s render`](/reference/cli/k8s-render) | Generate Kubernetes manifests without applying |
| [`portler lock`](/reference/cli/lock) | Pin the `runtime:` versions and downloads in `portler.lock` |
| [`portler check`](/reference/cli/check) | Look up runtime versions for advisories and report end-of-life dates |
| [`portler init`](/reference/cli/init) | Write a starter portler.yml |
| [`portler update`](/reference/cli/update) | Update Portler to the newest release |
| [`portler interactive`](/reference/cli/interactive) | Show, install or remove the interactive app |
| [`portler policy`](/reference/cli/policy) | Show the admin policy and where each network and update setting comes from |
