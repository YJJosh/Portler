<p align="center">
  <img src="https://raw.githubusercontent.com/YJJosh/Portler/main/docs/public/logo.svg" alt="Portler logo" width="96" height="96">
</p>

<h1 align="center">Portler</h1>

<p align="center">Runs all services of a project on free ports: locally, in Docker or in Kubernetes.</p>

<p align="center">
  <a href="https://yjjosh.github.io/Portler/">Documentation</a> ·
  <a href="https://yjjosh.github.io/Portler/guide/getting-started">Getting started</a> ·
  <a href="https://yjjosh.github.io/Portler/reference/cli/">CLI reference</a> ·
  <a href="https://yjjosh.github.io/Portler/reference/configuration">Configuration reference</a>
</p>

![Two checkouts of one project run at the same time, each on its own free ports](https://raw.githubusercontent.com/YJJosh/Portler/main/docs/public/demo.gif)

One `portler.yml` describes your services. Portler gives each one a free port, fills in URLs and environment variables, installs the tools you name (such as Node.js) and starts everything in the right order. Two projects, or two checkouts of one project, never fight over a port.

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

On Windows, use WSL2. You need Docker or Kubernetes tools only for services that run there. [Install](https://yjjosh.github.io/Portler/guide/install) covers fixed versions, manual downloads and checksums.

## Quick start

`portler init` looks at your project and writes its `portler.yml`. A web app with a database looks like this:

```yaml
runtime: node@24                    # installs Node 24

proxy:
  routes:
    /api: backend                   # one URL for the whole stack
    /: frontend

services:
  postgres:
    use: postgres@18                # preset: image, port, data volume, healthcheck

  backend:
    cwd: backend
    command: npm run dev
    port: 4000
    port_env: PORT                  # gets its free port in $PORT
    depends_on: [postgres]
    env:
      DATABASE_URL: ${postgres.database_url}

  frontend:
    cwd: frontend
    command: npm run dev
    port: 3000
    port_env: PORT
    depends_on: [backend]
```

Start and stop it:

```sh
portler up -d                       # start in the background
portler ps                          # services, ports and URLs
portler logs backend --follow       # stream logs
portler down                        # stop and free the ports
```

`portler up` prints the ports and one project URL:

```text
SERVICE   PORT   URL
--------  -----  ----------------------
postgres  51234  http://localhost:51234
backend   51235  http://localhost:51235
frontend  51236  http://localhost:51236
proxy     51237  http://localhost:51237
[portler] project url: http://localhost:51237
```

[Getting started](https://yjjosh.github.io/Portler/guide/getting-started) explains each step and has a [complete example](https://yjjosh.github.io/Portler/guide/getting-started#a-complete-example) with setup steps, tasks and production settings.

## What it does

| | |
| --- | --- |
| **[Ports](https://yjjosh.github.io/Portler/guide/ports)** | Free TCP and UDP ports for each checkout |
| **[Services and env](https://yjjosh.github.io/Portler/guide/services)** | References such as `backend.url`, `.env` files, exports, generated dev secrets |
| **[Start order](https://yjjosh.github.io/Portler/guide/dependencies)** | `depends_on` with TCP, HTTP or command healthchecks |
| **[Setup steps](https://yjjosh.github.io/Portler/guide/setup-and-production)** | Install, codegen and build steps: once, `if_missing`, `watch` or `always` |
| **[Tasks](https://yjjosh.github.io/Portler/reference/cli/run)** | `portler run` runs a command with a service's env; [`portler x`](https://yjjosh.github.io/Portler/reference/cli/exec) runs one with the project's tools |
| **[Runtimes](https://yjjosh.github.io/Portler/guide/runtimes)** | Node.js, Go, Python, Java, Rust and more, downloaded and checked; pinned by [`portler lock`](https://yjjosh.github.io/Portler/reference/cli/lock), checked for advisories by [`portler check`](https://yjjosh.github.io/Portler/reference/cli/check) |
| **[Databases](https://yjjosh.github.io/Portler/guide/databases)** | Presets for `postgres@18`, `mysql@8.4` and `redis@8`, or your own |
| **[Volumes](https://yjjosh.github.io/Portler/guide/volumes)** | Data volumes copied for each git worktree, with sets you can fork and switch |
| **[Proxy](https://yjjosh.github.io/Portler/guide/proxy)** | One URL for the whole stack, with WebSockets |
| **[Sharing](https://yjjosh.github.io/Portler/guide/sharing)** | `portler up --share tailscale` opens the stack to your other devices |
| **[Docker](https://yjjosh.github.io/Portler/guide/docker) and [Kubernetes](https://yjjosh.github.io/Portler/guide/kubernetes)** | `portler up docker` and `portler up k8s` (local clusters) run the same file; [Podman and SELinux](https://yjjosh.github.io/Portler/guide/container-engines) work too |
| **[Production](https://yjjosh.github.io/Portler/guide/setup-and-production)** | Mostly for development today: it does not restart services after a crash or a reboot, so let Docker Compose, systemd or Cloudler do that. `--prod` overrides, [`portler start`](https://yjjosh.github.io/Portler/reference/cli/start) for a container or PaaS, rendered [Compose](https://yjjosh.github.io/Portler/reference/cli/compose-render) and [Kubernetes](https://yjjosh.github.io/Portler/reference/cli/k8s-render) files |
| **[All projects](https://yjjosh.github.io/Portler/reference/cli/ps#all-projects-ps-all)** | `portler ps --all` lists every project on the machine; [`down --all`](https://yjjosh.github.io/Portler/reference/cli/down#every-project-down-all) can stop them, [`volumes --all`](https://yjjosh.github.io/Portler/reference/cli/volumes#volumes-all) lists their data |
| **[Terminal app](https://yjjosh.github.io/Portler/guide/interactive)** | `portler -i` to pick projects, services and volume sets |
| **[CI](https://yjjosh.github.io/Portler/guide/ci)** | The same `portler.yml` in CI jobs |
| **[Coding agents](https://yjjosh.github.io/Portler/guide/agent-skill)** | `npx skills add YJJosh/Portler` installs the skill |
| **[Proxies and mirrors](https://yjjosh.github.io/Portler/guide/mirrors)** | HTTP proxies, mirrors, logins and own CAs in `~/.portler/config.yml`; an [admin policy](https://yjjosh.github.io/Portler/guide/admin-policy) for the whole machine |

## Security

Portler checks that a process, container or volume is its own before it stops or removes it, and sends no telemetry. [Network access](https://yjjosh.github.io/Portler/reference/network) lists every host it contacts. [SECURITY.md](https://github.com/YJJosh/Portler/blob/main/SECURITY.md) says how to report a vulnerability.

## License

[MIT](LICENSE)
