# Runtimes

`runtime:` names the language versions a project needs: Node.js, Go, Python, Java with Maven or Gradle, Rust, Ruby, Bun, Deno, .NET, Zig, Erlang or Elixir, and tools published as release files on GitHub, GitLab, or Codeberg. Portler downloads each tool, verifies it, and puts it first on `PATH` for the commands it runs. A fresh machine needs no `nvm use`, no version manager, and no second config file.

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

`portler up` installs Node 24 if it is missing, then runs `npm install` and `npm run dev` with it, whatever Node your shell has.

## Entries

Write a single `tool@version` entry or a list such as `[node@24, go@1.27]`.

A service inherits the top-level entries plus its own. A service entry for the same tool replaces the top-level one, so `runtime: node@22` on one service keeps the rest of the project on the top-level Node.

### Version format

- **Version is required**, just like [database presets](/guide/databases#versions).
- **Prefixes** (`24`, `1.27`) select the newest release in that line. `lts` selects the newest Node.js LTS release.
- **Full versions** (three numbers) pin one release: `erlang@27.3.4` is OTP 27.3.4, not 27.3.4.21.
- **Prereleases** match only as exact versions, written as the tool writes them: `go@1.28rc1`, `gradle@9.1.0-rc-1`, `maven@4.0.0-rc-7`.

### Supported tools

| Tool | Versions | Builds | musl | macOS |
| --- | --- | --- | --- | --- |
| `node` | `24`, `24.11`, `24.11.0`, `lts` | [nodejs.org](https://nodejs.org/dist/) | x64 only, and not for every release | Yes |
| `go` | `1.27`, `1.27.4` | [go.dev](https://go.dev/dl/) | Yes | Yes |
| `python` | `3`, `3.13`, `3.13.5` | [python-build-standalone](https://github.com/astral-sh/python-build-standalone), as uv and mise use | Yes (on arm64 not for every exact release; a prefix such as `3.13` finds one) | Yes |
| `java` | `21`, `21.0.9`, `corretto-21`, `zulu-17`, `8u442` | Each vendor's JDK, listed by [mise-java](https://mise-java.jdx.dev) | Some vendors | Yes |
| `maven` | `3`, `3.9`, `3.9.9` (3.9.1 and later) | [Maven Central](https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/), where the Maven wrapper gets it | Yes | Yes |
| `gradle` | `9`, `8.14`, `8.14.3` (every release, back to 0.7) | [services.gradle.org](https://services.gradle.org/distributions/), where the Gradle wrapper gets it | Yes | Yes |
| `rust` | `1`, `1.83`, `1.83.0` | [static.rust-lang.org](https://static.rust-lang.org), as rustup installs it | Yes | Yes |
| `ruby` | `3`, `3.4`, `3.4.5` (3.2.1 and later) | [jdx/ruby](https://github.com/jdx/ruby), as mise installs it | No | Apple silicon |
| `bun` | `1`, `1.2`, `1.2.20` | [GitHub releases](https://github.com/oven-sh/bun/releases) | 1.1.35 and later | Yes |
| `deno` | `2`, `2.5`, `2.5.0` (2.0.1 and later) | [GitHub releases](https://github.com/denoland/deno/releases) | No | Yes |
| `dotnet` | `10`, `10.0`, `10.0.100` (SDK) | [Microsoft](https://dotnet.microsoft.com/download/dotnet) | Yes, with `icu-libs` | Yes |
| `zig` | `0.14`, `0.14.1` | [ziglang.org](https://ziglang.org/download/) | Yes | Yes |
| `erlang` | `28`, `28.1`, `28.1.1` | [Hex.pm builds](https://builds.hex.pm) on Linux, [erlef/otp_builds](https://github.com/erlef/otp_builds) on macOS | No | Yes |
| `elixir` | `1.18`, `1.18.4`, `1.18.4-otp-27` | [Hex.pm builds](https://builds.hex.pm) | Yes | Yes |
| `swift` | `6`, `6.0`, `6.0.3` | [swift.org](https://www.swift.org/install/linux/), a build per Linux distribution | No | No: use Xcode's |

Need another tool (such as `pnpm`)? Install it in a [setup step](/guide/setup-and-production), put it in your own Dockerfile, or pull it from [a project's releases](#tools-from-a-project-s-releases) or [`mise:`](#any-tool-mise-installs).

::: details musl Linux (Alpine)
On musl Linux (Alpine), an entry for a tool with no musl build (`musl: No` in the table above) stops with an error saying the tool has none, whatever the version. Use a glibc base image such as Debian, or rely on the system's own tool without a `runtime:` entry for it.
:::

::: details Java vendors
- `java@21` installs Eclipse Temurin.
- For another vendor, put its name first: `corretto`, `zulu`, `liberica`, `microsoft`, `oracle`, `sapmachine`, `semeru`, `graalvm-community`, and the others [mise-java](https://mise-java.jdx.dev) lists.
- The number after the vendor is the vendor's own, matched as mise matches it: `zulu-17` is Zulu 17.x (Java 17), and `corretto-8` picks the newest Corretto 8.
- Portler installs the plain JDK (no JavaFX or CRaC builds), and only builds that have a SHA-256, SHA-512, or SHA-1 checksum.
- `JAVA_HOME` is set to the installed JDK.
:::

::: details Maven, Gradle, and project wrappers
**Listing Java alongside Maven or Gradle**

- Maven and Gradle run on Java, so list both: `[java@21, maven@3]` or `[java@21, gradle@9]`.
- Without a `java` entry, they use the shell's Java (`JAVA_HOME` or `java` on `PATH`). That suits a machine with a pre-configured JDK, such as one with a company CA in its trust store. If neither exists, Portler warns before running the command.
- A [generated Docker or Kubernetes image](#in-docker-and-kubernetes-mode) has no Java of its own, so the `java` entry is required there.
- A JDK trusts only the CAs in its own `cacerts` file. Portler's `java` does not read `PORTLER_CA_CERTS` or `ca_certs`. Behind a proxy with a company CA, import that CA into the JDK (`keytool -importcert -cacerts`) or use a shell JDK that already has it.

**Gradle versions and compatibility**

- `gradle@8.10` selects the newest 8.10.x (like Go's `1.27`); `gradle@8.10.0` pins Gradle 8.10 itself.
- Gradle installs its `-bin` distribution (without sources and docs). Every release Gradle lists is offered, back to 0.7.
- Each Gradle version supports only certain Java versions (see Gradle's [compatibility matrix](https://docs.gradle.org/current/userguide/compatibility.html)); Gradle 9 requires Java 17 or later. Portler does not check this pairing: a mismatch fails inside Gradle when it runs (in Docker mode, during the image build).

**Maven versions**

- Maven 4 is currently a prerelease, so only an exact version selects it (`maven@4.0.0-rc-7`).
- Maven releases before 3.9.1 are not offered: Maven Central has no SHA-512 for them (only SHA-1 and MD5), 3.6 and older are signed with keys Portler cannot check, and 3.8 and older no longer receive fixes. Use the project's wrapper for those.

**Project wrappers (`mvnw` and `gradlew`)**

- A committed wrapper picks and downloads its own Maven or Gradle; Portler leaves it alone.
- With a wrapper, list only `java@…` and run `./mvnw` or `./gradlew` so you build with the same version as your IDE and CI.
- Use a `maven` or `gradle` entry when there is no wrapper, or when the wrapper's own download is a problem: a Portler entry uses your [mirror rules](/guide/mirrors), proxy, and Portler's verification, can be pinned with `portler lock`, and works in generated images. A wrapper downloads from `distributionUrl` in its committed properties file (the Maven wrapper also reads `MVNW_REPOURL`).
- Both can sit side by side: `mvn` runs Portler's Maven, while `./mvnw` runs the wrapper's.
:::

::: details Erlang and Elixir
**Erlang**

- On Linux, builds target Ubuntu 22.04 and run on Ubuntu 22.04, Debian 12, and newer distributions.
- Hex.pm lists older Linux builds without checksums, so Portler does not install them on Linux. The oldest offered on Linux are `25.3.2.17`, `26.2.5.7`, `27.2.1`, `28.0`, and every later release.
- `erlang@26` picks the newest 26. An older exact version such as `erlang@26.0.2` fails with a message naming the newest of its line available on Linux (macOS has builds of it).
- On macOS, builds start at OTP 25. Asking for an older version such as `erlang@24` reports that only the Linux release list has it.
- `rebar3` publishes one escript for every machine (naming no OS or CPU), so `github:erlang/rebar3` has no download. Install it in a [setup step](/guide/setup-and-production), or list `mise:rebar@3` for services running on the machine.

**Elixir**

- Elixir runs on Erlang, so list both: `[erlang@28, elixir@1.18]`. Without an `erlang` entry, Elixir uses `erl` from `PATH`, and Portler stops if none is found.
- A plain version such as `1.18.4` installs the build for the oldest Erlang/OTP that Elixir release supports. It runs on newer supported OTP versions too, but not on an OTP newer than the line supports.
- Hex.pm's per-OTP builds determine the supported range: from the oldest build of that release up to the newest build of any release in its line (for example, `1.18.4-otp-28` means 1.18 runs on OTP 28).
- Some releases (such as `1.19.0`) ship only as per-OTP builds; asking for the plain version selects the build for the oldest OTP.
- Portler checks the Erlang/Elixir pair before running the command. It reads the OTP range from the Elixir release list fetched during this run or cached from an install (never fetching just for the check; a cache older than a day gives only the oldest OTP because Hex.pm adds builds for newer OTPs; an `-otp-N` build's own OTP is always checked). Mismatches such as `[erlang@29, elixir@1.18]` or `[erlang@27, elixir@1.20.5-otp-28]` stop with an error listing the OTP versions that fit.
:::

::: details Rust, Ruby, Python, .NET, and Bun
- **Rust:** Includes `cargo`, the standard library for this machine, `clippy`, and `rustfmt` (like rustup's default profile, without docs). `rustup` itself is not installed, so `rustup target add` is not available and `rust-toolchain.toml` is not read. Portler links the toolchain's LLVM library where `rust-objcopy` and `rust-lld` look for it, so release builds on macOS are stripped and `cargo objcopy` works as with rustup.
- **Ruby:** Builds start at 3.2.1 (`ruby@3.1` or `ruby@2.7` finds no release). `gem install` and plain `bundle install` write into the shared install; keep gems in the project with `bundle config set --local path vendor/bundle`.
- **Python:** Full CPython with `pip`. `pip install` without a virtual environment writes into the shared install; use `python -m venv`.
- **.NET:** Versions are SDK versions (`10.0.405`), not runtime versions (`10.0.16`). Portler does not read `global.json`, but `dotnet` does: if `global.json` asks for an SDK this install cannot satisfy under its roll-forward rules, `dotnet` fails with `"A compatible .NET SDK was not found"` — adjust `global.json` to fit the entry or remove it. On musl Linux (Alpine), the SDK needs `icu-libs` or `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1`.
- **Bun:** On x64, Portler installs the baseline build, which runs on every x64 CPU.
:::

::: details Swift (Linux distributions and macOS)
- Swift publishes one build per Linux distribution. Portler picks it from `/etc/os-release`:
  - Ubuntu, Debian, Fedora, and Amazon Linux by their version.
  - CentOS 7 and 8 by their own builds.
  - Other Red Hat-like systems (RHEL, Rocky, Alma, CentOS, Oracle Linux) as UBI.
  - Ubuntu-based distributions (such as Linux Mint) as their Ubuntu release, and Debian-based ones (such as Raspbian) as their Debian release.
- On another distribution, or to pick a different build, set [`PORTLER_SWIFT_PLATFORM`](/reference/environment#variables-portler-reads) to a build swift.org lists (such as `ubuntu24.04`). If a release has no build for this distribution, the error lists the builds it has.
- A build for another distribution can need different library versions: for example, on Ubuntu 26.04, the `ubuntu24.04` build runs `swift --version`, but `swift build` fails without `libxml2.so.2`.
- `swift@6` picks the newest 6 release that has a build for this distribution, and each build gets its own install folder.
- Swift requires the system packages swift.org lists for the distribution (a C library and linker, `libcurl`, `libxml2`, and the like).
- **macOS:** Swift comes with Xcode, and Portler installs none. A `swift` entry that would run on macOS (top-level `runtime:`, or a service running on the machine) fails and says so. List `swift` only on services that run in Docker with their own image (such as `swift:6.2` or `swift:latest`; the official image is tagged by `major.minor`, not `major` alone). `portler lock` still works on a Mac.
- **musl Linux (Alpine):** No Swift build exists.
:::

## What runs with the tools {#what-runs-with-the-tools}

Everything Portler runs on this machine for a service gets its runtime tools:

| Command | Runs with |
| --- | --- |
| A service's `command` (`up`, `restart`, `start`) | The service's entries |
| A service's `setup` steps that run on this machine | The service's entries |
| The healthcheck command of a process service | The service's entries |
| Top-level `setup` steps | The top-level entries |
| A task (`portler run`) | Its `service`'s entries, or the top-level ones |
| `portler run <service> -- <command>` | The service's entries, with its env |
| [`portler exec -- <command>`](/reference/cli/exec) (`portler x`) | The top-level entries, or with `--service` that service's; nothing else of the project |

A container service's healthcheck command runs on this machine without the tools; it usually calls `docker exec`.

### Your own commands (`portler x`) {#your-own-commands}

`portler x -- <command>` runs any command with the project's runtime tools without changing your shell's `PATH`. It also works from a subfolder inside a git checkout (outside a git checkout, only the current folder counts):

```bash
portler x -- node -v
portler x -- npm test
portler x --service worker -- go build ./...
```

It stays in the current folder and adds only the tools, not the project's env. See [`portler exec`](/reference/cli/exec).

### `PATH` and tool variables

Portler puts the runtime tools first on `PATH`, so child processes (such as `npm` invoking `node`) find the same version. Some tools also set environment variables, overriding values from your shell or env files:

| Tool | Sets |
| --- | --- |
| `go` | `GOROOT`, and `GOTOOLCHAIN=local` unless you set `GOTOOLCHAIN` yourself, so a `toolchain` line in `go.mod` cannot switch to another Go |
| `java` | `JAVA_HOME` |
| `maven` | `MAVEN_HOME` for tools that inspect the install (such as Maven Invoker or IDEs), so none finds a Maven set in your shell; `mvn` itself finds its own |
| `gradle` | `GRADLE_HOME` for the same reason; `gradle` itself finds its own, and `GRADLE_USER_HOME` (cache and settings) stays yours |
| `dotnet` | `DOTNET_ROOT` |
| `elixir` | `ELIXIR_ERL_OPTIONS=+fnu` unless you set it, so Erlang reads file names as UTF-8 even without a UTF-8 locale |

## Locking versions {#locking-versions}

A prefix such as `node@24` resolves to the newest 24 release, so two machines — or one machine a week apart — can install different versions.

Run [`portler lock`](/reference/cli/lock) to write `portler.lock` next to `portler.yml`, and commit it:

- For each entry, `portler.lock` records the resolved version plus the upstream URL and checksum of each download for every machine.
- Once `portler.lock` exists, every command installs those exact files and stops with an error on anything else: an entry missing from the lock, or a download whose URL or checksum differs.
- Run `portler lock --upgrade` to move entries to newer releases.
- Run `portler lock --check` in CI to verify the lock still covers `portler.yml`.

Two special cases:

- **Mirrors:** The lock records no mirror URLs, so your [mirror rules](/guide/mirrors) still apply.
- **`mise:` and `swift`:** Locked to their version only. `mise` checks its own downloads, and swift.org publishes no checksum so each install verifies Swift's OpenPGP signature instead. Because Swift builds are per Linux distribution, a machine on another distribution may have no build for the locked version.

## In Docker and Kubernetes mode {#in-docker-and-kubernetes-mode}

`portler up docker` and `portler up k8s` run every service in a container. A service with a `runtime` and a `command` needs no Docker config of its own: Portler builds an image from what `portler.yml` already says.

| In `portler.yml` | In the image |
| --- | --- |
| `runtime` | Downloaded and verified in the build, under `/opt/portler/runtimes` |
| The project folder | Copied to `/app` |
| Top-level `setup` steps | Run in `/app`, with the top-level entries |
| The service's `setup` steps | Run in the service's `cwd`, with the service's entries |
| `command` (`prod.command` under `--prod`) | What the container runs |

How the generated image is built and run:

- **Same version as local:** Portler resolves each entry on this machine first, then writes that version's Linux amd64 and arm64 URLs and checksums into the Dockerfile. The build runs `curl`, `sha256sum -c` (or `sha512sum`, `sha1sum`), and `tar` or `unzip`. Nothing from Portler itself goes into the image.
- **Cached metadata:** Portler caches the release list and checksums it read, so only the first build of a version needs network access on this machine (Docker still downloads during the build unless the layer is cached).
- **Standard Docker service behavior:** `port` is the port inside the container, references such as `${db.address}` resolve to in-network addresses, and the app must listen on `0.0.0.0`. See [Docker services](/guide/docker).
- **Non-root user and locale:** The image runs as user `10001` (not root), just like your local commands. Setup steps run as `10001` too, so they cannot run `apt-get install`. `/app`, `HOME` (`/home/app`), and the runtimes belong to `10001`, so `npm install -g` still works. `LANG` is `C.UTF-8` (including in setup steps); set `LANG` or `LC_ALL` in `env` for another locale the image has (the base image only includes `C`, `POSIX`, and `C.UTF-8`; others require your own image). In Kubernetes mode, these services run with the [restricted](/reference/cli/k8s-render#security-settings) security settings by default.
- **When Portler builds vs uses your image:** A service with `image`, `build`, or `dockerfile` (top-level or inside `docker:`) uses that instead — nothing is generated. Adding `volumes`, `env`, or a `docker:` block with no image or build (only volumes, env, or `command`) keeps the generated image. A `docker:` block with no image or build of its own uses a top-level `build` or `dockerfile`, unless the service sets `image`. A service with top-level `volumes` runs in a container in plain `portler up` too, so Portler builds its image there as well.

### Setup steps run in the build {#setup-steps-run-in-the-build}

- A service's `setup` steps run during the image build, not on this machine. An `if_missing` step runs when its path is not in the image.
- Top-level `setup` steps also run in every generated service image. `up docker` still runs them on this machine too, while `up k8s` runs no setup on this machine. Because a top-level step runs in every image — and a service with its own tool version gets both versions — put steps that only one service needs in that service's `setup`.
- Build-time setup steps receive no `env` from `portler.yml` and cannot reach other services, so a step needing a live database (like a migration) fails there. Give that service a `docker:` block with its own image or build, or run the migration as a [task](/reference/configuration#tasks).
- `--no-setup` does not skip build-time steps because they are baked into the image. With [`--image`](/guide/docker#prebuilt-images), nothing is built and the steps are expected to be in the pinned image.

### What is left out of the image

The project's `.dockerignore` applies (with Podman, `.containerignore` when present). Portler adds these exclusions so host builds and secret env files stay out of the image:

- `.git` and `.portler`
- Every `node_modules` folder
- Every `.env` and `.env.*` file except `.env.example`
- Paths created by `if_missing` setup steps
- All `use_env` files

Env values reach the container at startup, like any Docker service.

- A secret in a differently named file needs its own line in `.dockerignore` (or `.containerignore` with Podman when present).
- A `!` rule in the ignore file can re-include an env file (such as `!.env.production` for a committed file), but `use_env` files stay excluded either way.
- `.gitignore` is **not** read. Local caches and build outputs (`.cache/`, `target/`, `bin/`, `obj/`, `zig-out/`, `_build/`, `.venv`) are copied into the image unless your ignore file lists them — which inflates images and can copy host-architecture binaries (such as macOS ones) into a Linux image.

### Volumes and the image user

The generated image creates each volume's mount folder (such as `/data` for `@app-data:/data`) owned by user `10001`, along with any parent folders it has to create (for `@cache:/home/app/.cache/other`, `/home/app/.cache` belongs to `10001` so tools can create sibling cache folders).

- **New Docker volumes:** Inherit the mount folder's owner (`10001`), so they start writable. This holds for `portler up` and for volumes from [`compose render`](/reference/cli/compose-render).
- **Existing managed `@name` volumes owned by root** (from an older root image, or a new `nocopy` volume): On `up`, Portler detects this and changes root-owned files to user `10001` with a notice. Files owned by another user (such as a database sharing the volume) keep their owner. This applies only to `@name` volumes labelled as this project's, and never to read-only (`:ro`) mounts.
- **Other named volumes** (`data:/data`, or volumes from `compose render`): Keep their existing owner. If one belongs to root, fix it once with:
  ```bash
  docker run --rm -v <volume>:/data debian:13-slim chown -R 10001:10001 /data
  ```
- **Bind mounts (`./data:/data`):** On Docker Desktop (macOS and Windows), file ownership is mapped automatically. On Linux, bind mounts keep the host folder's owner (usually your user), which user `10001` cannot write to. Prefer a managed `@name` volume for app-written data, or adjust host permissions (see below).
- **Kubernetes:** Pods get `fsGroup: 10001`, so the cluster makes PersistentVolumeClaims writable for user `10001` — including previously written volumes, on storage supporting `fsGroup`.

::: details Fixing Linux bind-mount permissions
To let user `10001` write to a Linux bind mount `./data`:

- `sudo chown -R 10001:10001 ./data` (your user will then need `sudo` to modify it), or
- `chmod -R a+rwX ./data`.

Files the container writes belong to user `10001` with the modes the app creates them with (often `rw-r--r--` and `rwxr-xr-x`):

- After the `chmod` fix, your user can remove new files directly inside `./data`, but `rm -rf ./data/sub` fails with "Permission denied" for files inside new subfolders.
- After the `chown` fix, your user cannot remove any of them directly.

To clean up or reclaim files without `sudo`, run a container (replace `docker` with `podman` on Podman):

```bash
# Remove a subfolder created by the container
docker run --rm -v "$PWD/data:/d" docker.io/library/debian:13-slim rm -rf /d/sub

# Reclaim ownership of all files (standard Docker)
docker run --rm -v "$PWD/data:/d" docker.io/library/debian:13-slim chown -R "$(id -u):$(id -g)" /d

# Reclaim ownership under rootless Docker or Podman (container root is your user)
docker run --rm -v "$PWD/data:/d" docker.io/library/debian:13-slim chown -R 0:0 /d
```

After reclaiming ownership, the container cannot write there again until you re-apply write permissions. Using a managed `@name` volume avoids all of this.
:::

### Limits {#limits}

- **BuildKit required with Docker:** Only BuildKit reads the ignore file Portler writes next to the Dockerfile. Portler sets `DOCKER_BUILDKIT=1`, so Docker without BuildKit fails the build instead of leaking env files into the image. Podman reads the ignore file itself.
- **Minimal base image:** Built on `docker.io/library/debian:13-slim` with `git`, `curl`, CA certificates, and only what a tool needs: `unzip` or `xz-utils` when its download is a `.zip` or `.tar.xz`, `gcc` and `libc6-dev` for Rust (for linking), `libicu76` for .NET, and `libatomic1` for Node.js.
  - Other tools have no C compiler or `make`. If a step needs compilers or system libraries — for example, Ruby native gems like Puma's `nio4r` (which fails with `The compiler failed to generate an executable file` and needs `gcc libc6-dev make`, though `pg` 1.6+ ships prebuilt), Erlang/Elixir NIFs, or Python packages without wheels — use your own `dockerfile` (a `docker:` block with `build:`).
  - The base image and apt packages can come from your mirrors; see [Proxies and mirrors](/guide/mirrors#in-docker-and-kubernetes-mode).
- **Layer caching:** Any change to the project re-runs setup steps on the next build. A hand-written Dockerfile can cache dependency installs separately.
- **Unsupported entries:** `mise:` and `swift` entries cannot be built into generated images yet.
- **`compose render`:** Refuses services whose image Portler builds from `runtime:`, because Docker Compose cannot build them. Pin the image with `--image` or `--release`.
- **Required pairings:** The image contains only what `runtime:` lists. `maven` or `gradle` requires `java`, and `elixir` requires `erlang`, or Portler stops before building. Plain `k8s render` (which builds nothing) refuses the same incomplete entries.
- **`PATH` in containers:** Tools are on `PATH` in a login shell, which Portler uses for the container command and for `command` healthchecks in `compose render` and `k8s render --prod`. With `docker exec`, run `docker exec <container> sh -lc '<command>'`.
- **Generated Dockerfile and build logs:**
  - Portler rewrites `.portler/build/<service>.Dockerfile` on every build — read it there, do not edit it.
  - When a build step fails, Docker repeats its command several times; Portler prints each install script in that output as `[install script for <tool> <version>, see .portler/build/<service>.Dockerfile]`, and a failed download ends with the tool, its version, and the URL (without its query string) that `curl` could not fetch.
  - Full raw build output is saved to `.portler/build/<service>.build.log`, and the error message names that file. The log is readable only by you because it is kept unchanged and can contain credentials such as a proxy login.

## Checking versions {#checking-versions}

[`portler check`](/reference/cli/check) inspects the resolved version of every `runtime` entry for:

- Known security advisories on OSV.dev
- Newer security releases
- End-of-life dates (plus the [`end_of_life`](/guide/databases#end-of-life) date of every service that has one, such as the database presets)

For tools whose OSV.dev advisories are filed by git repository (Node.js, Python, Ruby, Erlang, Bun, Deno, and `github:`, `gitlab:` and `forgejo:` entries on `github.com`, `gitlab.com` and `codeberg.org`), `check` queries both by version and by the release tag's commit (fetched from that host in one small git request), since some advisories are listed by commit only. If the host is unreachable, `check` still reports version-based advisories and notes that commit checks were skipped.

Where a source does not cover a tool, `check` says "not covered" rather than reporting nothing:

| Tool | Advisories (OSV.dev) | Security release | End of life (endoflife.date) |
| --- | --- | --- | --- |
| `node` | Yes | Yes | Yes |
| `go` | Yes | No | Yes |
| `python`, `ruby`, `erlang` | Yes | No | Yes |
| `bun`, `deno` | Yes, as far as OSV.dev has them | No | Yes |
| `java` | Not covered | No | Temurin, Corretto, Zulu, Microsoft, Red Hat, SapMachine, Liberica, Oracle, Semeru, Dragonwell, OpenJDK |
| `maven`, `gradle` | Yes, filed under the Maven packages `org.apache.maven:maven-core` and `org.gradle:gradle-core`, not the libraries the distribution bundles | No | Yes, except Maven prereleases and Gradle 0.x |
| `rust`, `dotnet`, `elixir` | Not covered | No | Yes |
| `zig`, `swift` | Not covered | No | Not covered |
| `github:`, `gitlab:`, `forgejo:` | By the release's tag, on github.com, gitlab.com and codeberg.org | No | Not covered |
| `mise:` | Not covered | No | Not covered |

## Downloads and the cache {#downloads-and-the-cache}

Missing versions download before anything starts, printing a `[portler] runtime:` line on stderr. Once installed, later runs add only a few milliseconds.

1. Portler reads the tool's release list and caches it for a day.
2. It picks the newest release matching the entry that has a build for this machine.
3. It downloads the archive (`.tar.gz`, `.tar.xz`, or `.zip`) over HTTPS and checks the published checksum (SHA-256, or SHA-512 for .NET and Maven; some Java vendors publish only SHA-1). A mismatch installs nothing.
4. It unpacks the archive with its own reader, refusing any path or link that would escape the runtime's folder. Erlang's Linux builds then run their own `Install` script to record the install's paths.

A [`mise:` entry](#any-tool-mise-installs) is the exception: `mise` reads the list and installs the tool.

### Cache location and shared installs

- **Location:** `~/.portler/runtimes/<tool>/<version>-<os>-<arch>/`, shared across every project on this machine ([`PORTLER_GLOBAL_DIR`](/reference/environment#variables-portler-reads) moves it).
- **Concurrency and cleanup:** Two commands needing the same version download it once. Delete a version's folder while nothing uses it to free disk space. An interrupted install leaves a lock that the next run takes over after 15 seconds, and a download folder in `.staging/` that is removed after a day.
- **Global installs:** `npm install -g` writes into the shared Node.js folder, affecting every project on that version. Prefer project dependencies and `npx`.
- **Self-updaters:** Running a tool's own updater (`bun upgrade`, `deno upgrade`) replaces the shared install for every project using that version, even with a [lock](#locking-versions). Change `runtime:` instead. If a tool's main binary (such as `bun` or `bin/node`) differs in size from what Portler installed, commands using it print a warning; delete that version's folder to restore the release. Installs made by an older Portler, forge releases, and `mise:` tools are not size-checked.

### Working offline and supported platforms

- An installed exact version (`node@24.11.0`), or an installed version recorded in [`portler.lock`](#locking-versions), needs no network.
- For a prefix (`node@24`), Portler uses the release list cached earlier today; if none is cached and the network is down, it runs the newest matching installed version and says so.
- A version that is not installed requires the network.
- **Platforms:** Linux (glibc, and musl where the project publishes a build) and macOS, on x64 and arm64. Windows is not supported.

::: details Release lists and checksum sources by tool
| Tool | Release list | Checksums |
| --- | --- | --- |
| `node` | `nodejs.org/dist/index.json` | `SHASUMS256.txt` of the release, signed by a Node.js releaser (`SHASUMS256.txt.sig`) |
| `go` | `go.dev/dl/?mode=json&include=all` | The release list |
| `python` | `mise-versions.jdx.dev/tools/python-precompiled-<machine>.gz` | `SHA256SUMS` of the build |
| `java` | `mise-java.jdx.dev/jvm/ga/<os>/<arch>.json` | The release list (from each vendor) |
| `maven` | `repo.maven.apache.org/maven2/org/apache/maven/apache-maven/maven-metadata.xml` | The `.sha512` next to the file, and the file's OpenPGP signature (`.asc`) |
| `gradle` | `services.gradle.org/versions/all` | The release list, and the file's OpenPGP signature (`.asc`) |
| `rust` | `mise-versions.jdx.dev/rust` | `channel-rust-<version>.toml` on static.rust-lang.org |
| `ruby` | The git tags of `github.com/jdx/ruby` | The build's `.intoto.jsonl` provenance |
| `bun` | `mise-versions.jdx.dev/bun` | `SHASUMS256.txt` of the release |
| `deno` | `mise-versions.jdx.dev/deno` | The `.sha256sum` next to each file |
| `dotnet` | `mise-versions.jdx.dev/dotnet` | Microsoft's `releases.json` of the channel |
| `zig` | `ziglang.org/download/index.json` | The release list, and the file's minisign signature |
| `erlang` | `builds.hex.pm/builds/otp/<…>/builds.txt`; on macOS the git tags of `github.com/erlef/otp_builds` | The release list; on macOS the file's sigstore bundle |
| `elixir` | `builds.hex.pm/builds/elixir/builds.txt` | The release list |
| `swift` | `www.swift.org/api/v1/install/releases.json` | None: the file's OpenPGP signature (`.sig`) |

`mise-versions.jdx.dev` and `mise-java.jdx.dev` are the same lists [mise](https://mise.jdx.dev) reads. They only list versions (and for Java, each vendor's download and checksum); the archives themselves come from each project.
:::

### What is checked, and what is not

Checksums come from the release site (or a version list on another site) over HTTPS. That detects broken or tampered downloads in transit, but not a compromised release site. Through a [mirror](/guide/mirrors), both archive and checksum come from the mirror, so you must trust the mirror.

Five tools are cryptographically signed and checked against keys embedded in Portler, so neither a mirror nor a compromised site can forge them:

- **Node.js:** `SHASUMS256.txt` is accepted only with a valid `SHASUMS256.txt.sig` from one of the Node.js releasers' keys ([nodejs/release-keys](https://github.com/nodejs/release-keys); RSA and Ed25519). Releases before 6.9 lack `.sig` and are refused. A Node.js mirror must serve `.sig` too (so `unofficial-builds.nodejs.org`, which lacks it, cannot be used as a mirror).
- **Swift:** swift.org publishes no checksum, only an OpenPGP `.sig` checked against [Swift's release keys](https://www.swift.org/keys/all-keys.asc); only the key for that major version counts. The folder inside the archive must also name the requested build, since a signature does not cover the filename.
- **Zig:** Each file's minisign signature is verified against the Zig project's key.
- **Maven:** Each archive's `.asc` signature is verified against unexpired RSA and Ed25519 keys from Apache Maven's [KEYS](https://downloads.apache.org/maven/KEYS) file. The folder inside the archive must also name the requested release.
- **Gradle:** Each zip's `.asc` signature is verified against [Gradle's keys](https://gradle.org/keys/): its signing subkey, and the previous key Gradle retired on 2026-08-08 at 12:00 UTC (not due to compromise), which signed every release before 9.7.1 and 8.14.6. Signatures made by the retired key after that time are refused. The folder inside the zip must also name the requested release.

Signature verification notes:

- Node.js, Zig, Maven, and Gradle signature checks run on this machine; generated image builds rely on the checksum.
- Portler reads Maven and Gradle `.asc` signatures before downloading the archive, so a release signed by an unknown key is never downloaded. `portler lock` and generated image builds read `.asc` too (once, then from cache), so mirrors must serve `.asc` files next to the archives.
- A release signed with a key newer than your Portler version is refused until Portler is updated.
- Portler does not verify sigstore signatures (Ruby, Erlang on macOS); it reads only the checksum from those files.
- Plain `http` is accepted only for `localhost`, never as a redirect from `https`. Docker and Kubernetes image builds download inside Docker where only `https` works, so a `localhost` mirror serves local runs only.

Behind a proxy, a company CA, or a mirror such as JFrog Artifactory, see [Proxies and mirrors](/guide/mirrors).

## Installing other tools

### Tools from a project's releases

Any tool that publishes per-platform release files on GitHub, GitLab, or a Forgejo forge (such as Codeberg) works directly without a built-in entry:

```yaml
runtime: [node@24, github:cli/cli@2, github:jqlang/jq@1.7, gitlab:gitlab-org/cli@1, forgejo:code.forgejo.org/forgejo/runner@13]
```

- **Syntax:** `github:owner/repo`, `gitlab:group/project` (subgroups supported), and `forgejo:owner/repo` (defaults to Codeberg). Put a self-hosted GitLab or Forgejo host first: `forgejo:git.example.com/owner/repo`, `gitlab:gitlab.example.com/group/project`. A first segment containing a dot with a project after it is parsed as a host, so a GitLab group with a dot in its name needs the host explicitly: `gitlab:gitlab.com/my.group/sub/project`.
- **Versions:** Read from release tags (`v1.2.3`, `1.2.3`, and `jq-1.7.1` all match as `1.2.3` or `1.7.1`) and matched like any other entry (`2`, `2.60`, `2.60.0`). Drafts and prereleases are skipped, and only the newest 100 releases (50 on Forgejo) are read. If a repo releases multiple products under one tag list (`cli/v1.5.0`, `server/v1.6.0`), they are read as one list, so pin an exact version.
- **Checksums:** Uses the SHA-256 GitHub provides for each asset, or a checksum file in the same release (`<file>.sha256`, `checksums.txt`, `SHA256SUMS`, …). Files with neither are refused. Both file and checksum come from the forge.
- **Install layout:** An archive with a single top-level folder installs that folder. A bare program keeps its filename up to the version, OS, or architecture part (`jq-linux-amd64` becomes `jq`, `forgejo-runner-13.3.0-linux-amd64` becomes `forgejo-runner`). Both the install folder and its `bin` folder go first on `PATH`.
- **Rate limits and mirrors:** GitHub's API allows 60 unauthenticated requests per hour; Portler checks once a day per project. Adding a token in [`logins:`](/guide/mirrors#logins) for `api.github.com` raises the limit to that token's limit. [Mirror rules](/guide/mirrors) for `https://api.github.com/` and `https://github.com/` redirect both.

::: details How Portler picks the release file
Portler matches filenames by OS (`linux`, `darwin`/`macos`/`mac`/`apple`) and CPU (`x86_64`/`amd64`/`x64`, `aarch64`/`arm64`; on macOS, `universal`, `universal2`, and `all` also match):

- **musl (Alpine):** Prefers `musl`, `alpine`, `linuxstatic`, or `static` (which also count as Linux) and rejects `gnu`. Files naming no C library are also accepted (most are static Go binaries), though a glibc-linked binary will fail to start there.
- **Other Linux:** Prefers glibc builds.
- **Archives vs bare binaries:** Prefers archives (`.tar.gz`, then `.tar.xz`, then `.zip`) over bare programs, unless the archive simply wraps that same bare program (as with `yq`).
- **Binary name:** Prefers the project's own binary over helper binaries (`deno` before `denort`, `cosign` before `cosign-pivkey`), and never picks files with a `lib` or `libs` part.
- **Ties and misses:** If two files tie, Portler lists them and installs neither. If none matches, the error lists all files in the release.
:::

### Any tool mise installs {#any-tool-mise-installs}

`mise:<tool>` installs any tool [mise](https://mise.jdx.dev) supports, using mise's own tool name with or without a backend:

```yaml
runtime: [node@24, mise:jq@1.7, mise:aqua:cli/cli@2, mise:npm:prettier@3, mise:java@temurin-21]
```

Key things to know:

- **Only `PATH` is set:** Environment variables mise would set (such as `JAVA_HOME`) are not applied. Prefer Portler's built-in entry when one exists (`java@21` sets `JAVA_HOME`).
- **Backends:** `asdf` and `vfox` plugins are disabled because they run unchecked code from a plugin's git repository. All other backends work. `npm:`, `pipx:`, `cargo:`, `go:`, and `gem:` need their language already on your shell's `PATH` during install — not from Portler's other entries.
- **Verification:** Uses mise's own checks (which vary by backend: aqua checksums and signatures, GitHub attestations, release checksum files). Portler itself verifies only the mise binary.
- **Docker and Kubernetes:** `up docker` and `up k8s` cannot build images with a `mise:` entry yet; give that service its own `image` or `dockerfile`.

::: details How Portler downloads, isolates, and configures mise
**The mise binary**

- Portler downloads `mise 2026.12.6` the first time a `mise:` entry needs it and verifies it against the SHA-256 embedded in Portler before running it (like other installs, it is not re-checked later).
- It lives in `~/.portler/runtimes/mise/` and is never added to `PATH`. A newer Portler release brings a newer mise.
- It downloads from `https://github.com/jdx/mise/releases/download/` through your [mirror rules](/guide/mirrors). On failure, the error names the requested URL and response, such as: `could not get mise 2026.12.6, the program Portler installs mise:maven with: https://mirror.corp.example/… (mirror for https://github.com/jdx/mise/releases/download/…) answered 404 Not Found`.

**Versions and install layout**

- Versions follow mise's rules: Portler runs `mise latest <tool>@<version>` and caches the result for a day. Listed versions are taken as-is (`jq@1.7` is `1.7`), prefixes pick the newest stable match (`java@21`, `java@temurin-21`), and mise aliases work (`java@lts`, `latest`).
- When mise cannot reach the network, Portler falls back to the previous cached answer (however old) and says so. With no cached answer, it runs the newest installed version that equals the request or starts with it followed by `.`, `-`, or `+`; aliases like `lts` fail offline.
- Tools install into `~/.portler/runtimes/mise/<tool>/<version>-<os>-<arch>/` (with `+` replacing each extra `:` in the tool name). Portler links each program from mise's bin folders into its `bin` folder, which goes first on `PATH`.

**Isolation from your own mise**

- Portler's mise ignores `mise.toml`, `.tool-versions`, project or home mise configs, default package lists (`~/.default-python-packages`, `~/.default-gems`, `~/.default-go-packages`, `~/.default-npm-packages`), and any `MISE_*` environment variable. Its cache lives in `~/.portler/runtimes/.mise/`.
- It receives no forge tokens from the environment (`GITHUB_TOKEN`, `GH_TOKEN`, `GITLAB_TOKEN`, …) and ignores `gh`, `glab`, and `fj` logins.
- A `token` login for `api.github.com` in your user config's [`logins:`](/guide/mirrors#logins) is passed as `GITHUB_TOKEN`, unless a mirror rule is a regular expression or could rewrite a GitHub URL (since mise would send the token to the mirror).

**Mirrors, proxies, and logins**

- mise receives your [mirror rules](/guide/mirrors) (same format as mise's `url_replacements`), proxy, and CA settings. As with Portler's own downloads, this machine (`localhost`, `127.0.0.1`, `::1`) is never reached through the proxy.
- Rules pointing to plain `http` mirrors other than this machine are omitted, since Portler never downloads over plain `http` from remote hosts. A rule containing a lookahead or lookbehind (`(?=`, `(?<!`) stops the install because mise cannot parse it.
- mise also contacts `mise-versions.jdx.dev` for versions and `api.github.com` for release files, so mirror setups need rules for those too.
- Username/password [logins](/guide/mirrors#logins) for hosts Portler allows are passed in a user-readable-only netrc file that is deleted when mise exits (if Portler is killed mid-install, the next `mise:` install removes it). Scripts mise executes while installing (such as an npm `postinstall` or cargo `build.rs`) can also read that netrc file and the GitHub token above.
- Hosts reached over plain `http` receive no login. Logins containing a space or quote cannot go in netrc: Portler warns and runs mise without them. Bearer `token` logins reach mise only as the GitHub token described above.
:::
