# Runtimes

`runtime:` names the Node.js or Go version a project needs. Portler downloads it, checks it and puts it first on `PATH` for the commands it runs. A fresh machine needs no `nvm use`, no version manager and no second config file.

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
    runtime: go@1.27           # this service also gets Go
    command: go run ./cmd/worker
```

`portler up` installs Node 24 if it is missing, then runs `npm install` and `npm run dev` with it, whatever Node the shell has.

## Entries

An entry is `tool@version`: one entry, or a list such as `[node@24, go@1.27]`.

| Tool | Versions | From |
| --- | --- | --- |
| `node` | `24`, `24.11`, `24.11.0`, or `lts` | [nodejs.org/dist](https://nodejs.org/dist/) |
| `go` | `1.27`, `1.27.4` | [go.dev/dl](https://go.dev/dl/) |

- The version is required, as with [presets](/guide/databases#versions). A prefix (`24`, `1.27`) means the newest release in that line, and `lts` the newest Node.js LTS release. A full version pins one release. A prerelease (`1.28rc1`) only works as an exact version.
- Other tools (pnpm, Python, …) go in a [setup step](/guide/setup-and-production), or in your own Dockerfile.

A service gets the top-level entries plus its own. An entry of its own replaces a top-level entry for the same tool, so `runtime: node@22` on one service keeps the rest of the project on the top-level Node.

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

The tools come first on `PATH`, so a child process (`npm` starting `node`) finds the same version. Go also gets `GOROOT`, which replaces a value from your shell or env files, and `GOTOOLCHAIN=local` unless you set `GOTOOLCHAIN` yourself, so a `toolchain` line in `go.mod` cannot switch to another Go.

## Downloads and the cache

A missing version is downloaded before anything starts, with a `[portler] runtime:` line on stderr. Later runs take a few milliseconds.

1. Portler reads the tool's release list: `index.json` on nodejs.org, the JSON list on go.dev. It keeps the list for a day.
2. It picks the newest release that matches the entry and has a build for this machine.
3. It downloads the `.tar.gz` over HTTPS and compares its SHA-256 with the checksum the project publishes: `SHASUMS256.txt` for Node.js, the release list itself for Go. A mismatch installs nothing.
4. It unpacks the archive with its own reader, which refuses any path or link that would land outside the runtime's folder.

Installs live in `~/.portler/runtimes/<tool>/<version>-<os>-<arch>/`, shared by every project on the machine ([`PORTLER_GLOBAL_DIR`](/reference/environment#variables-portler-reads) moves it). Two commands that need the same version at once download it once. To free space, delete a version's folder while nothing uses it. A crashed or interrupted install leaves a lock the next run takes over after 15 seconds, and a download folder in `.staging/` that is removed after a day.

`npm install -g` writes into the shared Node.js folder, so a global package is there for every project using that version. Prefer project dependencies and `npx`.

Without a network:

- An installed exact version (`node@24.11.0`) needs no network at all.
- For a prefix such as `node@24`, Portler uses the release list from earlier today; when it has none and cannot fetch one, it runs the newest installed match and says so.
- A version that is not installed needs the network.

Linux (glibc, and musl where Node.js publishes a build) and macOS are supported, on x64 and arm64.

### What is checked, and what is not

The archive's checksum comes from the same site as the archive, over HTTPS. That catches a broken or swapped download on the way, but not a compromised release site. Portler does not check the Node.js release signatures (GPG). `PORTLER_NODE_MIRROR` and `PORTLER_GO_MIRROR` point at a mirror with the same layout, such as a company proxy. Plain `http` is only accepted for `localhost`, never as a redirect from `https`, and a mirror URL cannot carry a login (`https://user:pass@…`). An image built for `up docker` or `up k8s` downloads inside Docker, where only `https` works, so a `localhost` mirror serves local runs only.

Portler's downloads do not use `HTTPS_PROXY`. Behind a proxy that requires it, use a mirror.

## In Docker and Kubernetes mode

`portler up docker` and `portler up k8s` run every service in a container. A service with a `runtime` and a `command` needs no Docker config for that: Portler builds an image from what `portler.yml` already says.

| In `portler.yml` | In the image |
| --- | --- |
| `runtime` | Downloaded and checked in the build, under `/opt/portler/runtimes` |
| The project folder | Copied to `/app` |
| Top-level `setup` steps | Run in `/app`, with the top-level entries |
| The service's `setup` steps | Run in the service's `cwd`, with the service's entries |
| `command` (`prod.command` under `--prod`) | What the container runs |

Portler resolves each entry on this machine first, so the image gets the same version that runs here. It writes that version's Linux download URLs and checksums for amd64 and arm64 into the Dockerfile, and the build runs `curl`, `sha256sum -c` and `tar`. Nothing from Portler is in the image. Portler keeps the release list and the checksums it read, so only the first build of a version needs the network on this machine (the build itself downloads unless Docker has the layer cached).

The service then behaves like any other [Docker service](/guide/docker): `port` is the port inside the container, references such as `${db.address}` resolve to the in-network address, and the app has to listen on `0.0.0.0`.

The image runs as user 10001, not root, like your commands on this machine. The setup steps run as that user too, so they cannot `apt-get install`; `/app`, `HOME` (`/home/app`) and the runtimes belong to it, so `npm install -g` still works. In Kubernetes mode such a service runs with the [restricted](/reference/cli/k8s-render#security-settings) settings by default.

A service with `image`, `build`, `dockerfile`, `volumes`, `type: docker` or a `docker:` block is a Docker service of its own and uses that instead: nothing is generated for it.

### Setup steps run in the build

- The service's `setup` steps run while the image builds, not on this machine. An `if_missing` step runs when its path is not in the image.
- Top-level `setup` steps run in the image too. `up docker` also still runs them on this machine, as before; `up k8s` runs no setup on this machine.
- The steps get no env from `portler.yml` and cannot reach other services, so a step that needs a running database (a migration) fails there. Give that service a `docker:` block, or run the step as a [task](/reference/configuration#tasks).
- `--no-setup` does not skip them: they are part of the image. With [`--image`](/guide/docker#prebuilt-images) nothing is built, and the steps are expected to be in the pinned image.

### What is left out of the image

The project's own `.dockerignore` applies. Portler adds `.git`, `.portler`, every `node_modules` folder, every `.env` and `.env.*` file except `.env.example`, the paths `if_missing` steps create and the `use_env` files, so a host build or an env file with secrets is not copied in. Env values reach the container when it starts, as for every Docker service. A secret kept in a file with another name needs a line in `.dockerignore`. A `!` line there brings an env file back in, such as `!.env.production` for one that is committed on purpose; the `use_env` files stay out either way.

### Limits

- The build needs BuildKit (the default of current Docker), because only BuildKit reads the ignore file Portler writes next to the Dockerfile; Portler sets `DOCKER_BUILDKIT=1` for it, so a Docker without BuildKit fails the build instead of copying env files in.
- The image is built on `debian:13-slim` with `git`, `curl` and CA certificates. A step that needs a compiler or system library fails; use your own `dockerfile` then.
- Every change to the project runs the setup steps again in the next build. A hand-written Dockerfile can cache an install step better.
- The tools are on `PATH` in a login shell, which is how Portler runs the command. For `docker exec`, use `docker exec <container> sh -lc '<command>'`.
- The Dockerfile is written to `.portler/build/<service>.Dockerfile` on every build, so read it there but do not edit it.

## Checking versions

[`portler check`](/reference/cli/check) looks up the version every `runtime` entry resolves to: known advisories on OSV.dev, a newer security release, and its end-of-life date. It also lists the [`end_of_life`](/guide/databases#end-of-life) dates of the project's presets.
