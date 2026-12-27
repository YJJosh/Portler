# Getting started

## Install

Install the standalone binary, which needs no Node.js:

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/YJJosh/Portler/releases/latest/download/install.sh | sh
```

Or, with Node.js `>= 22.6`, the npm package: `npm install -g portler`. [Install](/guide/install) has the details.

Docker is only required if you use Docker services, and `kubectl` plus a local cluster only for [Kubernetes mode](/guide/kubernetes).

## Create a portler.yml

Run `portler init` in your project root:

```bash
portler init
```

For a Next.js, Nuxt, Vite, Astro, React Router or Node.js project it writes a `portler.yml` that fits, with the database the app uses ([what it recognizes](/reference/cli/init#what-it-recognizes)). In any other folder it writes this sample (shown here without its comment lines):

```yaml
use_env: .env

services:
  postgres:
    use: postgres@18

  backend:
    command: npm run dev
    cwd: backend
    port: 4000
    port_env: PORT
    depends_on:
      - postgres
    env:
      DATABASE_URL: ${postgres.database_url}
      CORS_ALLOWED_ORIGIN: frontend.url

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

Adapt it to your project: each entry under `services:` is one process (or container) with a `command`, an `image` or a [preset](/guide/databases) (`use: postgres@18`), a `port` (the port inside a container; on this machine Portler picks a free one unless [`prefer_declared_port`](/guide/ports) is set), and its environment.

Portler refuses a key it does not know and names the closest one. As a newer Portler may know the key, the error also says [how to update](/reference/versions#when-a-project-needs-another-portler).

::: warning Env files and folders must exist
The sample lists `use_env: .env`, and every file listed in `use_env` is required — `portler up` fails with an error when one is missing. Create it first (`touch .env`) or remove the `use_env` line if you don't need it. The same goes for each service's `cwd:` folder (`backend/`, `frontend/` here): `init` does not create them.
:::

## Start the stack

```bash
portler up
```

Portler assigns a free port to every service, prints a table, and starts everything in dependency order:

```text
SERVICE   PORT   URL
--------  -----  ----------------------
postgres  51234  http://localhost:51234
backend   51235  http://localhost:51235
frontend  51236  http://localhost:51236
```

What happened here:

- **`postgres`** uses the built-in `postgres` preset, which gives it an image (`postgres:18-alpine`), a managed volume and a healthcheck, so it runs as a Docker container. Its container port `5432` is mapped to the assigned host port `51234`.
- **`backend`** received `PORT=51235` (via `port_env`) and `DATABASE_URL=postgres://postgres:postgres@localhost:51234/app` — the preset's `database_url` export resolved to the assigned port. Under `portler up docker`, where the backend runs in a container too, the same reference gives `postgres:5432`.
- **`frontend`** received `VITE_API_URL=http://localhost:51235` — `backend.url` resolved to the backend's full URL.
- Startup order respected `depends_on`: postgres passed its healthcheck before the backend started, and the backend answered on its port before the frontend started.

Press `Ctrl+C` to stop everything, or run in the background:

```bash
portler up -d       # detached
portler ps          # what's running?
portler logs backend --follow
portler down        # stop everything
```

## Everyday commands

| Command | What it does |
| --- | --- |
| `portler up [-d]` | Start all services (optionally detached) |
| `portler up backend` | Start one service (plus its dependencies) |
| `portler down` | Stop services started by Portler (`down -a`: list what runs in every project; `--yes` stops it) |
| `portler restart [service]` | Restart in the background, keeping ports when possible |
| `portler ps` | Show running services with pid, port, URL (`ps -a`: every project on this machine) |
| `portler logs [service] [--follow]` | Show captured output of detached services |
| `portler ports` | Show assigned ports, also while nothing runs |
| `portler env <service>` | Print the resolved env for one service (secrets, such as the password in `DATABASE_URL`, show as `***`; add `--reveal`) |
| `portler clean` | Remove `.portler/` runtime files and release ports |

See the [CLI reference](/reference/cli/) for every command and flag.

## A complete example

A web app with a database, setup steps, a production command and tasks:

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

Run it in any mode, and run its tasks:

```bash
portler up                          # start everything in the foreground
portler run migrate                 # run a task with backend's env
portler up docker -d                # the same stack, every service in a container
portler up k8s -d                   # the same stack in a local Kubernetes cluster
portler up --prod -d                # with the prod: overrides
```

On `portler up`:

- Portler installs Node 24 if missing and puts it first on `PATH` for `setup`, `command`, and `tasks`.
- Every service gets a free host port passed via `port_env`, so multiple projects and checkouts run side by side.
- Postgres runs in Docker with the managed `@postgres-data` volume. `${postgres.database_url}` resolves to its assigned port locally, or `postgres:5432` inside containers under `portler up docker`.
- `npm install` runs while `node_modules` is absent; `npm run codegen` runs again when `api.yaml` changes.
- `backend` starts after Postgres passes its healthcheck, and `frontend` after `backend`'s HTTP check passes.
- The proxy serves the stack on one `project url`, forwarding `/api` to `backend` (path unchanged) and `/` to `frontend`, including WebSockets.

## The runtime directory

Portler writes runtime state to `.portler/` in your project, together with a `.gitignore` that keeps git away from all of it, so you don't need to add anything to your own `.gitignore`. If teammates use Portler 0.6 or older, which does not write that file, add `.portler/` to your `.gitignore` too. See [Generated files](/reference/generated-files) for what lives there.

## Where to go next

- [Services & environment](/guide/services) — references like `backend.url`, `.env` loading, and the generated `PORTLER_*` variables.
- [Ports](/guide/ports) — how assignment works and how to steer it.
- [Docker services](/guide/docker) — images, builds, container ports, and Docker mode.
- [Proxy](/guide/proxy) — put the whole stack behind one URL.
- [Agent skill](/guide/agent-skill) — teach your coding agent to use Portler.
