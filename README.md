# Portler

Portler runs a project's services on free ports, locally, in Docker, or in Kubernetes. It reads `portler.yml`, installs configured runtimes, resolves service URLs and environment variables, and starts services in dependency order.

[Documentation](https://yjjosh.github.io/Portler/) · [Getting started](https://yjjosh.github.io/Portler/guide/getting-started) · [CLI reference](https://yjjosh.github.io/Portler/reference/cli/) · [Configuration reference](https://yjjosh.github.io/Portler/reference/configuration)

> **Note:** Before 1.0, the `portler.yml` format can still change in breaking ways. Check the [release notes](https://github.com/YJJosh/Portler/releases) when you upgrade.

## Install

Standalone binary (no Node.js needed; Linux x64/arm64 with glibc, macOS):

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/YJJosh/Portler/releases/latest/download/install.sh | sh
```

Or with npm (Node.js 22.6 or newer):

```sh
npm install -g portler
```

Portler runs on **Linux**, **macOS**, and **WSL2** on Windows; native Windows is unsupported because process teardown relies on POSIX process groups. Docker and Kubernetes tools are only needed for those modes. See [Install](https://yjjosh.github.io/Portler/guide/install) for version pinning, manual downloads, and checksums.

## Quick start

Generate a starter config and adapt it to your project:

```sh
portler init
```

A `portler.yml` for a web app with a database:

```yaml
runtime: node@24                    # installs Node 24; also builds Docker images

proxy:
  routes:
    /api: backend                   # one URL for the whole stack, no CORS issues
    /: frontend

services:
  postgres:
    use: postgres@18                # preset: image, port, @postgres-data volume, check

  backend:
    cwd: backend
    command: npm run dev
    setup:
      - run: npm install
        if_missing: node_modules    # runs while node_modules is absent
      - run: npm run codegen
        watch: [api.yaml]           # runs again when api.yaml changes
    port: 4000
    port_env: PORT
    depends_on: [postgres]
    healthcheck:
      url: http://localhost:${self.port}/health
    env:
      DATABASE_URL: ${postgres.database_url}
    prod:
      command: npm start            # overrides command and env under --prod
      env:
        NODE_ENV: production

  frontend:
    cwd: frontend
    command: npm run dev
    setup:
      - run: npm install
        if_missing: node_modules
    port: 3000
    port_env: PORT
    depends_on: [backend]

tasks:
  psql: docker exec -it ${postgres.container} psql -U postgres app
  migrate: { run: npm run db:migrate, service: backend }
```

Start and manage the stack:

```sh
portler up                          # start everything in the foreground
portler up -d                       # start in the background
portler ps                          # show running services
portler logs backend --follow       # stream logs
portler run migrate                 # run a task with backend's env
portler down                        # stop services and release ports

portler up docker -d                # the same stack, every service in a container
portler up k8s -d                   # the same stack in a local Kubernetes cluster
portler up --prod -d                # with the prod: overrides
```

`portler up` prints the assigned ports and project URL:

```text
SERVICE   PORT   URL
--------  -----  ----------------------
postgres  51234  http://localhost:51234
backend   51235  http://localhost:51235
frontend  51236  http://localhost:51236
proxy     51237  http://localhost:51237
[portler] project url: http://localhost:51237
```

On `portler up`:

- Portler installs Node 24 if missing and puts it first on `PATH` for `setup`, `command`, and `tasks`.
- Every service gets a free host port passed via `port_env`, so multiple projects and checkouts run side by side.
- Postgres runs in Docker with the managed `@postgres-data` volume. `${postgres.database_url}` resolves to its assigned port locally, or `postgres:5432` inside containers under `portler up docker`.
- `npm install` runs while `node_modules` is absent; `npm run codegen` runs again when `api.yaml` changes.
- `backend` starts after Postgres passes its healthcheck, and `frontend` after `backend`'s HTTP check passes.
- The proxy serves the stack on one `project url`, forwarding `/api` to `backend` (path unchanged) and `/` to `frontend`, including WebSockets.

## What else it does

### Services, ports, and commands

- **[Automatic ports](https://yjjosh.github.io/Portler/guide/ports)** — assigns free TCP and UDP ports per checkout so projects and branches do not collide.
- **[References and exports](https://yjjosh.github.io/Portler/guide/services)** — resolves `service.url`, `${service.address}`, custom `exports`, `.env` files, and generated dev secrets.
- **[Dependencies and healthchecks](https://yjjosh.github.io/Portler/guide/dependencies)** — starts services in `depends_on` order and waits for TCP, HTTP, or command checks.
- **[Setup steps](https://yjjosh.github.io/Portler/guide/setup-and-production)** — runs install, codegen, and build steps once per checkout, `if_missing`, `watch`, or `always`.
- **[Tasks (`portler run`)](https://yjjosh.github.io/Portler/reference/cli/run)** — runs named `tasks:` or ad-hoc commands (`portler run backend -- ...`) with a service's env and `cwd`.
- **[Project tools (`portler x`)](https://yjjosh.github.io/Portler/reference/cli/exec)** — `portler exec` (`portler x`) runs any command in the current folder with `runtime:` tools first on `PATH`.

### Runtimes and data

- **[Runtimes](https://yjjosh.github.io/Portler/guide/runtimes)** — downloads and checks Node.js, Go, Python, Java, Maven, Gradle, Rust, Ruby, Bun, Deno, .NET, Zig, Erlang, Elixir, Swift, forge releases (`github:`, `gitlab:`, `forgejo:`), and `mise:` tools.
- **[Locking and checks](https://yjjosh.github.io/Portler/reference/cli/lock)** — `portler lock` pins downloads and checksums in `portler.lock`; [`portler check`](https://yjjosh.github.io/Portler/reference/cli/check) looks up OSV.dev advisories and end-of-life dates.
- **[Database presets](https://yjjosh.github.io/Portler/guide/databases)** — built-in `postgres@18`, `mysql@8.4`, and `redis@8`, or a preset YAML file of your own via `use:`.
- **[Managed `@` volumes and volume sets](https://yjjosh.github.io/Portler/guide/volumes)** — project-scoped Docker volumes copied per git worktree by default (`worktrees.volumes`), forkable with `portler volumes fork-set` and selected with `--volume-set`.

### Networking, modes, and production

- **[Reverse proxy](https://yjjosh.github.io/Portler/guide/proxy)** — serves the stack behind one URL with WebSockets, `allowed_hosts`, and `trusted_proxies` for a TLS edge.
- **[Network sharing](https://yjjosh.github.io/Portler/guide/sharing)** — `portler up --share tailscale` (or `tailscale-dns` or a local IP) exposes ports to other devices while keeping preset databases local.
- **[Docker and Kubernetes modes](https://yjjosh.github.io/Portler/guide/docker)** — run the same `portler.yml` with `portler up`, `portler up docker`, or [`portler up k8s`](https://yjjosh.github.io/Portler/guide/kubernetes) (local clusters only).
- **[Podman and SELinux](https://yjjosh.github.io/Portler/guide/container-engines)** — use Podman via `PORTLER_CONTAINER_ENGINE=podman` and enable bind-mount relabeling with `PORTLER_SELINUX_RELABEL=1`.
- **[Production mode](https://yjjosh.github.io/Portler/guide/setup-and-production)** — `--prod` applies `prod:` overrides and required keys; [`portler start`](https://yjjosh.github.io/Portler/reference/cli/start) runs one service for a container or PaaS.
- **[Compose and Kubernetes render](https://yjjosh.github.io/Portler/reference/cli/compose-render)** — `portler compose render` and [`portler k8s render`](https://yjjosh.github.io/Portler/reference/cli/k8s-render) generate deployment manifests from `portler.yml` or a release manifest.

### Multi-project, UI, and automation

- **[Interactive terminal app](https://yjjosh.github.io/Portler/guide/interactive)** — `portler -i` (and `portler up -i`) opens a separate terminal app to pick projects, services, volume sets, and sharing, and inspect volumes.
- **[All projects on this machine](https://yjjosh.github.io/Portler/reference/cli/ps#all-projects-ps-all)** — `portler ps --all`, [`down --all`](https://yjjosh.github.io/Portler/reference/cli/down#every-project-down-all), and [`volumes --all`](https://yjjosh.github.io/Portler/reference/cli/volumes#volumes-all) inspect or stop every known project from any folder.
- **[CI](https://yjjosh.github.io/Portler/guide/ci)** — run the same `portler.yml`, `portler lock --check`, and `portler check` in CI jobs.
- **[Agent skill](https://yjjosh.github.io/Portler/guide/agent-skill)** — install `SKILL.md` for coding agents with `npx skills add YJJosh/Portler`.

### Machine network settings

Outgoing HTTP proxies, download or registry mirrors, logins, and company CA certificates belong to the machine, not to `portler.yml`. Configure them with environment variables or `~/.portler/config.yml` ([Proxies and mirrors](https://yjjosh.github.io/Portler/guide/mirrors)):

```yaml
# ~/.portler/config.yml
mirrors:
  urls:
    "https://nodejs.org/dist/": "https://mirror.example/node/"
  images:
    "docker.io/": "mirror.example/docker/"
ca_certs: [~/certs/company-root.pem]
proxy:
  https: http://proxy.example:3128
  no_proxy: [internal.example, 10.0.0.0/8]
```

Machine admins can set defaults or lock `mirrors` and `proxy` (and disable self-updates) in `/etc/portler/policy.yml` (on macOS `/Library/Application Support/Portler/policy.yml`); run [`portler policy`](https://yjjosh.github.io/Portler/reference/cli/policy) to inspect what applies ([Admin policy](https://yjjosh.github.io/Portler/guide/admin-policy)).

## Security

Portler verifies resource ownership before stopping processes or removing managed resources, and sends no telemetry. [Network access](https://yjjosh.github.io/Portler/reference/network) lists every host it contacts; report vulnerabilities as [SECURITY.md](SECURITY.md) explains.

## License

[MIT](LICENSE)
