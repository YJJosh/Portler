# Runtimes

`runtime:` names the tools a project needs, such as Node 24. Portler has [mise](https://mise.jdx.dev) install them and puts them first on `PATH` for the commands it runs, so a fresh machine needs no `nvm use` or `pyenv install` first, and no second config file.

```yaml
runtime: node@24

services:
  api:
    command: npm run dev
    port: 4000
    port_env: PORT
    setup:
      - run: npm install
        if_missing: node_modules

  worker:
    runtime: python@3.13       # this service also gets Python
    command: python worker.py
```

`portler up` installs Node 24 if it is missing, then runs `npm install` and `npm run dev` with it, whatever Node the shell has.

## Entries

An entry is `tool@version`: one entry, or a list such as `[node@24, pnpm@10]`. Both parts go to mise as written:

- The tool is a name from [mise's registry](https://mise.jdx.dev/registry.html) (`node`, `python`, `go`, `bun`, `pnpm`, …) or a full mise name such as `github:owner/repo` or `npm:prettier`.
- The version is required, as with [presets](/guide/databases#versions). `node@24` means the newest Node 24 that mise has installed, or the newest release when none is. `node@24.11.0` pins one release, and mise's other selectors work too (`node@lts`, `node@lts/jod`).

A service gets the top-level entries plus its own. An entry of its own replaces a top-level entry for the same tool, so `runtime: node@22` on one service keeps the rest of the project on the top-level Node. Tools are matched by the name as written: `nodejs@22` does not replace `node@24`, so use one spelling per tool.

## What runs with the tools

Everything Portler runs on this machine for the service:

| Command | Runs with |
| --- | --- |
| A service's `command` (`up`, `restart`, `start`) | The service's entries |
| A service's `setup` steps that run on this machine | The service's entries |
| The healthcheck command of a service that runs as a process | The service's entries |
| Top-level `setup` steps | The top-level entries |
| A task (`portler run`) | Its `service`'s entries, or the top-level ones |

A container service's healthcheck command runs on this machine without the tools; it usually calls `docker exec`.

The tools come first on `PATH`, so a child process (`npm` starting `node`) finds the same version. Variables a tool needs, such as `GOROOT`, are set as well and replace values from your shell or env files.

A missing tool is downloaded before anything starts, and the download shows with a `[runtime]` prefix. mise ends it with a hint to run `mise use <tool>`; that is for mise's own config files and not needed here. Later runs take a few milliseconds.

## mise

Install mise once per machine ([instructions](https://mise.jdx.dev/installing-mise.html)), for example with `brew install mise`. It needs no shell setup for Portler. That includes a deploy platform that runs `portler setup --prod` or `portler start`. Without `runtime:` in `portler.yml`, Portler never calls mise.

Portler runs mise with `--no-config`, so a `mise.toml`, a `.tool-versions` file or mise's global config is not read: what `portler.yml` names is all that gets installed, and no file in a cloned repository can make mise run something else. Settings mise takes from `MISE_*` environment variables still apply.

## In Docker and Kubernetes mode

`portler up docker` and `portler up k8s` run every service in a container. A service with a `runtime` and a `command` needs no Docker config for that: Portler builds an image from what `portler.yml` already says.

| In `portler.yml` | In the image |
| --- | --- |
| `runtime` | Installed by mise |
| The project folder | Copied to `/app` |
| Top-level `setup` steps | Run in `/app`, with the top-level entries |
| The service's `setup` steps | Run in the service's `cwd`, with the service's entries |
| `command` (`prod.command` under `--prod`) | What the container runs |

The service then behaves like any other [Docker service](/guide/docker): `port` is the port inside the container, references such as `${db.address}` resolve to the in-network address, and the app has to listen on `0.0.0.0`.

A service with `image`, `build`, `dockerfile`, `volumes`, `type: docker` or a `docker:` block is a Docker service of its own and uses that instead: nothing is generated for it.

### Setup steps run in the build

- The service's `setup` steps run while the image builds, not on this machine. An `if_missing` step runs when its path is not in the image.
- Top-level `setup` steps run in the image too. `up docker` also still runs them on this machine, as before; `up k8s` runs no setup on this machine.
- The steps get no env from `portler.yml` and cannot reach other services, so a step that needs a running database (a migration) fails there. Give that service a `docker:` block, or run the step as a [task](/reference/configuration#tasks).
- `--no-setup` does not skip them: they are part of the image. With [`--image`](/guide/docker#prebuilt-images) nothing is built, and the steps are expected to be in the pinned image.

### What is left out of the image

The project's own `.dockerignore` applies. Portler adds `.git`, `.portler`, every `node_modules` folder, every `.env` and `.env.*` file except `.env.example`, the paths `if_missing` steps create and the `use_env` files, so a host build or an env file with secrets is not copied in. Env values reach the container when it starts, as for every Docker service. A secret kept in a file with another name needs a line in `.dockerignore`. A `!` line there brings an env file back in, such as `!.env.production` for one that is committed on purpose; the `use_env` files stay out either way.

### Limits

- The image is built on `debian:13-slim` with `git` and CA certificates. A step that needs a compiler or system library fails; use your own `dockerfile` then.
- Every change to the project runs the setup steps again in the next build. A hand-written Dockerfile can cache an install step better.
- The tools are on `PATH` in a login shell, which is how Portler runs the command. For `docker exec`, use `docker exec <container> sh -lc '<command>'`.
- The Dockerfile is written to `.portler/build/<service>.Dockerfile` on every build, so read it there but do not edit it.

## Checking versions

[`portler check`](/reference/cli/check) looks up every `runtime` entry for known security advisories and lists the [`end_of_life`](/guide/databases#end-of-life) dates of the project's presets.
