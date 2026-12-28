# Services & environment

Every entry under `services:` in `portler.yml` is one service — a local process (with a `command`) or a Docker container (with an `image` or `build`).

```yaml
services:
  backend:
    command: npm run dev   # how to start it
    cwd: backend           # working directory, relative to the project root
    port: 4000             # declared port; the assigned one usually differs (see Ports)
    port_env: PORT         # env variable(s) that receive the assigned port
    env:
      DATABASE_URL: postgres://app:app@localhost:${postgres.port}/app
      CORS_ALLOWED_ORIGIN: frontend.url
```

The full list of per-service options is in the [portler.yml reference](/reference/configuration#service-options).

## Service references

Environment values can refer to other services. Two forms are supported:

- **Bare references** — the whole value is `service.property`:

  ```yaml
  env:
    VITE_API_URL: backend.url
  ```

- **Interpolations** — `${service.property}` inside a longer string:

  ```yaml
  env:
    DATABASE_URL: postgres://app:app@localhost:${postgres.port}/app
  ```

Available properties:

| Property | Resolves to |
| --- | --- |
| `url` | Full URL, e.g. `http://localhost:51235`; the shared one while the stack is [shared](/guide/sharing) |
| `local_url` | The URL this machine uses: `url` unless the stack is shared |
| `port` | Assigned host port |
| `host` | Bind host (default `127.0.0.1`) |
| `url_host` | Host used in URLs (default `localhost`) |
| `protocol` | URL protocol (default `http`) |
| `desired_port` | The `port:` declared in portler.yml (empty when none) |
| `container` | Docker container name (empty for local services) |
| `image` | Docker image name (empty for local services) |
| `name` | The service name itself |
| `address` | `host:port` as the reader sees it; see [below](#one-address-for-every-mode) |
| `address_host` / `address_port` | The two halves of `address` |

When a [proxy block](/guide/proxy) exists, `proxy` can be referenced like a service: `proxy.url`, `proxy.port`.

`self` names the service itself, in its own env, setup steps, healthcheck and exports: `${self.port}`, `${self.container}`. A service can also publish named values of its own with [`exports`](#exports).

### One value per checkout

`${portler.checkout_id}` is a short id of this checkout, the same on every run and different in each other checkout, git worktree or clone of the project. Use it to keep what the checkouts share apart, such as database names on one server, a Redis key prefix or a temp folder:

```yaml
env:
  DB_NAME: app_${portler.checkout_id}        # app_1wh9lq2 here, app_1u9qesw in a worktree
tasks:
  cache-keys: redis-cli --scan --pattern "${portler.checkout_id}:*"
```

- **Format:** lowercase letters and digits, at most 7 characters.
- **Where it works:** anywhere references resolve (env values, setup steps, healthchecks, tasks). Services, setup steps, and tasks also receive it as `PORTLER_CHECKOUT_ID`, like other [generated variables](/reference/environment).
- **Limits:** a service's own `command` does not resolve references, so use `$PORTLER_CHECKOUT_ID` there. Setup steps that run in the build of a [`runtime:`](/guide/runtimes) image are written into the image as is, so they get neither.

How the id is chosen:

- **Development:** the same path hash Portler uses in container and network names (`portler-<folder>-<id>-<service>`), so a container and its database name identify the same checkout. It stays stable while the checkout stays in the same folder; moving the folder gives a new id (just as it does for containers). It is separate from the hash in volume names, which [`worktrees.volumes: share`](/guide/volumes#git-worktrees-and-clones) shares across worktrees.
- **`--prod` and renders:** with [`name:`](/guide/setup-and-production), containers use the name and the id hashes `name:`, so every release folder gets the same id (distinct from development). Without `name:`, it stays the folder hash. `compose render` and `k8s render` follow the same rule; `--release` hashes the name its volumes carry (`name:`, else the release name), so it stays the same in any folder.
- **In rendered files:** rendered files include only `env:` entries, not generated `PORTLER_*` variables. For a command that must also work there, add an env entry such as `DB_SUFFIX: ${portler.checkout_id}` and read `$DB_SUFFIX`.

::: tip Typos don't leak through
A bare dotted value like `example.com` stays literal, but if either half looks like a reference (`backnd.port`, `backend.prot`), Portler raises an error with a did-you-mean suggestion instead of silently passing the typo to your app.
:::

To pass the text `${service.property}` itself, for a tool that has its own placeholders, write `$${service.property}`:

```yaml
env:
  LOG_PATTERN: "$${spring.application}-%d.log" # the app gets ${spring.application}-%d.log
```

Portler takes one `$` away from `$${a.b}` (in an env value also from `$${}` and an unclosed `$${a.b`, see [service references](/reference/configuration#service-references)) and changes nothing else: any other `$$` stays as written. A `$` directly before a resolved value (`$5432`) cannot be written. In a [preset file](/guide/databases), `${self.name}` is filled in when the file loads, also when a `$` stands before it. A whole value that reads as a bare reference (`api.json` when `api` is a service, or `mail.host`) has no such form: give it through a [`use_env`](/reference/configuration) file or your shell.

References only resolve for services that declare a `port` — a service without one has no assignment to point at. `name` and exports are the exceptions.

### One address for every mode

While Portler runs the project (`up`, `up docker`, `up k8s`, `portler env`, and a plain `k8s render`, which renders what `up k8s` applies), `url`, `port` and `host` describe the service from your machine. That is right for a browser, but a container cannot reach `localhost:51234`: it needs `postgres:5432`. `address` is the address as the **reader** sees it, so one value works everywhere:

```yaml
env:
  DATABASE_URL: postgres://app:app@${postgres.address}/app
```

| Who reads `${postgres.address}` | Gets |
| --- | --- |
| A local process (`portler up`) | `localhost:51234` (the assigned port) |
| A setup step, healthcheck command or `portler run`, in every mode | `localhost:51234`: they run on your machine |
| A container on the project network (`portler up docker`, or a Docker service in `up`) | `postgres:5432` (service name and declared `port`) |
| A pod in [Kubernetes mode](/guide/kubernetes) | `postgres:5432` (the Kubernetes Service) |
| A container reaching a local process | `host.docker.internal:51234` |

The last row works out of the box on Docker Desktop. On Linux, the local process must listen beyond `127.0.0.1` (`host: 0.0.0.0`) and the container needs a `host.docker.internal` entry. Usually both sides run in containers, or both locally, and neither matters.

So the copies of `DATABASE_URL` that `docker.env` and `k8s.env` used to need are not needed any more. Keep `url` for addresses a browser opens on your machine, such as `VITE_API_URL: backend.url`.

`compose render` (with or without flags) and `k8s render --prod` or `--release` allocate no host ports, so there are no host-side values. There, `url`, `url_host`, `local_url`, `host`, and `port` resolve to in-network values like `address`: `${backend.url}` becomes `http://backend:8080` (service name and declared `port`), which a browser cannot open.

For a browser-facing URL in a deployment, set the public URL in `prod.env` (for example `VITE_API_URL: https://api.example.com`), or leave it blank so the deployment supplies it. Render with `--prod`, because `--release` alone does not apply `prod.env`.

### Exports

A service can publish values built from its own properties and env, so the services that use it don't repeat its connection details:

```yaml
services:
  postgres:
    use: postgres@18       # the built-in preset already exports database_url
  api:
    env:
      DATABASE_URL: ${postgres.database_url}
```

Inside an export, `${env.KEY}` is the value the exporting service itself gets for `KEY` (config, shell or `.env`), and `${self.address}` is the address as the service that reads the export sees it. See [exports](/reference/configuration#exports) and [Databases & presets](/guide/databases).

### Values from another project

A project in another repository can be a neighbour: name its folder under `projects:` and read where its service runs.

```yaml
# web/portler.yml
projects:
  api: ../api
services:
  web:
    command: npm run dev
    port: 3000
    port_env: PORT
    env:
      API_URL: ${api:server.url}
```

```text
$ cd ../api && portler up server -d
$ cd ../web && portler up -d
[portler] project api: /home/me/shop/api
$ portler env web
API_URL=http://localhost:51240
```

Portler only reads there. You start and stop the other project yourself, and when it does not run, the error has the command:

```text
cannot resolve "api:server.url": service "server" of project "api" is not running. Start it first: cd /home/me/shop/api && portler up server
```

| Command | When the other service does not run |
| --- | --- |
| `up`, `restart` | Stops with that error, if a service it starts reads the value. `restart` checks before it stops anything |
| `env`, `run`, `setup` | Warns and leaves the key out. With `required: true` on the key, `setup` stops |
| `start`, `--prod`, `compose render`, `k8s render`, `up k8s` | Never reads another project. The value must come from the environment or a `use_env` file |

- **A new port:** the value is read when a service starts. After the other project got another port, run `portler restart web`.
- **Another backend, such as staging:** write `API_URL: { default: "${api:server.url}" }`. Then `API_URL` from your shell or a `use_env` file wins, and the other project need not run.
- **Two projects that read each other:** start first a service that reads nothing (`portler up server`), then the rest. When each service needs the other one first, use `default:` on one side and supply that value for the first start.
- **Containers there:** a service that runs in a container or in Kubernetes cannot be read yet, also not its published port.
- **Containers here:** use `${api:server.address}`; [One address for every mode](#one-address-for-every-mode) says what a container needs to reach a local process.
- **On Portler 0.9 and older**, `projects` is an unknown key and every command stops with how to update.

**Which folder.** The path starts at this project's folder. A [git worktree or Workler workspace](/guide/volumes#git-worktrees-and-clones) may have no such folder next to it, so Portler then looks next to the checkout it was made from:

| You work in | `../api` is |
| --- | --- |
| The project itself | The folder next to it |
| A workspace of the whole group | The `api` of the same workspace, also when only the original one runs |
| A workspace or git worktree of `web` alone | The `api` next to the original `web` |

The line `project api: <folder>` on stderr names the folder that was used, and the other one when there were two.

All rules: [projects](/reference/configuration#projects).

## Environment layering

Each service's final environment is composed from (lowest to highest precedence):

1. **`default:` entries** from portler.yml: values used only when nothing above sets the key.
2. **Your shell's environment** — everything Portler itself was started with.
3. **`.env` files** listed in the top-level `use_env:` (loaded in order, later files win).
4. **Top-level `env:`** from portler.yml (shared across all services).
5. **The service's own `env:`** — the last word among your own values.
6. **Generated `PORTLER_*` variables** — ports, URLs, and Docker metadata for every service ([full list](/reference/environment)). These stay Portler's own: a service `env:` entry cannot replace them.

On top of that, `port_env` keys are set to the service's port. Local services receive the **assigned host port**; Docker services receive their declared **container port** (the Docker port mapping translates between the two).

**Production** (`--prod`, and always in `portler start`):

- **Precedence flips** so the deployment wins over `portler.yml`: top-level `env:`, then the service's `env:`, then `.env` files, then your shell's environment. Generated `PORTLER_*` values and `port_env` keys stay Portler's own.
- **Overridden values are not resolved:** if the deployment overrides a config entry, Portler skips resolving it, so a development-only reference cannot block production.
- **Container env:** in production, a container receives only the keys `portler.yml` names for it — root and service `env` (with `prod.env`), `prod.require`, generated values, and `port_env`. In development, keys from `use_env` files are forwarded too.

See [Setup & production](/guide/setup-and-production).

Inspect the result at any time:

```bash
portler env backend
```

## .env files

```yaml
use_env: .env            # one file...
# use_env: [.env, .env.local]   # ...or several, later files win
```

Paths are relative to the project root. A listed file that does not exist is an error — remove it from `use_env` or create it. `env_file` is accepted as an alias for `use_env`.

Values from `.env` files are visible to **all** services and can be overridden per service.

## Env value forms

`env:` accepts a YAML mapping or the Docker-Compose list form:

```yaml
env:
  KEY: value

# equivalent:
env:
  - KEY=value
```

`environment:` is accepted as an alias for `env:`. Numbers and booleans are stringified; keys must look like environment variable names (`[A-Za-z_][A-Za-z0-9_]*`).

An entry can also be a mapping that says more about the key:

```yaml
env:
  LOG_LEVEL: { default: debug }      # your shell or .env wins over it
  STRIPE_KEY:
    required: true                   # up stops and lists every missing key
    secret: true                     # portler env prints ***
    description: Test key from the Stripe dashboard
```

`up` then fails before anything starts:

```text
required env is missing or empty (required: true):
  STRIPE_KEY (service api): Test key from the Stripe dashboard
Set it in your shell or in a use_env file such as .env.
```

`required: prod` makes a key one the deployment must supply under `--prod`, like [`prod.require`](/guide/setup-and-production#required-values-and-external-services). For a value that only has to be random, such as a session secret, write `generate: true`: Portler generates it once on your machine and keeps it, and under `--prod` the deployment supplies it (a deployment platform such as Cloudler can generate one). All keys are in [env entries](/reference/configuration#env-entries).

## Selecting services

Most commands take service names to act on a subset:

```bash
portler up backend        # backend plus everything it depends on
portler restart backend   # restart just backend (missing deps are started)
portler logs backend
```

When you select services for `up`, their dependencies are included automatically and started in [dependency order](/guide/dependencies).

::: warning Reserved names
`docker` and `k8s` cannot be used as service names — they select run modes on the command line (`portler up docker`). `self`, `env` and `portler` are reserved for references. When a `proxy:` block exists, `proxy` is reserved too.
:::

## Tasks

Top-level `tasks:` defines named shell commands that [`portler run`](/reference/cli/run) executes on your machine with the right environment and [`runtime`](/guide/runtimes) tools:

```yaml
tasks:
  psql: docker exec -it ${db.container} psql -U postgres app
  migrate:
    run: pnpm db:migrate
    service: api                    # use api's env, runtime tools, and cwd
    description: Apply database migrations
```

```bash
portler run                         # list the tasks
portler run migrate
portler run migrate -- --dry-run    # extra arguments are appended
portler run api -- pnpm prisma studio   # any command with api's env
```

- A task can be a plain shell command string or a mapping with `run`, optional `service`, and optional `description`. Without `service`, it runs in the project root with the project's env, top-level `runtime`, and generated `PORTLER_*` variables.
- [References](#service-references) in `run` (such as `${db.container}` or `${db.address}`) resolve as seen from this machine, even when the service runs in Docker or Kubernetes.
- A task with `service:` uses the run mode that service was last started in (or an explicit `docker`, `k8s`, or `--prod`). A task without `service:` gets the development env unless you pass `--prod`, so run `portler run psql --prod` against a stack started with `--prod`.
- Task names cannot match a service name, `docker`, or `k8s`. A `portler.yml` can also define `tasks:` without any `services:`.

See [`tasks`](/reference/configuration#tasks) and [`portler run`](/reference/cli/run) for the full details (and [Databases & presets](/guide/databases#tasks) for database examples).
