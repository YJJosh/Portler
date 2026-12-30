---
name: portler
description: Run a project's services on conflict-free ports with the portler CLI and portler.yml. Use in any checkout that has a portler.yml or portler.yaml, to start or stop dev servers and Docker services, find their ports, URLs, env and logs, or edit that file.
---

# Portler

Only use Portler if the checkout has `portler.yml` (or `portler.yaml`); otherwise use the project's default ports. All `Portler docs:` paths below refer to Portler's own version-pinned docs (see *Documentation*).

Portler allocates conflict-free ports per checkout (`51000–59999`) for local processes, Docker, and local Kubernetes:

- **Env injection:** `$PORTLER_<SERVICE>_PORT` is the assigned host port; `port_env` (e.g. `PORT`) is the listen port (assigned port locally; declared `port:` in Docker/k8s).
- **References & exports:** `${svc.port}`, `svc.url` (also `host`, `protocol`, `container`, `image`), exports like `${db.database_url}`, `$${a.b}` for the literal text `${a.b}`, and reader-aware `${svc.address}` (`localhost:<assigned>` on host, `svc:<declared>` in containers/pods, `host.docker.internal:<assigned>` container→host; on Linux, a host process reached from a container must bind a bridge-reachable interface, e.g. `0.0.0.0`). Portler docs: `guide/services`.

```
portler init                              # write a portler.yml for the JavaScript apps found here (else a sample); check it before `up`
portler up [docker|k8s] [service...] -d   # allocate ports, run setup (local/Docker), start detached
portler ps [service...]                   # status, pid, port, URL, container
portler ps -a [--json]                    # every project on this machine: running ones with their services, then stopped ones (read-only, any folder)
portler logs [service...] [--follow] [--tail <n>]  # detached logs, `proxy` included; pod logs for up k8s (--follow follows local and Docker services across restarts)
portler env [service]                     # resolved env as started (mode, --prod)
portler run [task]                        # list/run a "tasks:" entry with its service's env; a task without a service needs --prod for the prod env
portler run <service> -- <command>        # run any command on host with that service's env (as it was last started: mode, --prod, --image pin)
portler x [--service <s>] -- <command>    # run any command with only the runtime: tools first on PATH, in the current folder (exec; no env)
portler ports                             # this project's assigned ports, also while nothing runs (use ps for what runs)
portler restart [docker] [service...]     # restart local/Docker detached, keeping launch flags and, while they are free, ports; setup and builds run before the stop
portler down [docker|k8s] [service...]    # stop services and release ports
portler down -a [--yes]                   # list what runs in every project; --yes stops it all (only when the user asks)
portler setup [docker] [service...]       # run setup steps without starting services
portler clean [--ports|--global]          # remove .portler/ state and release ports; --global stops what deleted projects left running
portler volumes list|fork|fork-set|remove|remove-set|prune  # manage "@name" Docker volumes and whole volume sets
portler volumes -a [--json]               # every Portler volume on this machine: project, folder, size, used by running/stopped/no container
portler compose render [--prod] [--release deploy.json]  # render plain Docker Compose YAML
portler k8s render [--prod] [--release deploy.json]      # render k8s YAML (pure stdout with --prod/--release)
portler check                             # advisories for runtime: versions, end-of-life dates
portler lock [--upgrade|--check]          # pin runtime: versions and downloads in portler.lock
portler update [--check|--force]          # update the standalone binary (npm, npx, checkout: prints the command)
portler policy [--json]                   # the admin policy, and where each mirror, CA, proxy and update setting comes from
portler help <command>                    # one command's flags, examples and notes (also portler <command> --help)
```

## Working in a checkout

- **Start detached:** use `portler up -d` (foreground blocks and stops the stack on exit). A foreground `up` started by an agent ends with the agent's turn; `up -d` keeps the stack running after it. Ctrl-C/SIGTERM during startup rolls back only what that invocation started.
- **Never use `-i`:** `portler -i` and `portler up -i` open a terminal app for people (it waits for keys, and without a terminal exits 2). Use the plain commands and `--json` instead; the app runs nothing they cannot. Never answer its "Install it now?" question and never run `portler interactive install`: installing the app is the user's choice.
- **Never hardcode ports:** read them from `portler ps`, `portler env <service>`, or `PORTLER_*`. In scripts, parse `--json` (`ps`, `ps -a`, `ports`, `env`, `check`, `update --check`, `volumes [list] [-a]`), not the tables: `portler ports --json | jq -r '.services[] | select(.name=="api") | .url'`. Exit code 2 means a wrong command line; `check` exits 1 for a finding and 3 when a lookup failed; `ps` and `logs` exit 3 when the cluster `up k8s` deployed to cannot be asked (the output may be incomplete).
- **Don't start over running services:** `up` (including `up k8s`) refuses running services, surviving process groups (`running (group)`), and dead-supervisor/unverifiable containers (`env` preserves their port assignments). Never delete PID entries or start a duplicate; use `portler restart <service>` to apply changes (for k8s, `down k8s` then `up k8s -d`).
- **Debug failures:** check `portler ps` (`starting` = its `up` or `restart` still waits for it to be ready, `dead (stale)` = exited, `stopped by restart` = a restart stopped it and did not start it again, `unknown (cluster unreachable)` = kubectl cannot reach the cluster), inspect `portler logs <service>`, fix, and restart (`portler restart` for local/Docker; `down k8s` + `up k8s -d` for k8s).
- **Stop only what you started:** check `portler ps` first; stop only yours with `portler down [k8s] <service...>`. Use bare `portler down` only when nothing was running before you (`down <service>` warns on running dependents).
- **No `--force` without asking:** never pass `--force` to `down`, `clean`, or `volumes fork`/`remove` unless the user asks (`down --force` can signal unverifiable processes; `clean --force` stops running services; `volumes fork --force` risks corrupt DB copies). Plain `clean` refuses running or unverifiable services. `clean --global` stops the services of every project whose folder is gone: run it only when the user asks.
- **Container engine:** Portler runs `docker`; `PORTLER_CONTAINER_ENGINE=podman` makes it run Podman, and `PORTLER_SELINUX_RELABEL=1` adds `:z` to project bind mounts on SELinux hosts. Use what the user's shell already sets; don't switch engines between `up` and `down`. Portler docs: `guide/container-engines`.
- **Kubernetes context:** `env` and `down k8s` target the context `up k8s` deployed to — use the same `KUBECONFIG`. `up k8s` refuses another context while Deployments remain (`down k8s` first). Portler docs: `guide/kubernetes`.
- **Share with other machines:** only when the user asks, `portler up -d --share tailscale` (also `tailscale-dns`, an IP of this machine) listens on the Tailscale address too; printed URLs then work from the tailnet. `${svc.url}` becomes the shared URL; use `${svc.local_url}` or `${svc.address}` between services. `share: false` keeps a service local; built-in database presets stay local unless they set `share: true`. `restart` keeps the share until `down`. Portler docs: `guide/sharing`.
- **State:** `.portler/` holds runtime state. Portler writes a `.portler/.gitignore` that ignores it; adding `.portler/` to the project `.gitignore` as well covers teammates on Portler 0.6 or older.

## portler.yml essentials

- **Per-service keys:** `command`+`cwd` or `image`/`build`, `port`, `transport` (`tcp` default, `udp`, `tcp+udp`), `port_env`, `env`, `depends_on`, `healthcheck` (`tcp`/`http`/`command`), `volumes` (`@name:` = managed), `setup`.
- **Top-level keys:** `version:` (the Portler release the file was written for: never add it; it is only for a project that breaks on a newer Portler), `use_env: .env` (missing fails dev `up`, allowed with `--prod`), `setup`, `proxy:` (`port: auto`, `routes: {/api: backend, /: frontend}`, longest prefix), `prod` overrides, `tasks:` (`{name: cmd}` or `{run, service, description}`, refs resolve). Reserved service names: `docker`, `k8s`, `self`, `env`, `portler` (and `proxy` when `proxy:` exists). `${portler.checkout_id}` (env `PORTLER_CHECKOUT_ID`) is a short id that differs per checkout, worktree and clone (under `--prod` with `name:`, the same in every release folder): use it to keep database names or key prefixes apart between worktrees. An unknown key is an error at every level (top level, service, nested blocks such as `healthcheck`/`docker`/`k8s`/`proxy`, preset files), and says how to update Portler, as a newer one may know it; use `x-<anything>` keys for notes (not inside `prod`, `setup` steps, `tasks` or env entries).
- **Another project (`projects: {api: ../api}`, newer than 0.9):** an env value reads where a service of that project runs: `API_URL: ${api:server.url}` (address properties only, local processes only, only under `env:`). Portler never starts the other project: when `up` says it is not running, run the command from the error only if the user's task includes that project, else ask. The `project api: <folder>` line shows which checkout was read; after its port changed, `portler restart` your service. Under `--prod` and in renders the deployment supplies the value. Portler docs: `guide/services`.
- **Runtimes (`runtime:`):** `node@24`, `node@lts`, `[node@24, go@1.27]`; tools: node, go, python, java (`java@21` = Temurin, `java@corretto-21` for another vendor), maven and gradle (`[java@21, maven@3]`, `[java@21, gradle@9]`; without `java` they use the shell's Java, and a generated image needs the `java` entry; a project with `mvnw`/`gradlew` should list only `java` and use its wrapper), rust, ruby, bun, deno, dotnet, zig, erlang, elixir (list `erlang` with it), swift (Linux with glibc only; the build for the distribution, `PORTLER_SWIFT_PLATFORM` to choose; not in generated images), and any `github:owner/repo@2`, `gitlab:group/project@1` or `forgejo:owner/repo@1` that publishes release files per machine (picked by name, checked by the forge's digest or the release's checksum file), or `mise:<tool>@<version>` for any tool mise installs (`mise:jq@1.7`, `mise:aqua:cli/cli@2`; Portler runs its own checked mise, which reads no mise config; only PATH is set; not in generated images), top-level and per service (a service's entry replaces the top-level one for that tool). Portler downloads and checks them itself and puts them first on `PATH` for commands, setup steps and tasks, so run tools through `portler x -- <command>` (only the tools; `--service <name>` for a service's entries; works from a subfolder up to the git checkout root) or `portler run <service> -- <command>` (with the service's env), not the shell's own versions. With a committed `portler.lock` (written only by `portler lock`), every command runs exactly the locked version and download and fails on an entry the lock lacks (`env` only warns, see below); after changing `runtime:`, run `portler lock`, with `--file <config>` for a config given with `--file`. `portler env <service>` adds what the service's runtime sets (GOROOT, JAVA_HOME, GOTOOLCHAIN), installing a missing tool first; when that fails it prints a `warning:` on stderr, leaves those variables out and still exits 0, so check stderr before taking its output as the runtime's env. Other tools (pnpm, …) go in setup steps. In `up docker`/`up k8s`, a service with `runtime` + `command` and no Docker config gets a built image, and its setup steps run in that build (no env, no other services, as user 10001, not root). `volumes:` or `env:` without an image keep that built image; on Linux a bind mount must be writable for uid 10001 (prefer `@name` volumes). Portler docs: `guide/runtimes`.
- **Proxies and mirrors:** downloads read `HTTPS_PROXY`/`NO_PROXY`, trust the system CA store plus `PORTLER_CA_CERTS`, and send upstream URLs to a mirror (JFrog Artifactory, Nexus) by rules in mise's `url_replacements` format: `mirrors: urls:` in the user's `~/.portler/config.yml` (or `PORTLER_CONFIG`), or `PORTLER_URL_REPLACEMENTS`. Logins, CA files and the proxy go there too (`logins:`, `ca_certs:`, `proxy:`; the environment's proxy wins per protocol, the config fills the rest), or in `~/.netrc` or env. A failed download names the mirror URL asked, the upstream one and the proxy used. None of it goes in `portler.yml`, on purpose: it is about the machine's network, not the app, and a `mirrors:` key there is an error. Generated image builds get the same as build args and BuildKit secrets. `mirrors: images:` in the user config (`"docker.io/": "artifactory.corp.example/docker-remote/"`) or `PORTLER_IMAGE_REPLACEMENTS` sends pulled images (image services, presets, a generated image's base) to a registry mirror, with Docker's own login; a mirror rule for `http://deb.debian.org/debian/` points a generated image's apt at a Debian mirror. An admin can set the same machine-wide in `/etc/portler/policy.yml` (macOS: `/Library/Application Support/Portler/policy.yml`), lock some of it, and turn the update notice and `portler update` off; `portler policy` shows each setting and where it comes from. A policy Portler cannot trust (not root's, writable by others, unknown keys) stops every command; one that is only a newer version lets `update`, `down`, `ps` and `logs` run without it. Portler docs: `guide/mirrors`, `guide/admin-policy`.
- **Presets (`use:`):** `postgres@18`, `mysql@8.4`, `redis@8` (built-ins and local presets with `versions:` require a version matching existing volume data), or an unversioned local preset file; service keys win, `env`/`exports` merge. Read `${db.database_url}` / `${cache.redis_url}` instead of copying URLs into `docker.env`/`k8s.env`. Portler docs: `guide/databases`.
- **Env mappings:** `{ default: x }` (shell/`.env` wins), `required: true|prod`, `secret: true` (hidden by `portler env`), `description`, `generate: true` or a length such as `generate: 24` (a random secret Portler generates once in development and a deployment such as Cloudler supplies under `--prod`; use it for session or signing secrets the app only needs to be random). On missing required keys, ask the user or set them in `use_env` — never invent values. Portler docs: `reference/configuration`.
- **Setup steps (local/Docker only; `up k8s` ignores setup):** run before start; plain steps run once per checkout/mode/volume-set (and rerun on command change or recreated volume). Modifiers: `if_missing`, `watch`, `always: true`. `portler setup` / `up --setup` rerun plain steps; `up --no-setup` skips all setup. Exception: steps built into an image from `runtime:` run in every such build, in k8s mode and with `--no-setup` too. Keep steps idempotent. Portler docs: `guide/setup-and-production`.
- **No services:** a `portler.yml` without `services:` is fine when it has `tasks:`, a top-level `runtime:` or `setup:`. `run`, `exec`, `setup`, `env`, `lock` and `check` work with it; `up`, `ports`, `logs` and the renders say the file has no services.
- **Proxy behind a TLS edge:** keep root `host: 127.0.0.1`; set `proxy.host: 0.0.0.0` only for a remote edge (bind only, not advertised URLs). Set `proxy.allowed_hosts` and exact-IP `proxy.trusted_proxies` (no CIDRs/wildcards/hostnames, default `[]`, no implicit loopback trust); the edge must strip/overwrite caller forwarding headers.
- **Proxy security:** Portler does no TLS or auth — restrict proxy access, let backends trust forwarding metadata only from Portler, and check `portler ports` for the assigned port. Full header/trust policy: Portler docs `guide/proxy`.

## Databases: `@` volumes and volume sets

Check `portler --version` and `portler help volumes` first: Portler 0.6 and older share development `@` volumes across git worktrees, and `fork-set`/`remove-set` are newer than 0.7.0 (on older ones, fork each volume with `portler volumes fork <volume> <new-set>`).

- **Use `@` volumes for database data:** `volumes: ['@db-data:/var/lib/postgresql']` (`use: postgres@18`, `mysql@8.4` and `redis@8` already do). Not a bind mount (`./data:`) or a plain named volume: only `@` volumes get forked per worktree, kept apart per set, and listed by `portler volumes`. Give a database a `port` or a `healthcheck`, so `up` waits until it accepts connections.
- **Worktrees and clones** (development; check `worktrees.volumes` in `portler.yml`, and `made from:` in `portler volumes`):
  - `fork` (default): a git worktree or Workler clone gets its own copy of each `@` volume on its first `up`, from the checkout it was made from, in the same set (pausing that checkout's containers briefly). One the source lacks starts empty. Writes never reach the source.
  - `empty`: its volumes start empty.
  - `share`: a git worktree uses the main checkout's volumes (same data); `up` refuses while another checkout's container uses them. A Workler clone starts empty.
  - A git worktree moved by hand (`mv`, not `git worktree move`): `up`, `restart` and `volumes fork`/`fork-set` refuse to make its `@` volumes until `git -C <worktree> worktree repair` ran, so the main checkout can list and prune them. Its data from before the move stays in the volumes of the old path.
- **Volume sets:** `--volume-set <name>` (or `PORTLER_VOLUME_SET`) on `up` switches every `@` volume to its `<name>` variant; without it you are on the base set. A name never used starts empty (`up` warns when other sets exist). Stop the stack before switching; `restart` stays on the set it was started on. Check with `portler volumes` (column `SET`).
- **Before a risky migration, fork the whole set**, try it there, and throw the fork away. `fork-set` copies the active set (the base set when `PORTLER_VOLUME_SET` is unset; its first line says which; `--volume-set <from>` for another) and refuses while a container uses it, and `up` switches sets only for a stopped stack, so stop the stack first (ask the user if it is not yours):

```bash
portler down                                     # the whole stack
portler volumes fork-set mig-issue-42 && portler up -d --volume-set mig-issue-42   # a new name per task; stop if either fails
portler run <service> -- <migration command>
portler down
portler volumes remove-set mig-issue-42 --yes    # deletes that set; never the base set
portler up -d                                    # back on the base set, if it ran before
```

Without `--yes`, `remove-set` only lists what it would delete and exits 1: run that first when you are not sure the set is yours.

- **Delete only what you made:** `remove-set` only sets you forked; never the base set's volumes or the user's sets. `portler volumes remove <vol>--<set>` deletes one volume. If `up` says a volume is labelled as another checkout's or has no label, do not delete it: add `--volume-set <new>` for your own empty data, or ask the user. No `--force` on `volumes fork`/`remove` (a copy of a running database can be broken).
- **Production:** with `--prod` and top-level `name:`, all checkouts and clones share the production volumes. Pass `--prod` to `up` and `volumes` commands; omit it for `down`. Portler does not start services again after a crash or a reboot: for a server, render a Compose file (`compose render --prod`, which sets `restart:` and a log limit) or run `up docker --prod` (no `-d`) or `start <service> --prod` from a systemd unit. Portler docs: `guide/setup-and-production`.
- **Removed checkouts:** from the main checkout, `portler volumes prune` lists the volumes of gone worktrees; `--yes` deletes them, only if all listed are yours.
- **Tools that create volumes:** read `portler volumes list --json` (`prefix`, `owner` = the `portler.project` label value, `volumeSet`, each volume's `name`/`fullName`/`exists`/`usedBy`). Create new volumes in a new set with labels `portler.project=<owner>`, `portler.volume=<name>` and `portler.volume-set=<set>`, or Portler refuses to mount them.

Portler docs: `guide/volumes`, `guide/databases`, `reference/cli/volumes`.

## Documentation

Read docs for the **installed** version (`portler --version`), not memory — `portler.yml` can still change before 1.0.

- **Version-pinned Markdown:** `https://raw.githubusercontent.com/YJJosh/Portler/v<version>/docs/<page>.md` (or `git clone --depth 1 --branch v<version> https://github.com/YJJosh/Portler`).
- **Latest site:** https://yjjosh.github.io/Portler/ (`guide/proxy` → `docs/guide/proxy.md`, `reference/cli/` → `docs/reference/cli/index.md`).
- **Pages:** `guide/` (`what-is-portler`, `install`, `getting-started`, `services`, `ports`, `dependencies`, `setup-and-production`, `runtimes`, `mirrors`, `admin-policy`, `docker`, `container-engines`, `volumes`, `databases`, `proxy`, `sharing`, `kubernetes`, `ci`, `interactive`, `agent-skill`); `reference/` (`configuration`, `environment`, `generated-files`, `network`, `versions`, `cli/<command>`).
- A 404 at your tag or a rejected flag means it is not in your version. Follow your tag's docs over this file, and ask the user before upgrading Portler.
