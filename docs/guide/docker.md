# Docker services

Services can run in Docker instead of as local processes. A service becomes a Docker service when it has `image`, `build`, `dockerfile`, `volumes`, or `type: docker`. With only `volumes` or `type: docker`, it also needs an image: add `image` or `build`, or a [`runtime:`](/guide/runtimes) so Portler builds one.

## Image services

```yaml
services:
  redis:
    image: redis:7-alpine
    port: 6379
```

## Built services

Similar to Docker Compose — `dockerfile` is resolved relative to `context`:

```yaml
services:
  api:
    build:
      context: .
      dockerfile: apps/api/Dockerfile
    port: 4000
    port_env: PORT
```

`build:` also accepts a plain string (the context directory), plus `target:` for multi-stage builds and `args:` for build arguments:

```yaml
build:
  context: .
  dockerfile: apps/api/Dockerfile
  target: dev
  args:
    NODE_VERSION: 22
```

Build arg values reach `docker build` through its environment, not its command line, so other users on the machine can't read them with `ps`. They still end up in the image's history: don't put a real secret in one.

A top-level `dockerfile:` on the service (without `build:`) is shorthand for `build: { context: ., dockerfile: ... }`.

## Ports in Docker services

For Docker services, `port:` is the **internal container port**. Portler maps a dynamically assigned host port to it, so from the outside the service behaves exactly like a local one: references (`api.url`, `${api.port}`) and `PORTLER_*` variables use the assigned host port. Inside the container, `port_env` receives the internal container port. A service with `transport: udp` or `tcp+udp` is published for those protocols; see [UDP ports](/guide/ports#udp-ports).

## Environment

You can use either `env:` or the Docker-Compose-style `environment:` for environment variables — mapping or `KEY=value` list form. Portler forwards exactly the variables it composed (env files, config env, generated values, `port_env`) into the container; your shell's unrelated variables don't leak in. An inherited `PORTLER_*` prefix does not make a host variable explicit, so host paths, Kubernetes safety overrides, arbitrary Portler secrets, and Portler's internal package-manager defaults stay outside the container. Generated `PORTLER_*` values and keys you deliberately declare are still forwarded.

### Names the docker command reads itself

A container may need its own `PATH`, `HOME` or `DOCKER_HOST`. The `docker` command that starts the container reads variables of those names too: with the container's `HOME` it would lose your registry login, with the container's `DOCKER_HOST` it would talk to another daemon. So for these names the container gets the value from `portler.yml`, and everything on your machine keeps the value your shell or a [`use_env`](/reference/configuration) file gives it (or none):

- `PATH`, `HOME`, `TMPDIR`, `SSH_AUTH_SOCK`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REGISTRY_AUTH_FILE`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `LD_AUDIT`
- the proxy variables `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`, also in lower case
- Docker's own: `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, `DOCKER_CERT_PATH`, `DOCKER_API_VERSION`, `DOCKER_AUTH_CONFIG`, `DOCKER_BUILDKIT`, `DOCKER_DEFAULT_PLATFORM`, `DOCKER_CUSTOM_HEADERS`, `DOCKER_HIDE_LEGACY_COMMANDS`, and every name that starts with `DOCKER_TLS`, `DOCKER_CONTENT_TRUST`, `DOCKER_CLI_`, `BUILDKIT_` or `BUILDX_`
- Podman's own: `CONTAINER_HOST`, `CONTAINER_CONNECTION`, `CONTAINER_SSHKEY`, `CONTAINER_PASSPHRASE`, and every name that starts with `CONTAINER_TLS_`, `CONTAINERS_`, `PODMAN_` or `BUILDAH_`
- every name that starts with `XDG_` or `DYLD_`

Other names that only look alike, such as `DOCKER_USERNAME` or `CONTAINER_NAME`, are ordinary keys.

| Who reads the variable | Gets |
| --- | --- |
| The container | The value Portler composed for it, as before |
| The `docker` command Portler runs | Your machine's value |
| The service's setup steps, command healthcheck (`docker exec ...`) and [`portler run <service>`](/reference/cli/run), which run on your machine | Your machine's value |

All other keys reach those commands as before. A service that runs on your machine, without a container, is not affected: its `PATH` from `env:` is its `PATH`.

To steer the `docker` command itself, for example with `DOCKER_DEFAULT_PLATFORM`, `DOCKER_BUILDKIT` or a proxy, set the variable in your shell or a `use_env` file: a value in `env:` is for the container only.

Two limits, for one of these names when `portler.yml` gives the container another value than your machine has, and for the names a shell sets itself (`PWD`, `IFS`, `PS1` and the like), because Portler hands those values to Docker in an env file:

- The value must be one line, and `KEY=value` together at most 65 535 bytes. `up` and `restart` stop with an error that names the key otherwise, before anything is started or stopped.
- Podman 4.7.0 reads an env file its own way: a `#` ends the value, for example, and quotes around a value are not always kept. Use Podman 4.7.1 or later; Docker and every other Podman version pass the value unchanged.

Variables that other helper programs of Docker read are not in the list, for example `AWS_PROFILE` and `AWS_ACCESS_KEY_ID` for the Amazon ECR credential helper. A value you set for a container under such a name also reaches the `docker` command and its helpers.

## Volumes

Docker volumes support normal Docker syntax:

```yaml
services:
  postgres:
    image: postgres:16-alpine
    port: 5432
    volumes:
      - ./data:/docker-entrypoint-initdb.d       # bind mount, resolved from the project dir
      - '@postgres-data:/var/lib/postgresql/data' # Portler-managed named volume
```

- Relative bind mounts like `./data:/data` are resolved from the project directory.
- A source starting with `@` creates a **Portler-managed, project-scoped Docker named volume** — recommended for database data on Docker Desktop. See [Volumes](/guide/volumes) for naming, forking, and management.

## Naming and networking

Portler derives stable, project-scoped default names so projects never collide:

| Resource | Default name |
| --- | --- |
| Container | `portler-<project>-<hash>-<service>` |
| Image (built) | `portler-<project>-<hash>-<service>` |
| Network | `portler-<project>-<hash>` |

`<project>` is the project directory basename, `<hash>` a short hash of its full path. Override with `container_name:` per service or a top-level `docker_network:`. Explicit container names must remain unique across the project's services in each run mode; Portler rejects a collision before starting anything. A leftover container of the name is removed only when its labels name the same project and service. Moving a `container_name` to another service while the first one runs leaves that container and its volumes alone, and the other service's start is refused until the name is free.

Under `--prod` a top-level `name:` replaces the directory part: containers are `portler-<name>--<service>`, the network `portler-<name>`, and managed volumes `portler-<name>--<volume>`; the double dash keeps project `foo` with service `bar-api` apart from project `foo-bar` with service `api`. An explicit `container_name:` or `docker_network:` is kept, and built images keep the hashed default. That is what lets a release that unpacks into a new folder find its volumes again, and what makes Docker refuse a second release while the previous one is still up. See [Stable identity on a server](/guide/setup-and-production#stable-identity-on-a-server).

All Docker services of a project share the project network, with the service name as network alias — so in full Docker mode containers can reach each other as `postgres:5432`.

## Docker mode: `portler up docker`

Plain `portler up` runs Docker services in Docker and everything else locally. `portler up docker` runs the project **completely in Docker**: every service with any Docker configuration runs in a container.

A service with a [`runtime`](/guide/runtimes#in-docker-and-kubernetes-mode) and a `command` needs no Docker configuration for this: Portler builds its image from the runtime, the project folder and the setup steps.

The per-service `docker:` key configures how a service runs *only* in Docker mode (plain `up` ignores it):

```yaml
services:
  api:
    command: npm run dev        # plain "up": local process
    port: 4000
    port_env: PORT
    docker:                      # "up docker": containerized
      build:
        context: .
        dockerfile: apps/api/Dockerfile
      env:
        DATABASE_URL: postgres://app:app@postgres:5432/app
```

`docker:` accepts:

- `true` — reuse the service's top-level Docker config, or the image built from `runtime:` (with neither, `up docker` refuses it),
- a string — an image name,
- an object — full Docker config (`image`, `build`, `container_name`, `volumes`, `env`/`environment`, `command`).

A container's `command` runs as `sh -lc '<command>'`, in Docker mode, in a rendered Compose file and in Kubernetes. A single command gets `exec` in front (`sh -lc 'exec node server.js'`), so the app takes the shell's place and gets `SIGTERM` itself when the container stops, and its shutdown code runs, as it does without Docker. A command with several parts (`npm ci && node server.js`, a pipe, `;`, a line break, `VAR=value` or a redirection in front) keeps its shell, which does not pass the signal on: write `exec` before its last command yourself (`npm ci && exec node server.js`).

Env values under `docker:` are merged **over** the service's env in Docker mode, which is how the example above swaps `localhost:${postgres.port}` for the in-network `postgres:5432` address.

::: warning
`docker` is a reserved word on the command line (`portler up docker`) and cannot be used as a service name.
:::

## Prebuilt images

`portler up` builds a `build:` service's image every time. When the image already exists, for example because CI built and pushed it, pin it instead of building:

```bash
portler up docker -d --image api=ghcr.io/org/api@sha256:3dc17e…
```

`--image <service>=<image>` replaces that service's `image` and drops its `build`, so nothing is built and Docker pulls the reference when it is not present locally. Everything else still comes from `portler.yml`: the command, env, ports, volumes, dependencies and healthchecks. The flag is repeatable, works with `up`, `up docker`, `up k8s` and `restart`, and can also pin a plain `image:` service to a digest. The service must run in Docker in the chosen mode, so a service whose only Docker configuration is a `docker:` block takes the flag under `up docker`, not under plain `up`. The target also has to be a service the command starts: `restart api` leaves an already-running dependency untouched, and plain `up` never starts over a running service, so pinning that dependency there is an error rather than a flag that changes nothing (restart it as well, or stop it first), and `restart` checks this before it stops anything.

This is how a server runs exactly what CI built, with no toolchain on the host: check out the commit the images were built from, so `portler.yml` matches, then start the stack from the pinned references. A digest reference is immutable, so the same command starts the same bytes every time. Docker pulls with the login of the user running Portler, so `docker login` to a private registry first. Under `up k8s` a pinned image is not loaded into the cluster; the cluster pulls it, so it must be reachable from there.

A pin is recorded in `pids.json` and replayed: a `restart` of that service without `--image` runs it from the same pinned reference, `ps` shows the pin in an IMAGE column, a new `--image` for the service replaces it, and `down` clears it. A pin that does not apply in the run mode a restart is given (the service is not a container there) is dropped with a notice.

`up --prod` still runs the `setup:` steps of `portler.yml` on the host, so a server with no toolchain adds `--no-setup`. That skips every setup step, including a migration declared there, so keep such steps in the image or run them separately.

## Rendering Docker Compose

When a server or orchestrator deploys ordinary Docker Compose stacks, render a portable `compose.yaml` directly from `portler.yml` or from a Cloudler-style `deploy.json` release manifest:

```bash
portler compose render --prod --release deploy.json > compose.yaml
```

- **Verified release input:** with `--release`, Portler checks `portler.sha256` against the embedded `portler.config` (or against the raw bytes of the external `portler.yml` when an older manifest omits `portler.config`) and fails closed on mismatch. Embedded release configs, and external ones that `portler.sha256` verifies, allow built-in presets only, rejecting file-path `use:` presets outside the verified hash. Every matching service's image is pinned to `images.<service>.ref` (`repository@sha256:…`), dropping its `build:` block.
- **Fixed container ports, no host ports:** services render `expose:` with their fixed container port(s) (including `/udp` for UDP services) and set `port_env` to that container port. No Portler port allocation runs and no host ports are published by default, so databases stay private on the Compose network and the server, reverse proxy, or user picks which host ports to expose.
- **Deterministic and secret-safe:** `compose render` never reads your shell environment (including `PORTLER_VOLUME_SET`), `.env` files, or `~/.portler/secrets/`, and never writes `.portler/` state. Entries with `secret: true` or `generate: true` (and, under `--prod` or `--release`, secret-looking names and literal URL passwords unless `secret: false`) render as `${KEY:?required}` (or `${KEY}` for optional entries without a value) — including inside preset exports such as `${db.database_url}` — so secrets are supplied by the deployment's Compose environment instead of printed into `compose.yaml`.
- **Managed `@` volumes:** `@name` mounts become named Compose volumes with project-scoped `name:` (`portler-<name>--<volume>` under `--prod` or `--release`, falling back to `deploy.json`'s `name` when `portler.yml` sets no `name:`) and `portler.*` labels. Plain named volumes keep their literal Docker volume `name:` and are marked `external: true` so `docker compose down -v` never deletes user-managed volumes.
- **Release labels:** with `--release`, each service that runs its pinned image gets `portler.release.name`, `portler.release.version` and `portler.release.commit` labels from `deploy.json`, so tools can tell which release runs. Fields that are missing or not plain identifiers get no label; see [Release labels](/reference/cli/compose-render#release-labels).
- **Proxy routes as labels:** rather than injecting an unpinned reverse-proxy image into a digest-pinned release, `proxy:` routes are emitted as labels on each routed service (`portler.proxy.routes` as a longest-prefix-first JSON array, `portler.proxy.target_port`, plus `portler.proxy.port`, `portler.proxy.allowed_hosts`, and `portler.proxy.trusted_proxies` when set) so a stack deployer or edge proxy can wire up routing without extra containers.
- **Healthchecks and `depends_on`:** `command` healthchecks — including `docker exec ${self.container} …` checks from the `postgres`, `mysql`, and `redis` presets, which are unwrapped to run inside the container — render as Compose `healthcheck:` blocks (`healthcheck: none` renders `disable: true`). In an image built from [`runtime:`](/guide/runtimes#in-docker-and-kubernetes-mode), the check runs in a login shell (`[CMD, sh, -lc, ...]`), so the tools are on `PATH` as they are for the command. Host-side `http` and `tcp` checks are omitted with a warning on stderr because minimal images (scratch, distroless, slim) often lack `sh`, `curl`, `wget`, or `nc`. `depends_on` uses `condition: service_healthy` for `ready` dependencies that have an active healthcheck, and `service_started` otherwise.
- **`setup:` steps:** Docker Compose cannot run host `setup:` steps, so any remaining top-level or per-service `setup:` steps are omitted with a warning on stderr. The steps of a service whose image Portler builds from `runtime:` run in that image build, so they get no warning: a pinned image of it (`--image`, `--release`) is expected to hold them. Top-level `setup:` runs in those builds too, so it gets no warning when every selected service is built from `runtime:` or runs a plain image (such as a `use:` preset); a service with its own Dockerfile, a pinned image of one (or of a service that runs a command on the machine), or a plain image that mounts a project folder (`./dist`), keeps it. `up docker` also runs top-level setup on this machine; a rendered deployment never does, so a step that must run outside the image (a migration) needs its own job. Bake build steps into the container image and run database migrations as a one-off job or container entrypoint (and set `prod.setup: []` when nothing needs to run on the host).

See [`portler compose render`](/reference/cli/compose-render) for the full flag and mapping reference.

## Requirements & failure behavior

Docker services need the Docker daemon; when it is not running, commands that need it fail with a clear error. `portler down` stops and removes the project's containers.
