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
portler init                              # write a starter portler.yml
portler up [docker|k8s] [service...] -d   # allocate ports, run setup (local/Docker), start detached
portler ps [service...]                   # status, pid, port, URL, container
portler ps -a [--json]                    # every project on this machine: running ones with their services, then stopped ones (read-only, any folder)
portler logs [service...] [--follow] [--tail <n>]  # detached logs, `proxy` included; pod logs for up k8s (--follow follows local logs across restarts)
portler env [service]                     # resolved env as started (mode, --prod)
portler run [task]                        # list/run a "tasks:" entry with its service's env; a task without a service needs --prod for the prod env
portler run <service> -- <command>        # run any command on host with that service's env (as it was last started: mode, --prod, --image pin)
portler x [--service <s>] -- <command>    # run any command with only the runtime: tools first on PATH, in the current folder (exec; no env)
portler ports                             # this project's assigned ports, also while nothing runs (use ps for what runs)
portler restart [docker] [service...]     # restart local/Docker detached, keeping ports and launch flags
portler down [docker|k8s] [service...]    # stop services and release ports
portler down -a [--yes]                   # list what runs in every project; --yes stops it all (only when the user asks)
portler setup [docker] [service...]       # run setup steps without starting services
portler clean [--ports|--global]          # remove .portler/ state and release ports; --global stops what deleted projects left running
portler volumes list|fork|remove|prune    # manage "@name" Docker volumes
portler volumes -a [--json]               # every Portler volume on this machine: project, folder, size, used by running/stopped/no container
portler compose render [--prod] [--release deploy.json]  # render plain Docker Compose YAML
portler k8s render [--prod] [--release deploy.json]      # render k8s YAML (pure stdout with --prod/--release)
portler check                             # advisories for runtime: versions, end-of-life dates
portler lock [--upgrade|--check]          # pin runtime: versions and downloads in portler.lock
portler update [--check|--force]          # update the standalone binary (npm, npx, checkout: prints the command)
portler help <command>                    # one command's flags, examples and notes (also portler <command> --help)
```

## Working in a checkout

- **Start detached:** use `portler up -d` (foreground blocks and stops the stack on exit). A foreground `up` started by an agent ends with the agent's turn; `up -d` keeps the stack running after it. Ctrl-C/SIGTERM during startup rolls back only what that invocation started.
- **Never hardcode ports:** read them from `portler ps`, `portler env <service>`, or `PORTLER_*`. In scripts, parse `--json` (`ps`, `ps -a`, `ports`, `env`, `check`, `update --check`, `volumes [list] [-a]`), not the tables: `portler ports --json | jq -r '.services[] | select(.name=="api") | .url'`. Exit code 2 means a wrong command line; `check` exits 1 for a finding and 3 when a lookup failed; `ps` and `logs` exit 3 when the cluster `up k8s` deployed to cannot be asked (the output may be incomplete).
- **Don't start over running services:** `up` (including `up k8s`) refuses running services, surviving process groups (`running (group)`), and dead-supervisor/unverifiable containers (`env` preserves their port assignments). Never delete PID entries or start a duplicate; use `portler restart <service>` to apply changes (for k8s, `down k8s` then `up k8s -d`).
- **Debug failures:** check `portler ps` (`dead (stale)` = exited, `unknown (cluster unreachable)` = kubectl cannot reach the cluster), inspect `portler logs <service>`, fix, and restart (`portler restart` for local/Docker; `down k8s` + `up k8s -d` for k8s).
- **Stop only what you started:** check `portler ps` first; stop only yours with `portler down [k8s] <service...>`. Use bare `portler down` only when nothing was running before you (`down <service>` warns on running dependents).
- **No `--force` without asking:** never pass `--force` to `down`, `clean`, or `volumes fork`/`remove` unless the user asks (`down --force` can signal unverifiable processes; `clean --force` stops running services; `volumes fork --force` risks corrupt DB copies). Plain `clean` refuses running or unverifiable services. `clean --global` stops the services of every project whose folder is gone: run it only when the user asks.
- **Container engine:** Portler runs `docker`; `PORTLER_CONTAINER_ENGINE=podman` makes it run Podman, and `PORTLER_SELINUX_RELABEL=1` adds `:z` to project bind mounts on SELinux hosts. Use what the user's shell already sets; don't switch engines between `up` and `down`. Portler docs: `guide/container-engines`.
- **Kubernetes context:** `env` and `down k8s` target the context `up k8s` deployed to — use the same `KUBECONFIG`. `up k8s` refuses another context while Deployments remain (`down k8s` first). Portler docs: `guide/kubernetes`.
- **Share with other machines:** only when the user asks, `portler up -d --share tailscale` (also `tailscale-dns`, an IP of this machine) listens on the Tailscale address too; printed URLs then work from the tailnet. `${svc.url}` becomes the shared URL; use `${svc.local_url}` or `${svc.address}` between services. `share: false` keeps a service local; built-in database presets stay local unless they set `share: true`. `restart` keeps the share until `down`. Portler docs: `guide/sharing`.
- **State:** `.portler/` holds runtime state. Portler writes a `.portler/.gitignore` that ignores it; adding `.portler/` to the project `.gitignore` as well covers teammates on Portler 0.6 or older.

## portler.yml essentials

- **Per-service keys:** `command`+`cwd` or `image`/`build`, `port`, `transport` (`tcp` default, `udp`, `tcp+udp`), `port_env`, `env`, `depends_on`, `healthcheck` (`tcp`/`http`/`command`), `volumes` (`@name:` = managed), `setup`.
- **Top-level keys:** `min_portler_version: 0.7.0` (an older Portler refuses the project and says to update; 0.5 and older ignore it), `use_env: .env` (missing fails dev `up`, allowed with `--prod`), `setup`, `proxy:` (`port: auto`, `routes: {/api: backend, /: frontend}`, longest prefix), `prod` overrides, `tasks:` (`{name: cmd}` or `{run, service, description}`, refs resolve). Reserved service names: `docker`, `k8s`, `self`, `env` (and `proxy` when `proxy:` exists). An unknown key is an error at every level (top level, service, nested blocks such as `healthcheck`/`docker`/`k8s`/`proxy`, preset files); use `x-<anything>` keys for notes (not inside `prod`, `setup` steps, `tasks` or env entries).
- **Runtimes (`runtime:`):** `node@24`, `node@lts`, `[node@24, go@1.27]`; tools: node, go, python, java (`java@21` = Temurin, `java@corretto-21` for another vendor), maven and gradle (`[java@21, maven@3]`, `[java@21, gradle@9]`; without `java` they use the shell's Java, and a generated image needs the `java` entry; a project with `mvnw`/`gradlew` should list only `java` and use its wrapper), rust, ruby, bun, deno, dotnet, zig, erlang, elixir (list `erlang` with it), swift (Linux with glibc only; the build for the distribution, `PORTLER_SWIFT_PLATFORM` to choose; not in generated images), and any `github:owner/repo@2`, `gitlab:group/project@1` or `forgejo:owner/repo@1` that publishes release files per machine (picked by name, checked by the forge's digest or the release's checksum file), or `mise:<tool>@<version>` for any tool mise installs (`mise:jq@1.7`, `mise:aqua:cli/cli@2`; Portler runs its own checked mise, which reads no mise config; only PATH is set; not in generated images), top-level and per service (a service's entry replaces the top-level one for that tool). Portler downloads and checks them itself and puts them first on `PATH` for commands, setup steps and tasks, so run tools through `portler x -- <command>` (only the tools; `--service <name>` for a service's entries; works from a subfolder up to the git checkout root) or `portler run <service> -- <command>` (with the service's env), not the shell's own versions. With a committed `portler.lock` (written only by `portler lock`), every command runs exactly the locked version and download and fails on an entry the lock lacks; after changing `runtime:`, run `portler lock`. Other tools (pnpm, …) go in setup steps. In `up docker`/`up k8s`, a service with `runtime` + `command` and no Docker config gets a built image, and its setup steps run in that build (no env, no other services, as user 10001, not root). `volumes:` or `env:` without an image keep that built image; on Linux a bind mount must be writable for uid 10001 (prefer `@name` volumes). Portler docs: `guide/runtimes`.
- **Proxies and mirrors:** downloads read `HTTPS_PROXY`/`NO_PROXY`, trust the system CA store plus `PORTLER_CA_CERTS`, and send upstream URLs to a mirror (JFrog Artifactory, Nexus) by rules in mise's `url_replacements` format: `mirrors: urls:` in the user's `~/.portler/config.yml` (or `PORTLER_CONFIG`), or `PORTLER_URL_REPLACEMENTS`. Logins, CA files and the proxy go there too (`logins:`, `ca_certs:`, `proxy:`), or in `~/.netrc` or env. None of it goes in `portler.yml`, on purpose: it is about the machine's network, not the app, and a `mirrors:` key there is an error. Generated image builds get the same as build args and BuildKit secrets. `mirrors: images:` in the user config (`"docker.io/": "artifactory.corp.example/docker-remote/"`) or `PORTLER_IMAGE_REPLACEMENTS` sends pulled images (image services, presets, a generated image's base) to a registry mirror, with Docker's own login; a mirror rule for `http://deb.debian.org/debian/` points a generated image's apt at a Debian mirror. Portler docs: `guide/mirrors`.
- **Presets (`use:`):** `postgres@18`, `mysql@8.4`, `redis@8` (built-ins and local presets with `versions:` require a version matching existing volume data), or an unversioned local preset file; service keys win, `env`/`exports` merge. Read `${db.database_url}` / `${cache.redis_url}` instead of copying URLs into `docker.env`/`k8s.env`. Portler docs: `guide/databases`.
- **Env mappings:** `{ default: x }` (shell/`.env` wins), `required: true|prod`, `secret: true` (hidden by `portler env`), `description`, `generate: true` (a random secret Portler generates once in development and a deployment such as Cloudler supplies under `--prod`; use it for session or signing secrets the app only needs to be random). On missing required keys, ask the user or set them in `use_env` — never invent values. Portler docs: `reference/configuration`.
- **Setup steps (local/Docker only; `up k8s` ignores setup):** run before start; plain steps run once per checkout/mode/volume-set (and rerun on command change or recreated volume). Modifiers: `if_missing`, `watch`, `always: true`. `portler setup` / `up --setup` rerun plain steps; `up --no-setup` skips all setup. Exception: steps built into an image from `runtime:` run in every such build, in k8s mode and with `--no-setup` too. Keep steps idempotent. Portler docs: `guide/setup-and-production`.
- **No services:** a `portler.yml` without `services:` is fine when it has `tasks:`, a top-level `runtime:` or `setup:`. `run`, `exec`, `setup`, `env`, `lock` and `check` work with it; `up`, `ports`, `logs` and the renders say the file has no services.
- **Proxy behind a TLS edge:** keep root `host: 127.0.0.1`; set `proxy.host: 0.0.0.0` only for a remote edge (bind only, not advertised URLs). Set `proxy.allowed_hosts` and exact-IP `proxy.trusted_proxies` (no CIDRs/wildcards/hostnames, default `[]`, no implicit loopback trust); the edge must strip/overwrite caller forwarding headers.
- **Proxy security:** Portler does no TLS or auth — restrict proxy access, let backends trust forwarding metadata only from Portler, and check `portler ports` for the assigned port. Full header/trust policy: Portler docs `guide/proxy`.

## Database volumes: prefer isolated forks

Check `guide/volumes` for the installed version. Portler 0.6 shares dev `@` volumes across linked Git worktrees. On versions supporting `worktrees.volumes`, check its value before writing data.

- `fork` (default): in linked Git worktrees and Workler clones, `up` copies missing volumes from the **same set** in the source checkout, briefly pausing containers using them. Volumes missing there too start empty.
- `empty`: new volumes start empty.
- `share`: Git worktrees use the main checkout's volumes. Before setup, `up` refuses volumes another checkout is using. `volumes remove` refuses in the worktree. Workler clones start empty.

With `--prod` and top-level `name:`, **all checkouts and clones share production volumes**. Pass `--prod` to `up` and `volumes list|fork|remove`. Omit it for `down`.

After removing a checkout, preview leftover dev volumes with `portler volumes prune` from the main checkout. Use `--yes` only if all listed volumes are yours to delete.

- **Volume sets:** `--volume-set` or `PORTLER_VOLUME_SET` selects a set for all `@` volumes. Stop the stack before switching. Verify with `portler volumes list`.
- **Manual forks:** to copy between sets, fork each needed volume to a new target. Keep baselines untouched. Reuse scenarios by recording seed steps and schema versions, then forking per experiment. Use synthetic or approved sanitized data. Never share writable sets across agents.
- **Stop writers before manual forks:** coordinate with other checkouts. `volumes fork` copies raw files and refuses running mounts. Never force it. If writers can't stop, use native database backup and restore.
- **Tools that create volumes:** read `portler volumes list --json` (`prefix`, `owner` = the `portler.project` label value, `volumeSet`, each volume's `name`/`fullName`/`exists`/`usedBy`). Create new volumes in a new set with labels `portler.project=<owner>`, `portler.volume=<name>` and `portler.volume-set=<set>`, or Portler refuses to mount them.
- **Cleanup:** isolate bind mounts, unmanaged volumes, k8s PVCs and external databases separately. Verify which database the app targets. Stop only what you started. Remove only your disposable forks (`portler volumes remove <vol>--<set>`). Preserve baselines, templates and user data.

```bash
# Unset PORTLER_VOLUME_SET here; bare source names follow the active set
portler volumes list
portler volumes fork postgres-data baseline                  # once, with writers stopped
portler volumes fork postgres-data--baseline work-issue-123  # per task (or fork a scenario template)
portler up -d --volume-set work-issue-123
portler down                                                 # only if bare up above succeeded; else down <service...>
```

Portler docs: `guide/volumes`, `guide/databases`, `guide/setup-and-production`.

## Documentation

Read docs for the **installed** version (`portler --version`), not memory — `portler.yml` can still change before 1.0.

- **Version-pinned Markdown:** `https://raw.githubusercontent.com/YJJosh/Portler/v<version>/docs/<page>.md` (or `git clone --depth 1 --branch v<version> https://github.com/YJJosh/Portler`).
- **Latest site:** https://yjjosh.github.io/Portler/ (`guide/proxy` → `docs/guide/proxy.md`, `reference/cli/` → `docs/reference/cli/index.md`).
- **Pages:** `guide/` (`getting-started`, `services`, `ports`, `dependencies`, `setup-and-production`, `runtimes`, `mirrors`, `docker`, `volumes`, `databases`, `proxy`, `sharing`, `kubernetes`); `reference/` (`configuration`, `environment`, `generated-files`, `cli/<command>`).
- A 404 at your tag or a rejected flag means it is not in your version. Follow your tag's docs over this file, and ask the user before upgrading Portler.
