# Setup & production

Keep installation, code generation, development, and production commands together in `portler.yml`:

```yaml
setup:
  - run: pnpm install
    if_missing: node_modules    # only while nothing is there yet
prod:
  setup:
    - pnpm install --frozen-lockfile
    - run: pnpm build
      always: true              # every deploy, not once per checkout
  env:
    NODE_ENV: production

services:
  api:
    cwd: apps/api
    port: 4000
    port_env: PORT
    command: pnpm dev
    setup: pnpm generate
    prod:
      command: pnpm start
      setup: []                 # root production build already handles this
      env:
        LOG_LEVEL: info
```

## Setup steps

Each `setup` entry is either a shell command or a step object with `run` plus one modifier. See [the configuration reference](/reference/configuration#setup-and-prod) for the full syntax.

| Step kind | Example | When it runs |
| --- | --- | --- |
| Plain command | `- pnpm install` | Once per checkout, mode, and volume set; keeps a receipt on success |
| `if_missing: <path>` | `if_missing: node_modules` | Only while nothing exists at that path |
| `always: true` | `always: true` | Every time setup runs |
| `watch: [paths]` | `watch: [pnpm-lock.yaml]` | Like a plain step, and again whenever a listed file or a file in a listed folder changes |

Use `watch:` for steps that track files, such as a lockfile for an install or a migrations folder for a migrate step (see [Migrations](/guide/databases#migrations)).

A setup command can use [service references](/reference/configuration#service-references) such as `${db.address}` or, in a service's own setup, `${self.port}`. They resolve as seen from this machine.

### When setup runs and receipts

On a fresh checkout, a single `portler up` runs setup and starts the stack:

```bash
git clone <repository>
cd <repository>
portler up
```

`portler up` runs setup in two places:

1. **Top-level `setup`** runs first, before any service starts.
2. **Each service's `setup`** runs right before that service starts, after its dependencies reach their configured readiness condition.

Every plain step that succeeds gets a receipt, stored per checkout, mode, and [volume set](/guide/volumes#volume-sets). Later `down`/`up` cycles skip steps that already have a matching receipt.

A plain step runs again when:

- Its command or `cwd` changes.
- `up` has to create a managed volume for the active volume set (because the volume starts empty, that set's steps run again).
- A file or folder listed in its `watch:` changes.

Only the step's definition is fingerprinted — **not** lockfiles, source files, environment values, or ports — unless the step lists them in `watch:`. For steps that depend on changing inputs, pick a modifier:

- `watch: [pnpm-lock.yaml]` re-runs an install when the lockfile changes.
- `if_missing: node_modules` runs only when the folder is gone.
- `always: true` runs a build or code generator on every `up`.

For other input changes, run `portler setup` or `portler up --setup`. Keep setup commands idempotent.

The first failing step stops the run. Steps that already succeeded keep their receipts, so fixing the cause and running `up` again continues from the failed step.

**Exception for `runtime:` images:** A service whose image Portler builds from `runtime:` runs its setup steps during the image build instead of on this machine. They run before anything starts, even when `--no-setup` is passed. See [Setup steps run in the build](/guide/runtimes#setup-steps-run-in-the-build).

### `portler setup`, `--setup`, and `--no-setup`

| Command or flag | Behavior |
| --- | --- |
| `portler setup` | Runs setup only, in dependency order, without starting any service. Ignores receipts, so every plain step runs every time. A later `portler up` reuses the receipts it writes. |
| `portler up --setup` | Forces every plain step to run before starting services. |
| `portler up --no-setup` | Runs no setup command on this machine, but still reconciles receipts so a removed step does not keep a stale receipt. Steps built into a `runtime:` image still run in that build. |

A few details when running `portler setup` directly:

- **Missing `use_env` files:** `portler setup` skips a missing `use_env` file with a notice, even in development, because on a fresh checkout setup (or the tool that called it) often creates that file. Its values are read before steps run, so a file written by a step takes effect from the next command on. `portler up` in development still requires the file.
- **Workler workspaces:** Workler can create a workspace and hand off to `portler setup`. If Workler's `link node_modules` rule linked dependencies into the workspace, an install step guarded with `if_missing: node_modules` is skipped there and runs only in a workspace or checkout that has none.
- **Live databases:** Setup that needs a running database requires an external database when run via `portler setup`, or should be left to `portler up`'s dependency-aware startup.

## Production mode (`prod:` and `--prod`)

Add a `prod:` block at the top level or on individual services, then run commands with `--prod`.

- `prod.setup` and `prod.command` replace the development `setup` and `command`.
- `prod.env` merges into the development `env`.
- Missing overrides fall back to the development definitions.
- `setup: []` disables inherited setup.
- `prod` is an ordinary service name, not a positional mode token; always pass the `--prod` flag.

### Environment precedence under `--prod`

Under `--prod` — and always in `portler start` — the deployment's own values win over `portler.yml`. From highest precedence to lowest:

1. Generated `PORTLER_*` values and `port_env` keys (always Portler's own; in `start`, the platform's `PORT` picks the port and these values derive from it).
2. Process environment.
3. `use_env` file.
4. Service `env` (and the service's `prod.env`) from `portler.yml`.
5. Root `env` (and the root `prod.env`) from `portler.yml`.

How this works in practice:

- A development value in `portler.yml` (such as a `localhost` URL) acts only as a fallback.
- A blank entry in `prod.env` means the value must come from the deployment.
- A config value that the deployment overrides is not resolved at all, so a dev-only reference (such as `${db.url}` for a service with no assignment in production) cannot block the deployment's value.
- The same applies when a service's own `env` replaces a root `env` value: the root value is not resolved for that service.
- Deploys usually start from a fresh checkout without gitignored env files, so `--prod` and `portler start` skip a missing `use_env` file with a notice and rely on the platform environment. Development `up` runs still fail if the file is missing.

**Docker containers under `up docker --prod`:**

Containers receive only the variables `portler.yml` names for them:

- Root `env`
- The service's `env` and `prod.env`
- `prod.require`
- Generated `PORTLER_*` values and `port_env`

A value that exists only in the `use_env` file or the shell is **not** forwarded to containers. One env file on the server can hold every secret of the deployment without exposing all of them to every container. List the keys a service needs in its `prod.env` (a blank entry is enough) or in `prod.require`.

Keep production values in the server's `use_env` file: a development `.env` with `localhost` addresses would override Docker-mode addresses there.

To inspect what `up --prod` passes to a service, run:

```bash
portler env api --prod
```

It prints only the keys the service receives, resolved with production precedence. Secret-looking values are masked unless you pass `--reveal`, and missing required keys are noted on stderr.

### Build and start on platforms

For Cloudler or a platform that runs a build command and a long-running start command (such as Azure Web Apps):

| Platform phase | Command |
| --- | --- |
| Build / workspace preparation | `portler setup --prod` |
| Start | `portler start api --prod` |

Choose the right command for your host:

- **`portler setup --prod`** runs every plain step every time, because explicit `setup` ignores receipts.
- **`portler up --prod`** (for a host without Docker images that needs a long-running process) runs plain steps only once per checkout. Mark install and build steps `always: true` there, or the second deploy into the same checkout skips them.
- **`portler start`** uses the platform's `PORT`. `portler up --prod` allocates its own ports and ignores the platform's `PORT`, so use `portler start` on any host that routes traffic to an assigned `PORT`.

`portler start` returns only after the whole process group exits. Once the shell it launched exits, it waits up to 10 seconds (`--drain-ms`) for the remaining processes, so a server handling `SIGTERM` by draining connections is not cut off right away. Anything still running at the deadline is killed.

Platform setup checklist:

- Install Portler and your package manager in both build and runtime environments.
- Bind the app to the platform's required interface (usually `0.0.0.0`) and set `port_env: PORT`.
- Platform `PORT` and secrets override `portler.yml` during `start`.
- Configure production database URLs and public build-time URLs through your config/env settings. `setup` uses development-style assigned ports, while `start` resolves declared endpoints unless platform values replace them.

**Vercel:** Use `portler setup --prod` as the **Build Command**. Standard Vercel framework and serverless deployments do not run a persistent start command, so use Vercel's framework adapter and output settings rather than `portler start`. Only use `portler start api --prod` on hosting products that support a long-running process.

### Keep it running with systemd {#keep-it-running-with-systemd}

Portler does not start a service again after a crash or a reboot. On a server without Docker Compose or a platform, let systemd do that. Portler must stay in the foreground for it: no `-d`. Replace `/usr/local/bin/portler` with what `command -v portler` prints for the unit's user: the [install script](/guide/install) puts it in `~/.local/bin`.

**A whole stack in Docker.** `/etc/systemd/system/shop.service`:

```ini
[Unit]
Description=shop
Wants=network-online.target docker.service
After=network-online.target docker.service
StartLimitIntervalSec=15min
StartLimitBurst=10

[Service]
User=shop
WorkingDirectory=/srv/shop
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/local/bin/portler up docker --prod --no-setup
ExecStopPost=/usr/local/bin/portler down
Restart=always
RestartSec=5
SuccessExitStatus=143
KillMode=mixed
TimeoutStopSec=90

[Install]
WantedBy=multi-user.target
```

**One service without Docker.** The same, with these lines instead (and without `ExecStopPost` and `docker.service`):

```ini
[Service]
Environment=PORT=4000
EnvironmentFile=/etc/shop/api.env
ExecStart=/usr/local/bin/portler start api --prod
TimeoutStopSec=30
```

Then `sudo systemctl daemon-reload` and `sudo systemctl enable --now shop`. The output is in `journalctl -u shop`, not in `.portler/logs/`.

What the lines are for:

| Line | Why |
| --- | --- |
| `User=` | The user that owns the project folder. For Docker it must be in the `docker` group, which is as powerful as root |
| `Environment=PATH=` | systemd does not read your shell profile. `docker` and (for the npm package of Portler) `node` must be on this path |
| `--no-setup` | Runs no setup step on this machine at a restart: run `portler setup docker --prod` when you deploy. Images with `build:` or `runtime:` are still built at every start. [Pin them](/guide/docker#prebuilt-images) with `--image api=…@sha256:…` to avoid that |
| `StartLimit…` | systemd's own limit (5 starts in 10 seconds) never stops a stack that takes a few seconds to fail. This one gives up after 10 starts in 15 minutes, so after about a minute when the app fails at once. After the fix: `systemctl reset-failed shop`, then `systemctl start shop` |
| `ExecStopPost=` | Removes containers that are left when Portler itself is killed (out of memory, `kill -9`). Without it, the next start refuses with `already running` |
| `SuccessExitStatus=143` | Portler ends with 143 (128 + SIGTERM) after a clean stop, which systemd would call a failure |
| `KillMode=mixed` | Only Portler gets SIGTERM, and passes it on. Otherwise systemd signals the app too, and an app that takes a second SIGTERM as "quit now" drops its open requests |
| `TimeoutStopSec=` | Longer than your app needs to stop. Portler gives a container 10 seconds and `start` waits `--drain-ms` |

Know this before you use it:

- **One crash restarts the whole stack.** When a service of a foreground `up` ends, Portler stops the others, the database too, and systemd starts everything again. For a restart of only the crashed service, use a [rendered Compose file](/guide/docker#rendering-docker-compose).
- **The unit owns this folder's stack.** `ExecStopPost` stops everything Portler runs from it, also what you started there by hand. Use another checkout for that.
- **Use `systemctl stop`, not `portler down`.** `portler down` next to the unit stops the services, and systemd starts them again.
- **A database that starts late** can use up the 10 starts. After a reboot, nothing makes `portler start` wait for its database. An app that ends without one is started again every 5 seconds, and stays `failed` when the database needs more than about a minute. Let the app try the connection again, or set a longer `RestartSec=` (`30` waits about five minutes).
- **A restart of Docker** ends the containers. The unit brings the stack back, and starts Docker when it is stopped.
- **When Portler itself is killed while it still starts services**, the next start waits up to 30 seconds for its lock.
- **A service that runs but does not answer** is not restarted. systemd only sees that Portler runs.
- **Ports** stay the same over restarts as long as they are free. When a reverse proxy points at one, set [`prefer_declared_port: true`](/guide/ports#preferring-the-declared-port).

### Required values and external services {#required-values-and-external-services}

```yaml
prod:
  require: [BETTER_AUTH_SECRET, BETTER_AUTH_URL, CORS_ORIGIN]
  services: [api, web]        # postgres is a managed database in production
services:
  api:
    command: npm start
    port: 4000
    prod:
      require: [DATABASE_URL]
  web:
    command: npm start
    port: 3000
  postgres:
    use: postgres@18
```

#### `prod.require`

`prod.require` lists keys the deployment must supply. With `--prod`, `up`, `setup`, `start`, and `restart` check these keys before running or stopping anything. If any are missing, the command fails and names them instead of starting against a development default.

- Neither a config value nor a Portler-generated value (`PORTLER_*`, or a `port_env` name such as `PORT`) counts as supplied.
- Required keys are forwarded to containers whether or not an `env:` entry names them.
- Top-level `require` applies to every service and to top-level setup; a service's `require` applies to that service only.

You can also declare requirements right where the key is defined using an [env entry](/reference/configuration#env-entries):

```yaml
env:
  BETTER_AUTH_SECRET:
    default: dev-only-secret        # fine on your machine
    required: prod                  # under --prod the deployment must supply it
    secret: true
  STRIPE_KEY:
    required: true                  # needed everywhere, development too
    description: Test key from the Stripe dashboard
```

- `required: prod` works like `prod.require` at the level where the entry is defined.
- `required: true` requires a non-empty value in every mode. On a fresh checkout missing those keys in the shell or `.env`, `portler up` stops with every missing key and its description in one message instead of letting the app fail later.

For a secret that only needs to be random, use `generate: true` instead of a development default:

```yaml
env:
  BETTER_AUTH_SECRET: { generate: true, description: Signs Better Auth sessions }
```

Portler generates a value once on your machine and reuses it. `generate: 24` makes it 24 letters and digits, for an app that wants a fixed length. Under `--prod`, the key is required just like `required: prod`.

#### `prod.services` (external services)

`prod.services` lists the services that run under `--prod`. Any other service is treated as external, such as a managed database or hosted queue reached through deployment env values:

- It is not started.
- Dependencies on it are dropped.
- A route to it in `proxy` is an error.
- Naming it on the command line is an error.
- Any reference to it (such as `${postgres.port}`) must be replaced by a deployment value, which `require` makes explicit.

### Stable identity on a server {#stable-identity-on-a-server}

Normally, Portler names Docker objects after the project directory and a hash of its path so two checkouts never collide. On a server, that breaks when a new release unpacks into a new folder: the new hash produces a fresh network, fresh containers, and fresh empty volumes while the previous release's data stays under the old names.

Give the project a top-level `name:` to keep names stable across release folders:

```yaml
name: todo
```

Under `--prod`, `name:` sets the Docker names regardless of the folder (development runs stay unchanged):

| Resource | Name under `--prod` with `name: todo` |
| --- | --- |
| Container | `portler-todo--<service>` |
| Network | `portler-todo` |
| Managed `@` volume | `portler-todo--<volume>` |

- **Intentional collision:** If the previous release is still up when the new one starts, Docker refuses the duplicate container name. Stop the previous release first (`portler down` in its folder) or deploy into the same folder.
- **Production volumes:** `portler volumes --prod` lists, forks, and removes the production volumes while leaving development volumes alone.
- **Multiple stacks on one host:** Two stacks of the same project (such as staging and production) need two names. Keep them in two config files and select with `--file portler.staging.yml`.
- **Overrides and images:** An explicit `container_name:` or `docker_network:` is kept as written. Built images keep their hashed default name.

### Run modes, Docker, Kubernetes, and `restart`

- **Docker mode (`up docker --prod`):**
  - `prod.env` applies to Docker containers.
  - `prod.command` replaces `command`, so it changes a container that runs `command` (a service with top-level `image` or `build`). A `docker:` block keeps its own `docker.command` or the image's `CMD` — because a local `prod.command` usually assumes the host checkout and `cwd` — except in an image Portler builds from `runtime:`, which runs `command` or `prod.command` when the `docker:` block sets no command.
  - `portler setup docker --prod` runs host setup with Docker-mode env; it does not run setup inside images. A service whose image Portler builds from its [`runtime`](/guide/runtimes#setup-steps-run-in-the-build) is the exception: its setup steps run during the image build on `up docker`, and `setup docker` leaves them out.
- **Kubernetes mode (`up k8s`):**
  - Keeps its existing image-build and manifests flow.
  - Ignores setup definitions (except in an image built from `runtime`).
  - Rejects `up k8s --prod`, `--setup`, and `--no-setup` rather than silently applying partial overrides.
- **Switching modes and `restart`:**
  - Starting services that overlap already-running services fails with an explicit `down` instruction. Stop services before switching between dev and prod or forcing setup; Portler never silently keeps dev processes running under a production invocation.
  - `portler restart` replays how a service was started — `--prod`, run mode, `--image` pin, and `--no-setup` (all four are recorded in `pids.json`) — unless you pass a flag to override it.
  - Flags (`--prod`, `docker`, `--image`, `--setup`/`--no-setup`) override the recorded settings for the services `restart` starts again.
  - Everything left running after a `restart` must agree: if a dependency would remain in the other mode or run mode, `restart` refuses before stopping anything. It also refuses if recorded services disagree on `--no-setup`, because setup is one choice for the whole restart.
  - To switch a whole stack to production, run `portler restart --prod` with no service names, or run `portler down` followed by `portler up --prod`.
