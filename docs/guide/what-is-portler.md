# What is Portler?

Portler is a process runner for multi-service projects — like a small `docker compose`, but with **automatic port assignment**. It starts your stack for development; the same `portler.yml` also describes how the app runs in production.

It reads a `portler.yml` file, assigns free localhost ports to your services, resolves service references like `backend.url` in environment values, and starts each service with the right environment variables.

## The problem

Local multi-service development usually means hardcoded ports:

- Two projects both want port `3000`, so you can only run one at a time.
- A colleague's `.env` assumes port `5432` is free, but you already have a Postgres running.
- You open a second git worktree of the same repository and everything collides with the first one.
- Every service needs to know every other service's address, so URLs are copy-pasted across `.env` files and break the moment a port changes.

## The idea

Declare your services once, without committing to specific ports:

```yaml
services:
  backend:
    command: npm run dev
    port: 4000
    port_env: PORT

  frontend:
    command: npm run dev
    port: 3000
    port_env: PORT
    env:
      VITE_API_URL: backend.url
```

When you run `portler up`, Portler:

1. **Assigns a free port** to every service (from a configurable range, `51000`–`59999` by default). The declared `port` marks the service as needing one (and sets the container port in Docker and Kubernetes); Portler only tries it first when [`prefer_declared_port: true`](/guide/ports#preferring-the-declared-port) is set.
2. **Resolves references** — `backend.url` becomes `http://localhost:51235`, `${postgres.port}` becomes the assigned Postgres port.
3. **Injects environment variables** — each service receives its own port via `port_env` (e.g. `PORT=51236`) plus generated `PORTLER_*` variables describing every service in the stack.
4. **Starts services in dependency order**, waiting for each dependency to become ready (TCP, HTTP, or command healthchecks) before starting its dependents.

Because nothing is hardcoded, any number of projects — or git worktrees of the same project — run side by side without stepping on each other.

## One config, three run modes

The same `portler.yml` can run your stack three ways:

| Mode | Command | What runs where |
| --- | --- | --- |
| Local | `portler up` | Services run as local processes; services with Docker config (e.g. `image:`) run in Docker |
| Docker | `portler up docker` | Everything with Docker config runs in containers on a shared project network |
| Kubernetes | `portler up k8s` | Everything runs in a local cluster (kind, minikube, Docker Desktop), port-forwarded back to localhost |

In every mode, the generated URLs and environment variables keep working the same way, so your app code never has to care.

## Development and production

The same file also describes production. `--prod` applies the `prod:` overrides (production commands, setup steps and env), and the deployment's own environment wins over the file:

- **On a platform** with a build command and a start command, run `portler setup --prod` as the build step and `portler start <service> --prod` as the start command. The platform's `PORT` and secrets apply.
- **On a server with Docker**, [render a Compose file](/guide/docker#rendering-docker-compose), or let [systemd](/guide/setup-and-production#keep-it-running-with-systemd) run `portler up docker --prod`. `--image` with a digest reference (`api=ghcr.io/org/api@sha256:…`) runs the exact images CI built instead of building on the host. A tag is not enough: Docker reuses a cached copy of it without checking the registry.

See [Setup & production](/guide/setup-and-production) and [Docker](/guide/docker) for the details.

## Where Portler fits

Today Portler is mostly for development. It can run a production app on one server, but it does not start services again after a crash or a reboot. Use Docker Compose, systemd or Cloudler for that: Portler starts the app the right way, and they keep it alive.

| Where | How |
| --- | --- |
| Developer machine | `portler up`, in as many checkouts side by side as you like |
| CI runner | The same `portler up`, see [CI](/guide/ci) |
| Server with Docker Compose | [`portler compose render --prod`](/reference/cli/compose-render) writes the Compose file; Docker starts the containers again. The file publishes no host ports and runs no Portler proxy: add `ports:` or your own reverse proxy in a second Compose file |
| Server with systemd | A unit that runs `portler up docker --prod` or `portler start <service> --prod`, see [Keep it running with systemd](/guide/setup-and-production#keep-it-running-with-systemd) |
| Platform with a start command | `portler start <service> --prod` |

Know these limits before you go to production:

- **Restarts have a short gap.** `restart` stops a service and then starts its replacement; there are no rolling updates.
- **Nothing comes back by itself.** `up` does not restart a service that crashed, or any service after a reboot, also not with `--prod` or `-d`.
- **One machine per project.** Portler does not spread services over several servers.
- **Kubernetes mode is for local clusters** (kind, k3d, minikube, Docker Desktop and the like). It refuses a context or API address it does not recognize as local, unless you allow it by its exact name (`PORTLER_ALLOW_K8S_CONTEXT` for the context, `PORTLER_ALLOW_K8S_ENDPOINT` for the API server URL). For a production cluster, [render plain manifests](/guide/kubernetes#rendering-production-release-manifests) from the same `portler.yml` and apply them with your own tools.

## Requirements

- Linux or macOS. The [standalone binary](/guide/install) brings its own Node.js (on Linux it needs glibc 2.28+ and libstdc++); the npm package needs Node.js `>= 22.6`
- Docker — only if you use Docker services
- `kubectl` and a local cluster (kind, minikube, or Docker Desktop Kubernetes) — only if you use Kubernetes mode

The CLI is written in TypeScript and runs directly on modern Node.js type stripping. The standalone binary carries its own Node.js.

## Next steps

- [Getting started](/guide/getting-started) — install Portler and run your first stack.
- [Services & environment](/guide/services) — how services, env values, and references work.
- [portler.yml reference](/reference/configuration) — every configuration option.
