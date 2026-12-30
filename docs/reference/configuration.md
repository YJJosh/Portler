# portler.yml reference

Portler looks for `portler.yml` (or `portler.yaml`) in the current directory; `-f/--file <path>` selects another file. The file must contain a top-level `services:` mapping with at least one service, or, without services, `tasks:`, a top-level `runtime:` or `setup:` ([a file without services](#a-file-without-services)).

::: warning Still changing
The `portler.yml` format is being improved and can change in breaking ways in upcoming releases. Check the [release notes](https://github.com/YJJosh/Portler/releases) when you upgrade.
:::

::: info YAML subset
Portler uses its own hand-rolled YAML parser covering a practical subset: mappings, block and inline lists, scalars, quoting, and comments. Outside `{…}` and `[…]`, a quoted string must close on the line it starts on; for text over several lines use a block scalar (`|` or `>`). Anchors, multi-document files, and other exotic features are not supported.
:::

::: tip Editor autocomplete
Portler ships a JSON schema for `portler.yml` (`schema/portler.schema.json` in the package). Editors that use yaml-language-server, such as VS Code with the YAML extension, pick it up from this first line:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/YJJosh/Portler/main/schema/portler.schema.json
```

It completes keys and flags typos such as `healtcheck:` while you type. Portler refuses an unknown key too, at every level (top level, services, nested blocks such as `healthcheck`, `docker`, `build`, `k8s`, `proxy`, and preset files), and suggests the closest one. As a newer Portler may know the key, the error also says how to update; see [When a project needs another Portler](/reference/versions#when-a-project-needs-another-portler). A key starting with `x-` is free for your own notes, except inside `prod`, `setup` steps, `tasks` and env entries.
:::

## Top-level options

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `version` | string | — | Do not set it unless you need it. The Portler release the file was written for; see [version](#version) |
| `setup` | string \| list of commands and steps | — | Host shell commands run from the project root; a step object adds `if_missing`, `always` or `watch`. See [Setup and prod](#setup-and-prod) |
| `runtime` | string \| list | — | Language versions Portler installs and puts first on `PATH`, each as `tool@version` (`node@24`, `[node@lts, go@1.27]`, `java@corretto-21`): node, go, python, java, maven, gradle, rust, ruby, bun, deno, dotnet, zig, erlang, elixir, swift, release files of `github:owner/repo`, `gitlab:group/project` or `forgejo:owner/repo`, and any tool mise installs (`mise:jq@1.7`). Applies to top-level setup steps, tasks without a service, and every service. See [Runtimes](/guide/runtimes) |
| `name` | string | — | Stable project name. Under `--prod` it names the Docker network, the containers and the managed volumes instead of the directory hash; `[a-z0-9][a-z0-9_.-]*` ending in a letter or digit, no `--`, up to 40 characters. See [Stable identity on a server](/guide/setup-and-production#stable-identity-on-a-server) |
| `prod` | object | — | Production `setup` replacement, `env` overrides, `require` (keys the deployment must supply) and `services` (which services run), used with `--prod` |
| `services` | mapping | — (required unless the file has `tasks`, `runtime` or `setup`) | The services to run; see [Service options](#service-options) and [a file without services](#a-file-without-services) |
| `projects` | mapping | — | Neighbour projects this one reads addresses from, as `name: path`; see [projects](#projects) |
| `tasks` | mapping | — | Named commands for [`portler run`](/reference/cli/run); see [tasks](#tasks) |
| `use_env` | string \| list | `[]` | `.env` file(s) loaded for all services, later files win. Alias: `env_file` |
| `env` | mapping \| list | `{}` | Env values shared by all services; [references](#service-references) resolve. An entry can be a mapping with `default`, `required`, `secret`, `description` and `generate`; see [env entries](#env-entries) |
| `host` | string | `127.0.0.1` | Default bind/probe host for all services |
| `url_host` | string | `localhost` | Default host used in generated URLs |
| `protocol` | string | `http` | Default URL scheme: letters, digits, `+`, `.` or `-`, starting with a letter (`https`, `postgres`), without `://`. Portler writes it in lowercase |
| `port_range` | `{start, end}` | `51000`–`59999` | Range scanned for free ports |
| `port_start` / `port_end` | integer | `51000` / `59999` | Flat alternative to `port_range` |
| `prefer_declared_port` | boolean | `false` | Try each service's declared `port:` first when free |
| `docker_network` | string | `portler-<project>-<hash>` | Docker network shared by the project's containers |
| `k8s_namespace` | string | `portler-<project>-<hash>` | Namespace for [Kubernetes mode](/guide/kubernetes); must be a valid Kubernetes name |
| `proxy` | object | — | Reverse proxy block; see [Proxy](#proxy) |
| `worktrees` | `{volumes}` | `{volumes: fork}` | What a linked git worktree or Workler clone starts its [managed `@` volumes](/guide/volumes#git-worktrees-and-clones) from, in development: `fork` copies the data of the checkout it was made from on its first `up`, `empty` starts empty, `share` lets a git worktree use the main checkout's volumes (a Workler clone then starts empty) |

## Service options

Each entry under `services:` accepts the options below. Service names must be 1–63 ASCII letters, digits, `_`, or `-`, starting with a letter or digit. Names must also produce distinct upper-snake-case environment prefixes: for example, `api-main` and `api_main` cannot coexist because both would generate `PORTLER_API_MAIN_*`.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `use` | string | — | Start from a preset: a built-in name with its version (`postgres@18`, `mysql@8.4`, `redis@8`) or a path to a preset file. See [use](#use-presets) |
| `exports` | mapping | — | Named values other services read as `${service.name}`, such as a connection URL. See [exports](#exports) |
| `end_of_life` | date | from the preset | The last day the service's software gets fixes, as `YYYY-MM-DD`. `up` warns once it has passed and [`check`](/reference/cli/check) reports it. Built-in presets set it per version; `end_of_life: ~` turns that off. See [End of life](/guide/databases#end-of-life) |
| `setup` | string \| list of commands and steps | — | Host shell commands in service cwd, with resolved service env; steps as at the top level |
| `prod` | object | — | Production `setup`, `command` replacements, `env` overrides and `require` |
| `command` | string | — | Shell command that starts the service (local mode) |
| `runtime` | string \| list | top-level `runtime` | `tool@version` entries added to the top-level ones; an entry for the same tool replaces the top-level one. In Docker and Kubernetes mode a service with a runtime, a `command` and no image or build of its own runs in an image Portler builds (also with `volumes`, `env` or a `docker:` block without an image or build; with top-level `volumes` in plain `up` too). See [Runtimes](/guide/runtimes) |
| `cwd` | string | `.` | Working directory, relative to the project root: the folder Portler runs in, which `--file` does not change. A folder that does not exist stops `up`, `restart`, `setup` and `start` before anything runs |
| `port` | integer | — | Declared port (local; tried first only with `prefer_declared_port`, see [Ports](/guide/ports)) / internal container port (Docker). Services without a port get no assignment and cannot be referenced |
| `port_env` | string \| list | `[]` | Env variable name(s) that receive the port. Alias: `portEnv` |
| `transport` | `tcp` \| `udp` \| `tcp+udp` | `tcp` | Which protocols the port uses; needs `port`. See [UDP ports](/guide/ports#udp-ports) |
| `env` | mapping \| list | `{}` | Service env; wins over root env and `.env` files in development, except `default:` entries. Entries as in [env entries](#env-entries). Alias: `environment`. For a Docker service, `PATH`, `HOME`, `DOCKER_HOST` and [similar names](/guide/docker#names-the-docker-command-reads-itself) reach only the container; commands on your machine keep their own |
| `host` | string | top-level `host` | Bind/probe host override |
| `url_host` | string | top-level `url_host` | URL host override |
| `share` | boolean | `true` (`false` for the built-in database presets) | `false` keeps this service's port on this machine under [`up --share`](/guide/sharing#what-is-shared) |
| `protocol` | string | top-level `protocol` | URL scheme override |
| `prefer_declared_port` | boolean | top-level value | Try the declared `port:` first when free |
| `depends_on` | string \| list \| mapping | `[]` | Dependencies; see [depends_on](#depends-on). Alias: `dependsOn` |
| `healthcheck` | string \| object \| `none`/`false` | tcp when `port` is set | Readiness check; see [healthcheck](#healthcheck). Alias: `ready` |
| `image` | string | — | Docker image; makes this a Docker service. A name Docker cannot pull or tag (`x:::`, uppercase in the repository path, a short digest, empty) is refused when the file loads |
| `build` | string \| object | — | Docker build config; makes this a Docker service. See [build](#build) |
| `dockerfile` | string | — | Shorthand for `build: {context: ., dockerfile: ...}` |
| `volumes` | list | `[]` | Docker volumes; makes this a Docker service. See [volumes](#volumes) |
| `container_name` | string | `portler-<project>-<hash>-<service>` | Docker container name (two or more characters: letters, digits, `_`, `.` or `-`, starting with a letter or digit); must be unique across the project's services in a run mode. Alias: `containerName` |
| `type` | `docker` | — | Force Docker service without other Docker keys; it still needs an image, a build or a `runtime:` |
| `docker` | `true` \| string \| object | — | Docker-mode override, used only by `portler up docker`. See [docker](#docker-mode-override) |
| `k8s` | `true` \| object | — | Kubernetes-mode config, used only by `portler up k8s`. See [k8s](#k8s) |

A service becomes a **Docker service** (runs in Docker even under plain `portler up`) when it has `image`, `build`, `dockerfile`, `volumes`, or `type: docker`. It then needs an image to run: `image`, `build` (or `dockerfile`), or a [`runtime:`](/guide/runtimes) Portler builds one from. With `volumes` or `type: docker` alone, `up` refuses it before it starts anything, unless `--image <service>=<image>` names one.

::: warning Reserved service names
`docker` and `k8s` are always reserved (they select run modes on the command line). `self`, `env` and `portler` are reserved too (`${self.port}` names the service itself; `${env.KEY}` reads a service's own env in its [exports](#exports); `${portler.checkout_id}` names this checkout). `proxy` is reserved when a `proxy:` block exists, in any spelling that gives the same `PORTLER_PROXY_*` variables (`PROXY`, `proxy-`). Names every JavaScript object has (`constructor`, `toString`, `valueOf` and the like) are refused.
:::

## version

**Leave this key out.** Most projects never need it. It is for the rare project that depends on something a later Portler changed or removed.

`version:` names the Portler release the file was written for, `0.8.0` or newer. It is Portler's version, not your project's.

| The Portler on the machine | What happens |
| --- | --- |
| The same release line, not older (`0.8.0` or `0.8.3` for `version: 0.8.0`) | Nothing |
| Older (`0.8.1` for `version: 0.8.3`) | Portler stops before it reads anything else and says to update |
| A newer release line (`0.9.2`) | Portler warns on stderr and goes on |

A release line is the minor version before 1.0 (`0.8.x`) and the major version from 1.0 on (`1.x`).

The warning says what to do: set `version:` to the new release if the project works, install the old release if it does not, and open an [issue](https://github.com/YJJosh/Portler/issues) if you think it should work. When the file does not load, there is no warning: the error says the same under it. From such a file on, no error of that command advises to update.

The warning is printed once per command and only on stderr, so `--json` output stays one JSON value. `ps --all`, `down --all` and `volumes --all` do not warn about other projects.

Portler 0.7 does not know `version` and fails on it as an unknown key, so `version:` takes no release older than `0.8.0`. Portler 0.7 knows the key by its old name, `min_portler_version`, which still works and takes older releases. Setting both is an error.

## Setup and prod

`setup` accepts a command or a list; each entry runs sequentially through the shell, stopping on the first non-zero exit. Root setup runs from the project root; service setup runs in its `cwd`. Setup runs on the host, also for Docker services, except for a service whose image Portler builds from `runtime:`: its steps run in that image build, without env and without other services (see [Setup steps run in the build](/guide/runtimes#setup-steps-run-in-the-build)).

`setup` may also be a single step object. A list entry is a command string or a step object with `run` and one of three modifiers:

```yaml
setup:
  - pnpm install                          # once per checkout; again when the line or cwd changes
  - run: pnpm install
    if_missing: node_modules              # only while nothing exists at this path
  - {run: pnpm run codegen, always: true} # on every up and setup
  - run: pnpm run db:generate
    watch: [prisma/schema.prisma]         # once per checkout; again when the schema changes
  - run: pnpm run db:migrate
    watch: [migrations]                   # a folder: again when a file in it changes, appears or goes
```

| Step | When it runs |
| --- | --- |
| `<command>` or `{run: <command>}` | Once per checkout. Again when its command or cwd changes, with `up --setup`, or on `portler setup` |
| `{run, if_missing: <path>}` | Only while nothing exists at `<path>` |
| `{run, always: true}` | On every `up` (unless `--no-setup`) and every `setup`. No receipt |
| `{run, watch: [paths]}` | Like a plain step, and again when one of the listed files or folders changes, appears or disappears |

Every command, bare or as `run`, must be non-empty; `if_missing`, `always` and `watch` cannot be combined with each other; other keys are rejected.

### Plain steps and receipts {#setup-receipts}

- A receipt in `.portler/setup.json` records the success, per run mode, dev or prod, and [volume set](/guide/volumes#volume-sets) when the project has managed `@` volumes (a migration that ran against one set's database has not run against another's).
- **A new volume runs the steps again.** When `up` is about to create a managed volume that does not exist (a new set, or one removed with `volumes remove` or `docker volume rm`), it forgets the receipts of that set in every mode sharing the volume, so every step runs again against the empty volume. Without `name:`, dev and prod share volumes and both lose their receipts; with `name:`, their scopes are separate. This also happens with `--no-setup`.
- **Identical commands** in one list are separate steps, told apart by their position among all entries with that command; adding or removing one of them runs every entry with that command again.
- **A step that is removed** loses its receipt before the next `up` or `setup`, even when its service is not part of that run, and so does every step of a service that leaves the config.

### `if_missing`

- The path is resolved against the step's cwd. A file, a folder, or a link whose target exists all count.
- No receipt: the path is the receipt, so deleting what the step produced runs it again, and `--setup` does not override it.

### `watch`

- The content of the listed files and folders (relative to the step's cwd) is folded into the step's receipt.
- A folder counts every file under it by path and content, so adding, changing or removing a file in it counts; a symlink inside it counts by its target path and is not followed.
- The files are read when the step is reached, so a change an earlier step made in the same run counts.
- They are recorded as they are once the step succeeds, so a step that rewrites its own input (an install updating its lockfile) does not run again for that.
- A listed path that exists but cannot be read (no permission) stops setup with an error instead of counting as absent.

### References in setup commands

- [References](#service-references) in a command resolve as seen from this machine, like in a healthcheck command (`${db.address}` is `localhost:<port>`); `self` works only in a service's own setup.
- `if_missing` and `watch` paths are read as written.
- Receipts and the printed command use the text as written, so a new port does not run a step again.
- A reference that does not resolve stops `up` and `setup` before any step runs.
- A step that runs in an image build from [`runtime`](/guide/runtimes#setup-steps-run-in-the-build) runs as written.

::: details Secrets in a command line
A command with references runs as `eval` of its resolved text, which the shell reads from its env, so the `sh -c` command line `ps` shows every local user holds no resolved value (a password in `${db.database_url}`); the command means the same as if written out. A program you hand a value to as an argument (`psql "${db.database_url}"`) still shows it in its own command line: give such a tool a secret through its env (`PGPASSWORD`) or stdin instead. The same holds for [tasks](#tasks) and healthcheck commands.
:::

### `prod`

Top-level `prod` accepts `setup`, `env`, `require` and `services`; service `prod` accepts `setup`, `env`, `command` and `require`. Unknown keys are rejected. `prod` is a config key but **not** a reserved service name or positional mode; use `--prod`. See [Setup & production](/guide/setup-and-production).

- **`setup` and `command`** replace their ordinary definitions with `--prod`. Omitted overrides inherit ordinary values; `setup: []` disables an inherited setup.
- **`env`** merges over env at the same level, and wins over Docker-mode env.
- **`prod.command`** only replaces a container command that comes from `command` (top-level `image`/`build` services); a `docker:` block keeps `docker.command` or the image `CMD`, except in the image Portler builds from `runtime:`, which runs `command` or `prod.command` when the block has no command.
- **The deployment wins over config** with `--prod` and in `portler start`: process env, then the `use_env` file (a missing one is skipped), then config env.
- **Kubernetes and Compose:** `up k8s` and a plain `k8s render` apply no production overrides and run no setup; production/setup flags are rejected in `up k8s`. `k8s render --prod`/`--release` and `compose render --prod` apply the overrides and leave setup out, with a warning.

### `prod.require`

`prod.require` lists variables the deployment must supply: with `--prod`, `up`, `setup`, `start` and `restart` fail before anything runs or is stopped when one of them is missing or empty, naming it.

- A required key is always taken from the deployment (process env or the `use_env` file); its config value is not used, and neither is a value Portler sets itself (`PORTLER_*`, a `port_env` name such as `PORT`).
- So a blank `prod.env` entry, a `require` entry and an env entry marked `required: prod` (see [env entries](#env-entries)) mean the same, and required keys reach containers whether or not an `env:` names them.
- A blank top-level `prod.env` entry belongs to the env each service and the top-level setup steps see: it is required by each service that does not set the key itself, and by the project only while its top-level setup steps run.
- A top-level `prod.require` holds always, and so does a top-level `required: prod`, even for a service that sets the key in its own `prod.env`: that service opts out with `required: false` on its own entry.

### `prod.services`

Top-level `prod.services` lists the services that run under `--prod`; the rest are external to the deployment: they are not started, dependencies on them are dropped, a proxy route to one is an error, and naming one on the command line is an error. Without it every service runs.

## env entries

Every `env:` block (top-level, service, `docker.env`, `k8s.env`, `prod.env`) takes a plain value or a mapping that describes the key:

```yaml
env:
  LOG_LEVEL: { default: debug }                     # your shell or .env can override it
  STRIPE_KEY:
    required: true                                  # up fails, listing every missing key
    secret: true                                    # portler env prints ***
    description: Test key from the Stripe dashboard
  PUBLIC_URL: { value: "http://localhost:${web.port}", required: prod }
  SESSION_SECRET: { generate: true, description: Signs session cookies }
  ADMIN_PASSWORD: { generate: 24 }                  # 24 random letters and digits
```

| Key | Meaning |
| --- | --- |
| `value` | The config value, like a plain value: in development it wins over your shell and the `use_env` files |
| `default` | Used only when neither your shell nor a `use_env` file sets the key. Cannot be combined with `value` |
| `required` | `true`: the key must end up non-empty wherever the service runs, from your shell, a `use_env` file, or a non-empty `value`/`default`. `prod`: under `--prod` the deployment must supply it, like [`prod.require`](#setup-and-prod); its config value still works in development |
| `secret` | `true` hides the value in [`portler env`](/reference/cli/env), in development too, and so does a value that reads it through an [export](#exports). `false` keeps a secret-looking name (`PASSWORD_MIN_LENGTH`) visible under `--prod`, but does not unmask a value read from a secret export, nor a value your shell or a `use_env` file gives instead of `portler.yml`. For `up` it only changes what Portler prints: the value still reaches the process as plain env, and `up k8s` (like a plain [`k8s render`](/reference/cli/k8s-render)) writes it into the Deployment as a plain `value`. `k8s render --prod`/`--release` reads it from the Kubernetes Secret named by `--secret`, and [`compose render`](/reference/cli/compose-render) writes `${KEY:?required}` |
| `description` | Shown next to the key when it is missing |
| `generate` | `true`: in development, when nothing else gives the key a value, Portler generates a random value (32 bytes as hex, 64 characters) once and reuses it. A length from 12 to 256 (`generate: 24`) makes it that many letters and digits instead, for an app that wants a fixed or shorter length. Your shell, a `use_env` file and a `default` win over it, so `{ default: postgres, generate: true }` keeps the known password locally. Under `--prod` and in [`portler start`](/reference/cli/start) the deployment must supply the key, as with `required: prod` (a deployment platform such as Cloudler can generate and keep one). Always secret, unless a value a higher layer sets over it says `secret: false`; cannot be combined with `value` in one entry, and over a lower layer's `value` it replaces that value. `false` turns off a lower layer's `generate` |

A mapping with only `required`, `secret` or `description` sets no value: the key comes from your shell or a `use_env` file, and is forwarded to containers like the keys those files set. `up`, `setup`, `restart` and `start` check `required: true` before anything runs or stops and report every missing key in one error; `env` and `run` print the same report as a warning.

Layers merge per key. A higher layer (the service over the top level, `docker.env` or `k8s.env` over the service, `prod.env` over both) replaces the value or default, while `required`, `secret`, `description` and `generate` stay unless it sets them too: a plain `docker.env` value does not drop `secret: true`, and an entry that only adds metadata (`{ secret: true }`) keeps the value below it. So only a `prod.env` entry with an empty value (`KEY: ''`, `{ value: '' }`) is "left blank" and asks the deployment for the key.

Where a key's value comes from, highest first:

| | Development | `--prod` and `portler start` |
| --- | --- | --- |
| 1 | Values Portler sets (`PORTLER_*`, `port_env`) | Values Portler sets |
| 2 | Config `value` (or a plain value) | Process env (the platform) |
| 3 | `use_env` files | `use_env` files |
| 4 | Your shell | Config `value` or `default` |
| 5 | Config `default` | |
| 6 | A [generated value](#generated-values) | |

A key the deployment must supply (`prod.require`, `required: prod`, `generate` without a `value`, a blank `prod.env` entry) skips the config row under `--prod`; `portler start` never generates a value. Within config, the service's entry beats the top-level one, and the mode's `docker.env`/`k8s.env`/`prod.env` beats both.

### Generated values

A generated value lives in `~/.portler/secrets/<project>-<hash>/<KEY>`, keyed by the project directory. [`portler env --reveal`](/reference/cli/env) shows it.

- **File name:** `<key>.<hash>` for a key with lowercase letters, so they stay apart on macOS. `PORTLER_GLOBAL_DIR` moves the directory.
- **Other checkouts:** a git worktree uses the main checkout's value, and a Workler clone reads the source's before it generates its own (see [git worktrees and clones](/guide/volumes#git-worktrees-and-clones)).
- **[`portler clean`](/reference/cli/clean) keeps it,** so a database volume keeps working with the password it was created with.
- **Your own value:** write it into that file as one line, or set the key in a `use_env` file. Portler makes the file readable only by you, and uses it as written, so it must not contain `${`; a value that is exactly a reference such as `db.port` is resolved like one written in portler.yml.
- **A new value:** delete the file. Changing the length in `portler.yml` keeps the stored value, because a database may already use it.
- **One value per key:** services that generate the same key share one value, so give the key the same length everywhere.
- **A database that already has data:** a database stores its password in its volume when it first starts, so a new value does not reach an existing volume. When you add `generate: true` to a database that already has data, write its current password into that file.
- **With a [preset](#use-presets),** the preset's `default` (`postgres`) stays in development, and only the deployment's value changes.

Portler 0.5 and older refuse `generate:`, and 0.8 and older refuse a length, so everyone working on the project needs a Portler that knows it.

## use (presets) {#use-presets}

`use:` starts a service from a preset: a built-in one by name and version, or a YAML file of your own by path. A preset holds ordinary service keys, so a new database needs no change to Portler.

```yaml
services:
  db:
    use: postgres@18                    # built-in, at a version
    env:
      POSTGRES_DB: shop                 # merges with the preset's env
  search:
    use: ./portler/presets/meili.yml    # a file: relative to the project root
```

| Built-in | Versions | Image | Port | Exports |
| --- | --- | --- | --- | --- |
| `postgres` | 18, 17, 16, 15, 14 | `postgres:<version>-alpine` | 5432 | `database_url` |
| `mysql` | 9.7, 8.4, 8.0 | `mysql:<version>` | 3306 | `database_url` |
| `redis` | 8, 7 | `redis:<version>-alpine` | 6379 | `redis_url` |

Each built-in preset declares a managed volume `@<service>-data`, a readiness command, `share: false` (so [`up --share`](/guide/sharing#what-is-shared) leaves the database on this machine) and env entries with development defaults. The files live in [`presets/`](https://github.com/YJJosh/Portler/tree/main/presets).

- Passwords are marked `secret: true` and `generate: true`: development keeps the default, and under `--prod` and in `portler start` the deployment must supply them, so a production database never falls back to the development password.
- A value the service sets itself in `env`, or in `prod.env` under `--prod`, is used instead (its own `default:` is not).
- A database stores its password when its volume is first created, so a volume made with the development password keeps it until you change it in the database.

- The service's own keys replace the preset's, except `env` and `exports`, which merge key by key (as [env layers](#env-entries) do). A list such as `volumes:` replaces the preset's list.
- Apart from its `@version`, a value is a path when it contains `/` or ends in `.yml`/`.yaml`; anything else is a built-in name.
- `${self.name}` in a preset becomes the service's name when the file loads, so two services using one preset get separate volumes. Other `${self.*}` references resolve later, like in the service itself.
- A preset cannot `use` another preset.
- A built-in preset needs a version: bare `use: postgres` is an error that lists the choices, and so is a version it doesn't list. Portler never picks one, because a data volume may not open with a different version. For a version that isn't listed, keep a listed one in `use:` and set `image:` and `volumes:` on the service yourself. What changing the version does to existing data depends on the database: see [Versions](/guide/databases#versions).
- A version can carry an `end_of_life` date. The built-in Postgres versions and MySQL 8.0 do. MySQL 8.4 and 9.7 have no announced day yet, and one Redis major covers releases with different dates.
- A preset file holds only service keys (and `versions:`); an unknown key in it is an error, as in `portler.yml`.
- A preset of your own can list `versions:` too, a mapping of version to the service keys that differ. `${version}` in the preset becomes the chosen version when the file loads, and the version's keys replace the preset's, except `env` and `exports`, which merge key by key. `@` after a file name picks a version (`./db.yml@2`); an `@` inside a file name doesn't (`./db@2.yml`).

## exports

`exports:` gives a service named values that other services read like a property: `${db.database_url}`. A template can use `${self.*}` properties and `${env.KEY}`, the value the exporting service itself gets for `KEY` (from config, your shell or a `use_env` file). A container gets a variable of your shell (and, under `--prod`, one of a `use_env` file) only when `portler.yml` names the key for it, in `env:` or `prod.require`, so an export of a container needs that too.

```yaml
services:
  db:
    image: postgres:18-alpine
    port: 5432
    env:
      POSTGRES_PASSWORD: { default: dev, secret: true }
    exports:
      database_url: postgres://postgres:${env.POSTGRES_PASSWORD}@${self.address}/app
  api:
    env:
      DATABASE_URL: ${db.database_url}   # right in local, Docker and Kubernetes mode
```

An export resolves for whoever reads it, so `${self.address}` inside it is the address [as the reader sees it](#service-references). A value that reads a `secret: true` key is hidden by `portler env` too. Names use lowercase letters, digits and `_` and cannot hide a built-in property such as `url`. An export cannot use another export, and the env values an export reads cannot use one either, so exports never form a loop. `${env.KEY}` only works inside `exports`.

## projects

`projects:` names other projects on this machine, each with its own repository and `portler.yml`. An env value can then read where one of their services runs:

```yaml
projects:
  api: ../api
services:
  web:
    env:
      API_URL: ${api:server.url}   # service "server" of the project in ../api
```

- **The path** is relative to the folder of this project, with `/` between folders. Absolute paths, `~`, `\` and repository URLs are errors. Which repository belongs there is not Portler's business; a [Workler project group](https://yjjosh.github.io/Workler/guide/project-groups) can hold that.
- **Names** use letters, digits, `_` and `-`. A project and a service may have the same name.
- **What can be read:** `url`, `local_url`, `port`, `host`, `url_host`, `protocol`, `address`, `address_host` and `address_port` of a service (or of `proxy`) that runs there as a local process. Not its exports, env values or containers, so no secret of the other project can end up here.
- **Where:** only in `env:` values. Elsewhere (setup steps, healthchecks, tasks, build args, exports), use the env key: `$API_URL`.
- **Placeholders of other tools** such as `${HOST:example.com}` or `${VAR:-text}` stay text. One that ends in an address property (`${HOST:mail.host}`) is an error in a file with `projects:`; write `$${HOST:mail.host}` for the text.
- **Read only:** Portler never starts, stops or changes the other project. Its `portler.yml` is not read either.
- **In production** the deployment supplies the value, as with `required: prod`: under `--prod`, in `start`, and in every render. For `--prod` it can also stand in the service's [`prod.env`](#prod).

What each command does and which folder it uses: [Values from another project](/guide/services#values-from-another-project).

## tasks

`tasks:` names commands for [`portler run`](/reference/cli/run). A task is a command, or a mapping:

```yaml
tasks:
  psql: docker exec -it ${db.container} psql -U postgres app
  migrate:
    run: pnpm db:migrate
    service: api                 # run with api's env, in api's cwd
    description: Apply database migrations
```

| Key | Meaning |
| --- | --- |
| `run` | Shell command. [References](#service-references) resolve as seen from this machine, like in a healthcheck command |
| `service` | Run with that service's env and in its `cwd`. Without it, the command gets the project's env and `PORTLER_*` values, in the project root |
| `description` | Shown by `portler run` with no name |

Task names use letters, digits, `_`, `:`, `.` and `-`, and cannot be a service name, `docker` or `k8s`.

### A file without services

A project that runs nothing for long, only commands and tools, needs no `services:`:

```yaml
runtime: [java@21, maven@3]
tasks:
  build: mvn -B package
  test: mvn -B test
```

`portler run`, `portler exec`, `portler setup`, `portler env`, `portler lock` and `portler check` work with it. Commands that need a service say so and exit 1:

```text
$ portler up
[portler] error: portler.yml has no services, which this command needs. It only has "tasks:" and "runtime:"; use portler run <task> or portler exec -- <command>
```

`portler ps`, `portler down` and `portler clean` find nothing running. Where `.portler/` exists, they warn that the file has no services and go by what it records, so they still stop what an earlier version of the file started. A file with none of `services:`, `tasks:`, `runtime:` or `setup:` is still an error.

## depends_on

```yaml
depends_on: postgres          # single dependency

depends_on:                   # list form
  - postgres
  - redis

depends_on:                   # mapping form with conditions
  postgres:
    condition: ready          # default; aliases: healthy, service_healthy
  worker:
    condition: started        # don't wait for readiness
```

Unknown dependencies and cycles are rejected at load time. See [Dependencies & readiness](/guide/dependencies).

## healthcheck

```yaml
healthcheck: none             # or false: ready immediately
healthcheck: tcp              # type as a plain string

healthcheck:                  # object form
  type: http                  # none | tcp | http | command; inferred when omitted
  url: http://localhost:${backend.port}/healthz    # for type: http
  command: ./scripts/check.sh # for type: command; alias: test
  timeout_ms: 60000           # default 60000; for a Docker service, from when its container runs
  interval_ms: 500            # default 500
  accept: [200, 401]          # http only: statuses that mean ready (default: any 2xx or 3xx)
```

- **Type:** `command`/`test` present → `command`; `url` present → `http`; otherwise `tcp`. `ready:` is an alias for `healthcheck:`.
- **Default:** a service with a `port` gets a TCP check on the assigned port. A `transport: udp` port gets no check, since Portler cannot probe it without speaking the app's protocol (use a `command` check for that).
- **What each type needs:** an explicit `command` check requires a command, an explicit `tcp` check requires a service port that is not UDP only, and an `http` check requires either a URL or a service port that is not UDP only.
- **`http` status:** a 2xx or 3xx response counts as ready; a 401 or 404 does not (the server is up, but the route or the credentials are not), unless `accept:` lists the statuses that count, for example `accept: [200, 404]`.
- **`url`** must be a full `http://` or `https://` one with a host: a path alone (`/health`), a url without a scheme (`healthz`, `localhost:3000/health`), another scheme (`ftp://`) or no host (`http:///health`) is refused when the file loads; write `http://localhost:${self.port}/health`, or leave `url` out to check the port. A url that starts with a reference (`${api.url}/health`) or is exactly one (`api.url`) is checked once it resolves: if it is no such URL then, `up` fails at once instead of waiting for the timeout.
- **Timings** (`timeout_ms`, `interval_ms`; aliases `timeoutMs`, `intervalMs`) must be positive and no greater than `2147483647`ms (Node clamps larger timers to 1ms).
- **Containers:** for services that run in a container, the connection must also stay open for a moment (200 ms) or the peer must send something, because Docker's port proxy accepts connections even while nothing listens inside the container and never sends data itself; a `timeout_ms` shorter than that can never pass for a container whose listener stays silent.

## build

```yaml
build: apps/api               # string: the build context

build:                        # object form
  context: .                  # default .
  dockerfile: apps/api/Dockerfile   # resolved relative to context
  target: dev                 # multi-stage build target
  args:                       # build args (mapping or KEY=value list)
    NODE_VERSION: 22
```

A `dockerfile:` on the service itself takes precedence over `build.dockerfile`. Built images default to the name `portler-<project>-<hash>-<service>`.

Build arg names must be variable names (letters, digits and `_`, not starting with a digit), and not a name the `docker` or `podman` command reads itself:

- `PATH`, `HOME`, `BUILDX_*`;
- for Docker: `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, `DOCKER_TLS*`, `DOCKER_CERT_PATH`, `DOCKER_API_VERSION`, `DOCKER_BUILDKIT`, `DOCKER_DEFAULT_PLATFORM`, `DOCKER_CONTENT_TRUST*`, `DOCKER_CLI_*` and `DOCKER_CUSTOM_HEADERS`;
- for Podman: `CONTAINER_HOST`, `CONTAINER_CONNECTION`, `CONTAINER_SSHKEY`, `CONTAINER_PASSPHRASE`, `CONTAINERS_*`, `REGISTRY_AUTH_FILE`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME` and `XDG_DATA_HOME`.

Portler hands the values of build args to `docker build` through its environment, never on the command line, so `ps` never shows them. A value still ends up in the image's history, so don't pass a real secret as a build arg.

## volumes

```yaml
volumes:
  - ./data:/data                                # bind mount, resolved from the project dir
  - '@postgres-data:/var/lib/postgresql/data'   # Portler-managed named volume
  - myvolume:/somewhere                         # plain Docker named volume
```

Normal Docker syntax is supported. A source starting with `@` declares a [Portler-managed volume](/guide/volumes) named `portler-<project>-<hash>-<name>`; managed names are slugged (`a-z0-9_.-`), must contain an ASCII letter or digit, and must not contain `--`. Two differently written names that normalize to the same slug are rejected rather than silently sharing data.

## docker (mode override) {#docker-mode-override}

Configures how the service runs under `portler up docker` **only** — plain `up` ignores it:

```yaml
docker: true                  # containerize with the top-level Docker config (or the image built from runtime:)
docker: node:22-alpine        # string: an image

docker:                       # object: full Docker config
  image: node:22-alpine
  build: {context: ., dockerfile: Dockerfile}
  container_name: my-api
  volumes: ['@data:/data']
  command: node server.js
  env:                        # merged OVER the service env in Docker mode
    DATABASE_URL: postgres://app:app@postgres:5432/app
```

In Docker mode, containers share the project network and reach each other by service name (`postgres:5432`).

## k8s

Configures the service under `portler up k8s` / `portler k8s render` **only**:

```yaml
k8s: true                     # defaults, no overrides

k8s:
  env:                        # in-cluster overrides (k8s DNS names); alias: environment
    DATABASE_URL: postgres://app:app@postgres:5432/app
  volume: 1Gi                 # string shorthand for size

k8s:
  volume:
    size: 1Gi                 # required (PVC size)
    mount_path: /var/lib/postgresql/data   # default: first Docker volume's container path, or /data
```

`k8s.volume` creates one PVC named `<service>-data`, mounted whole at `mount_path` (alias `mountPath`; default: the first Docker volume's path, else `/data`). Every other `@name` volume of the service, not at or under that path, becomes its own 1Gi PersistentVolumeClaim, mounted at its container path. A PVC two services or volume names would share, bind mounts and plain Docker volume names are not mounted in Kubernetes mode, with a warning.

The number of copies (`replicas`) is not a key: `up k8s` runs one pod per service, and in a real cluster you [set the number there](/guide/kubernetes#number-of-copies).

Resources, the pod's user and the Pod Security settings are not keys either: they differ between a laptop and each cluster, so whoever deploys passes them to [`k8s render`](/reference/cli/k8s-render#why-these-are-flags) as flags. An image Portler [builds from `runtime:`](/guide/runtimes#in-docker-and-kubernetes-mode) runs restricted as user 10001 without any of them, in `up k8s` too; see [Security settings](/reference/cli/k8s-render#security-settings).

See [Kubernetes mode](/guide/kubernetes).

## proxy

```yaml
proxy:
  host: 127.0.0.1             # optional bind override; default: root host
  trusted_proxies: []          # exact IPv4/IPv6 source IPs of trusted edges; no implicit loopback trust
  port: auto                  # "auto" (or omitted) = Portler picks; a number is preferred when free
  allowed_hosts:              # optional: extra Host headers the proxy answers for
    - myapp.test
  routes:                     # at least one route required
    /api: backend             # prefix -> service name
    /: frontend
```

- Prefixes must start with `/`; a trailing slash is ignored (`/api/` ≡ `/api`).
- Longest prefix wins, respecting path segment boundaries; the prefix is **not** stripped before forwarding.
- Every route must target a known service that declares a `port`.
- Duplicate prefixes are an error.
- `host` overrides only the proxy bind address (default: root `host`), not backend binds or advertised URLs. Use root `host: 127.0.0.1` with `proxy.host: 0.0.0.0` to expose one app endpoint while retaining loopback backend assignments. The listener remains plain HTTP; terminate TLS at a separate edge.
- `trusted_proxies` is an array of exact IPv4/IPv6 peer addresses, default `[]`. See the [full forwarding/trust policy](/guide/proxy#behind-a-tls-edge) before enabling trust.
  - No hostnames, wildcards, CIDRs, ports, or scope identifiers; loopback is not implicitly trusted. Equivalent IPv6 and IPv4-mapped IPv6 identities match.
  - Only allowlist controlled edges that **sanitize client forwarding headers**.
  - Trusted peers may supply a single `http`/`https` scheme, a valid allowed hostname authority, and an IP-only client chain. Portler validates each independently, appends the socket IP to a valid chain, and otherwise falls back to socket/checked `Host` metadata.
  - Untrusted incoming metadata is discarded. `Forwarded`, `X-Real-IP`, and unsupported `X-Forwarded-*` headers are always removed, identically for HTTP and WebSocket upgrades.
- `allowed_hosts` (alias `allowedHosts`) extends the `Host` headers the proxy accepts. Loopback names (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`), the project's `url_host` and, with [`up --share`](/guide/sharing), the shared addresses and MagicDNS name are always allowed; everything else gets a `403`. See [DNS-rebinding protection](/guide/proxy#allowed-hosts-dns-rebinding-protection).

See [Proxy: one project URL](/guide/proxy).

## Service references

Env values (top-level and per-service) can reference other services, either as the whole value (`backend.url`) or interpolated (`${postgres.port}`).

- **Properties:** `url`, `local_url`, `port`, `host`, `url_host`, `protocol`, `desired_port`, `container`, `image`, `name`, `address`, `address_host`, `address_port`, plus the service's [exports](#exports).
- **`self`** names the service whose env, setup, healthcheck or exports it is (`${self.port}`).
- **`${project:service.property}`** reads the address of a service in another project; see [projects](#projects).
- **`${portler.checkout_id}`** is an id of this checkout, different in each worktree or clone ([one value per checkout](/guide/services#one-value-per-checkout)); `portler` is no service's name.
- **Escaping:** `$${a.b}` gives the text `${a.b}` instead of resolving it. In an env value (and a build arg or export), `${}` and a `${a.b` with no `}` before the next `$` are errors; write `$${}` or `$${a.b` for that text. Commands (`setup`, `healthcheck`, `tasks`) pass them on as written, `$${}` too, since a shell or script may mean them. Any other `$$` stays as written.

`address` is `host:port` as the reader sees it:

| Reader | `address` |
| --- | --- |
| A process on your machine (including setup steps, healthcheck commands and `portler run`) | `localhost:<assigned port>` |
| A container on the project network, or a pod in [Kubernetes mode](/guide/kubernetes) | `<service>:<port>` |
| A container reaching a local process | `host.docker.internal:<assigned port>` |

- `url`, `port` and `host` are the host-side values while Portler runs the project and in a plain `k8s render`. `compose render` and `k8s render --prod` or `--release` allocate no host ports, so there they, `url_host` and `local_url` are the in-network ones (`http://<service>:<port>`), like `address`. See [Services & environment](/guide/services#one-address-for-every-mode).
- With [`up --share`](/guide/sharing#references-between-services), `url` and `url_host` give the shared address and `local_url` the one this machine uses; without it `local_url` equals `url`.

See [Services & environment](/guide/services#service-references).

On native Linux Docker, Portler adds a `host.docker.internal:host-gateway` mapping. A local process reached from a container must listen on an interface reachable from the Docker bridge (for example `0.0.0.0`), not only loopback. Keep the host firewall restricted as appropriate. Docker Desktop supplies its own host gateway.

## Complete example

```yaml
name: shop                      # stable names under --prod
runtime: node@24                # installed by Portler, first on PATH

setup: npm install
prod:
  setup:
    - npm ci
    - npm run build
  env:
    NODE_ENV: production
  require: [SESSION_SECRET]     # the deployment must supply it

use_env: .env
prefer_declared_port: false
port_range: {start: 51000, end: 59999}

tasks:
  psql: docker exec -it ${postgres.container} psql -U postgres app

proxy:
  port: auto
  routes:
    /api: backend
    /: frontend

services:
  postgres:
    use: postgres@18              # image, port, volume, healthcheck, exports.database_url
    env:
      POSTGRES_PASSWORD: { default: app, secret: true }
    k8s:
      volume: 1Gi

  backend:
    command: npm run dev
    prod:
      command: npm start
      setup: []
      env:
        LOG_LEVEL: info
        PUBLIC_ORIGIN: https://app.example.com   # Portler's proxy runs only under `up`
    cwd: backend
    port: 4000
    port_env: PORT
    depends_on:
      - postgres
    healthcheck:
      url: http://localhost:${self.port}/health
    setup:
      - npm run generate
      - run: npm run migrate
        watch: [migrations]
    env:
      DATABASE_URL: ${postgres.database_url}   # localhost:<port>, postgres:5432 in a container
      PUBLIC_ORIGIN: proxy.url
      SESSION_SECRET: { required: true, secret: true, description: "Any long random string" }
    docker:
      build:
        context: .
        dockerfile: apps/api/Dockerfile
    k8s: true

  frontend:
    command: npm run dev
    cwd: frontend
    port: 3000
    port_env: PORT
    depends_on:
      - backend
    env:
      VITE_API_URL: backend.url
```
