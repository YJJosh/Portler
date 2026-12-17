# Runtimes

`runtime:` names the language versions a project needs: Node.js, Go, Python, Java with Maven or Gradle, Rust, Ruby, Bun, Deno, .NET, Zig, Erlang or Elixir, and tools published as release files on GitHub, GitLab or Codeberg. Portler downloads it, checks it and puts it first on `PATH` for the commands it runs. A fresh machine needs no `nvm use`, no version manager and no second config file.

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

On musl Linux (Alpine), an entry for a tool with no musl build (`musl: No`) stops with an error that says the tool has none, whatever the version: use a glibc base image such as Debian, or the system's own tool without an entry for it.

- The version is required, as with [presets](/guide/databases#versions). A prefix (`24`, `1.27`) means the newest release in that line, and `lts` the newest Node.js LTS release. A full version (three numbers) pins one release: `erlang@27.3.4` is OTP 27.3.4, not 27.3.4.21. A prerelease only works as an exact version, written as the tool writes it: `go@1.28rc1`, `gradle@9.1.0-rc-1`, `maven@4.0.0-rc-7`.
- **Java:** `java@21` is Eclipse Temurin. For another vendor, put its name first: `corretto`, `zulu`, `liberica`, `microsoft`, `oracle`, `sapmachine`, `semeru`, `graalvm-community` and the others mise-java lists. The number after the vendor is the vendor's own, as mise matches it: `zulu-17` is Zulu 17.x (Java 17), `corretto-8` takes the newest Corretto 8. Portler installs the plain JDK (no JavaFX or CRaC build), and only builds with a SHA-256, SHA-512 or SHA-1 checksum. `JAVA_HOME` points at it.
- **Maven and Gradle** run on Java: list both, such as `[java@21, maven@3]` or `[java@21, gradle@9]`. Without a `java` entry they use the shell's Java (`JAVA_HOME`, or `java` on `PATH`), which suits a machine whose JDK is set up on purpose, with a company CA in its trust store, say. When there is neither, Portler warns before the command runs. A [generated image](#in-docker-and-kubernetes-mode) has no Java of its own, so there the `java` entry is required. A JDK trusts only the CAs in its own `cacerts` file: Portler's `java` does not read `PORTLER_CA_CERTS` or `ca_certs`, so behind a proxy with a company CA, Maven and Gradle need that CA imported into the JDK (`keytool -importcert -cacerts`), or the shell's JDK that has it. `gradle@8.10` is the newest 8.10.x, as Go's `1.27` is; `gradle@8.10.0` is Gradle 8.10 itself. Gradle comes as its `-bin` distribution, without sources and docs, and every release Gradle lists is offered, back to 0.7. Each Gradle runs on some Java versions only (see Gradle's [compatibility matrix](https://docs.gradle.org/current/userguide/compatibility.html)): Gradle 9 needs Java 17 or later, so pick a `java` entry it supports. Portler does not check this: a mismatch fails in Gradle itself when it runs (in Docker mode, inside the image build). Maven 4 is a prerelease so far, which only an exact version takes (`maven@4.0.0-rc-7`). Maven before 3.9.1 is not offered: Maven Central has no SHA-512 for it, only SHA-1 and MD5, 3.6 and older are signed with keys Portler cannot check, and 3.8 and older get no more fixes. Use the project's wrapper for those.
- **A wrapper** (`mvnw`, `gradlew`) that the project commits picks its own Maven or Gradle and downloads it itself; Portler leaves it alone. With a wrapper, list only `java@…` and run `./mvnw` or `./gradlew`, so you build with the version the IDE and CI use. Use a `maven` or `gradle` entry when the project has no wrapper, or when the wrapper's download is the problem: the entry comes through your [mirror rules](/guide/mirrors) and proxy and Portler's checks, `portler lock` pins it, and it works in a generated image, while a wrapper downloads from the URL in its committed properties file (`distributionUrl`; the Maven wrapper also reads `MVNW_REPOURL`). Both can sit side by side: `mvn` is Portler's, `./mvnw` the wrapper's.
- **Elixir** runs on Erlang: list both, such as `[erlang@28, elixir@1.18]`. Without an `erlang` entry, Elixir uses the `erl` on `PATH`, and Portler stops when there is none. `1.18.4` is the build for the oldest Erlang/OTP that Elixir version supports, which runs on the newer ones it supports too, but not on a newer OTP than those: Hex.pm's builds per OTP tell which: the oldest build of that release, up to the newest build of any release in its line (`1.18.4-otp-28`, so 1.18 runs on OTP 28). Some releases (`1.19.0`) come only as builds per OTP; their plain version is then the build for the oldest. Portler checks the pair before the command runs (the OTP range from the Elixir release list this run read or kept from an install, never fetched for this; a copy older than a day tells only the oldest OTP, since Hex.pm adds builds for newer ones; an `-otp-N` build's own OTP always): `[erlang@29, elixir@1.18]` or `[erlang@27, elixir@1.20.5-otp-28]` stops with a message that names the OTP versions that fit.
- **Rust** comes with cargo, the standard library for this machine, clippy and rustfmt, as rustup's default profile, without the docs. rustup itself is not installed, so `rustup target add` is not there, and a `rust-toolchain.toml` file is not read. Portler links the toolchain's LLVM library where `rust-objcopy` and `rust-lld` look for it, so release builds on macOS are stripped and `cargo objcopy` runs, as with rustup.
- **Ruby** builds start at 3.2.1, so `ruby@3.1` or `ruby@2.7` finds no release. `gem install` and a plain `bundle install` write into the shared install; keep a project's gems in the project with `bundle config set --local path vendor/bundle`.
- **.NET** versions are SDK versions (`10.0.405`), not runtime versions (`10.0.16`). Portler does not read `global.json`, but `dotnet` does: one that asks for an SDK this one cannot satisfy (by its roll-forward rules) makes `dotnet` commands fail with "A compatible .NET SDK was not found", so make it fit the entry's version or remove it. On musl Linux (Alpine) the SDK needs `icu-libs`, or `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1`.
- **Bun** on x64 is the baseline build, which runs on every x64 CPU.
- **Python** is a full CPython with pip. `pip install` without a virtual environment writes into the shared install; use `python -m venv`.
- **Erlang** on Linux is built for Ubuntu 22.04 and runs on that, Debian 12 and anything newer. Hex.pm lists the builds of older releases without a checksum, so Portler does not install them on Linux: the oldest it offers are 25.3.2.17, 26.2.5.7, 27.2.1 and 28.0, and every later release. `erlang@26` takes the newest 26. An older exact version, such as `erlang@26.0.2`, says so and names the newest of its line that Linux has; macOS has builds of it. On macOS the builds start at OTP 25: an older version, such as `erlang@24`, says that only the Linux release list has it. rebar3 publishes one file for every machine (an escript that names no system), so `github:erlang/rebar3` has no download: install it in a [setup step](/guide/setup-and-production), or list `mise:rebar@3` for services that run on the machine.
- **Swift** has a build per Linux distribution. Portler picks it from `/etc/os-release`: Ubuntu, Debian, Fedora and Amazon Linux by their version, CentOS 7 and 8 by their own builds, other Red Hat-like systems (RHEL, Rocky, Alma, CentOS, Oracle Linux) as UBI, and Ubuntu-based ones such as Linux Mint as their Ubuntu release. On any other distribution, or to use another build, set [`PORTLER_SWIFT_PLATFORM`](/reference/environment#variables-portler-reads) to a build swift.org lists, such as `ubuntu24.04`; when a release has no build for this distribution, the error names the ones it has. A build for another distribution can need other library versions than this one has: on Ubuntu 26.04, the `ubuntu24.04` build runs `swift --version`, but `swift build` fails without `libxml2.so.2`. `swift@6` is the newest 6 release with a build for this distribution, and each build has its own install folder. Swift needs the system packages swift.org lists for the distribution (a C library and linker, libcurl, libxml2 and the like). On macOS, Swift comes with Xcode, and Portler installs none: a `swift` entry that would run there (the top-level `runtime:`, or a service that runs on the machine) fails and says so, so list `swift` only on services that run in Docker with their own image (such as `swift:6.2` or `swift:latest`; the official image is tagged by major.minor, not by major alone). `portler lock` still works on a Mac. musl Linux (Alpine) has no Swift build either.
- Other tools (pnpm, …) go in a [setup step](/guide/setup-and-production), or in your own Dockerfile, unless they publish release files or mise installs them; see the next sections.

### Tools from a project's releases

A tool that publishes a build for each machine as release files on GitHub, GitLab or a Forgejo forge (Codeberg) needs no entry of its own:

```yaml
runtime: [node@24, github:cli/cli@2, github:jqlang/jq@1.7, gitlab:gitlab-org/cli@1, forgejo:code.forgejo.org/forgejo/runner@13]
```

- `github:owner/repo`, `gitlab:group/project` (subgroups too), and `forgejo:owner/repo` for Codeberg. A GitLab or Forgejo forge on its own host goes first: `forgejo:git.example.com/owner/repo`, `gitlab:gitlab.example.com/group/project`. A first part with a dot and a project after it is read as the host, so a GitLab group with a dot in its name needs the host in front: `gitlab:gitlab.com/my.group/sub/project`.
- **Versions** come from the release tags: `v1.2.3`, `1.2.3` and `jq-1.7.1` are all version 1.2.3 or 1.7.1, matched like any other entry (`2`, `2.60`, `2.60.0`). Drafts and prereleases are left out, and only the newest 100 releases (50 on Forgejo) are read. A repository that releases several products under one version list (`cli/v1.5.0`, `server/v1.6.0`) is read as one list, so pin the exact version there.
- **The file** is picked by the parts of its name: it has to name this system (`linux`, `darwin`/`macos`/`mac`/`apple`) and this machine (`x86_64`/`amd64`/`x64`, `aarch64`/`arm64`; on macOS `universal`, `universal2` or `all` also fits). On a musl system (Alpine) a `musl`, `alpine`, `linuxstatic` or `static` build comes first (such a name counts as Linux) and a `gnu` one never fits; a build that names no C library is taken too, since most are static Go programs, but one that needs glibc will not start there. Elsewhere a glibc build comes first. An archive (`.tar.gz`, `.tar.xz`, `.zip`) comes before a bare program (unless the archive is that same program packed, as with yq), and the project's own program before other files (`deno` before `denort`, `cosign` before `cosign-pivkey`); files with a `lib` or `libs` part are never picked. An archive comes as `.tar.gz` before `.tar.xz` before `.zip`. When two files still fit equally well, Portler says which and installs neither. When no file fits, the error lists the release's files.
- **The check:** the SHA-256 GitHub states for each release file, or a checksum file in the same release (`<file>.sha256`, `checksums.txt`, `SHA256SUMS`, …). A file with neither is refused. Both come from the forge, like the file itself.
- **The install:** an archive with one folder at its top installs that folder; a bare program keeps its file name up to the version, system or machine part (`jq-linux-amd64` becomes `jq`, `forgejo-runner-13.3.0-linux-amd64` becomes `forgejo-runner`). Both the install and its `bin` folder go first on `PATH`.
- GitHub's API allows 60 requests an hour without a login; Portler asks once a day per project. With a token in [`logins:`](/guide/mirrors#logins) for `api.github.com`, the limit is GitHub's for that token. A [mirror rule](/guide/mirrors) for `https://api.github.com/` and `https://github.com/` sends both to a mirror.

### Any tool mise installs

`mise:<tool>` installs any tool [mise](https://mise.jdx.dev) knows, by mise's own name for it, with or without its backend:

```yaml
runtime: [node@24, mise:jq@1.7, mise:aqua:cli/cli@2, mise:npm:prettier@3, mise:java@temurin-21]
```

- **mise itself:** Portler downloads mise 2026.12.6 the first time an entry needs it and checks the download against the SHA-256 written into Portler before it runs it, so a changed or swapped download never runs. Like every install, it is not checked again later. It lives in `~/.portler/runtimes/mise/` and is never on `PATH`. A new Portler release brings a new mise. Its file comes from `https://github.com/jdx/mise/releases/download/`, through your [mirror rules](/guide/mirrors) like any download; when it cannot be downloaded or checked, the error says so, with the URL asked and the answer, such as `could not get mise 2026.12.6, the program Portler installs mise:maven with: https://mirror.corp.example/… (mirror for https://github.com/jdx/mise/releases/download/…) answered 404 Not Found`.
- **Versions** mean what they mean to mise: Portler asks `mise latest <tool>@<version>` and keeps the answer for a day. A listed version is taken as it is (`jq@1.7` is 1.7), a prefix takes the newest stable match (`java@21`, `java@temurin-21`), and mise's aliases work (`java@lts`, `latest`). When mise cannot reach the network, Portler uses mise's answer from earlier, however old, and says so. With no answer from earlier, it runs the newest installed version that is the one asked for or starts with it and a `.`, `-` or `+`; an alias such as `lts` then fails.
- **The install:** mise installs the tool into the entry's own folder (`~/.portler/runtimes/mise/<tool>/<version>-<os>-<arch>/`, with a `+` for each further `:` in the name), and Portler links each program from mise's bin folders into its `bin` folder, which goes first on `PATH`. Only `PATH` is set: variables mise would set for a tool (such as `JAVA_HOME`) are not. Prefer Portler's own entry where there is one (`java@21` sets `JAVA_HOME`).
- **Apart from your mise:** this mise reads no `mise.toml`, `.tool-versions` or mise config of the project or your home, no default package list (`~/.default-python-packages`, `~/.default-gems`, `~/.default-go-packages`, `~/.default-npm-packages`), no `MISE_*` variable from the environment, and keeps its cache under `~/.portler/runtimes/.mise/`. It gets no forge token from the environment (`GITHUB_TOKEN`, `GH_TOKEN`, `GITLAB_TOKEN`, …) and does not read the logins of `gh`, `glab` or `fj`: a `token` login for `api.github.com` in the user config's [`logins:`](/guide/mirrors#logins) reaches it as `GITHUB_TOKEN`, unless a mirror rule is a regular expression or could change a GitHub URL, as mise would send the token to the mirror.
- **Backends:** `asdf` and `vfox` plugins are turned off, as they run code from a plugin's git repository that nothing checks. Every other backend works. `npm:`, `pipx:`, `cargo:`, `go:` and `gem:` need their language on `PATH` while they install, from the shell, not from Portler's other entries.
- **The check** is mise's own, which differs by backend: aqua's checksums and signatures, GitHub's attestations, a release's checksum file. Portler checks only the mise binary.
- **Network:** mise gets your [mirror rules](/guide/mirrors) (they have the same format as mise's `url_replacements`), proxy and CA settings; as for Portler's own downloads, this machine is never reached through the proxy. A rule to a plain `http` mirror other than this machine is left out, as Portler downloads nothing over plain `http` from elsewhere, and a rule with a lookahead or lookbehind (`(?=`, `(?<!`) stops the install, as mise cannot read it. mise also asks `mise-versions.jdx.dev` for versions and `api.github.com` for release files, so a mirror setup needs rules for those as well.
- **Logins:** of the [logins](/guide/mirrors#logins), mise gets the username and password ones for the hosts Portler would send them to, in a netrc file (only your user can read it) that is removed when mise ends. What mise runs while it installs (an npm `postinstall` script, a cargo `build.rs`) can read that file too, and the GitHub token above. A host a rule reaches over plain `http` gets no login. If Portler is killed while mise runs, the next `mise:` install removes it. A login with a space or a quote in it cannot go in a netrc: Portler says so, and mise goes without it. A bearer `token` login reaches mise only as the GitHub token above.
- `up docker` and `up k8s` cannot build an image with a `mise:` entry yet: give that service its own `image` or `dockerfile`.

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
| `portler run <service> -- <command>` | The service's entries, with its env |
| [`portler exec -- <command>`](/reference/cli/exec) (`portler x`) | The top-level entries, or with `--service` that service's; nothing else of the project |

A container service's healthcheck command runs on this machine without the tools; it usually calls `docker exec`.

### Your own commands

`portler x -- <command>` runs any command with the tools, without changing `PATH` in your shell, also from a subfolder of the project (in a git checkout; outside one, only the current folder counts):

```bash
portler x -- node -v
portler x -- npm test
portler x --service worker -- go build ./...
```

It stays in the current folder and adds only the tools, not the project's env. See [`portler exec`](/reference/cli/exec).

The tools come first on `PATH`, so a child process (`npm` starting `node`) finds the same version. Some also set variables, which replace a value from your shell or env files:

| Tool | Sets |
| --- | --- |
| `go` | `GOROOT`, and `GOTOOLCHAIN=local` unless you set `GOTOOLCHAIN` yourself, so a `toolchain` line in `go.mod` cannot switch to another Go |
| `java` | `JAVA_HOME` |
| `maven` | `MAVEN_HOME`, for tools that look for the install (the Maven Invoker, IDEs), so none finds a Maven your shell set; `mvn` itself finds its own |
| `gradle` | `GRADLE_HOME`, for the same reason; `gradle` itself finds its own, and `GRADLE_USER_HOME` (its cache and settings) stays yours |
| `dotnet` | `DOTNET_ROOT` |
| `elixir` | `ELIXIR_ERL_OPTIONS=+fnu` unless you set it, so Erlang reads file names as UTF-8 without a UTF-8 locale |

## Downloads and the cache

A missing version is downloaded before anything starts, with a `[portler] runtime:` line on stderr. Later runs take a few milliseconds.

1. Portler reads the tool's release list (see the table below). It keeps the list for a day.
2. It picks the newest release that matches the entry and has a build for this machine.
3. It downloads the archive (`.tar.gz`, `.tar.xz` or `.zip`) over HTTPS and compares it with the checksum the project publishes (SHA-256, or SHA-512 for .NET and Maven; some Java vendors publish only SHA-1). A mismatch installs nothing.
4. It unpacks the archive with its own reader, which refuses any path or link that would land outside the runtime's folder. Erlang's Linux builds then run their own `Install` script, which writes the paths of the install into it.

A [`mise:` entry](#any-tool-mise-installs) is the exception: mise reads the list and installs the tool.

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

`mise-versions.jdx.dev` and `mise-java.jdx.dev` are the lists [mise](https://mise.jdx.dev) itself reads. They only name the versions (and, for Java, each vendor's download and checksum); the files come from each project.

Installs live in `~/.portler/runtimes/<tool>/<version>-<os>-<arch>/`, shared by every project on the machine ([`PORTLER_GLOBAL_DIR`](/reference/environment#variables-portler-reads) moves it). Two commands that need the same version at once download it once. To free space, delete a version's folder while nothing uses it. A crashed or interrupted install leaves a lock the next run takes over after 15 seconds, and a download folder in `.staging/` that is removed after a day.

`npm install -g` writes into the shared Node.js folder, so a global package is there for every project using that version. Prefer project dependencies and `npx`.

A tool's self-update (`bun upgrade`, `deno upgrade`) replaces the shared install of that version, for every project that uses it, also with a [lock](#locking-versions). Change `runtime:` instead. When the tool's main program (such as `bun`, `bin/node`) differs in size from the one Portler installed, commands that use it warn; delete that version's folder to get the release back. An install made by an older Portler, a forge release and a `mise:` tool are not checked this way.

Without a network:

- An installed exact version (`node@24.11.0`), or an installed version [`portler.lock`](#locking-versions) names, needs no network at all.
- For a prefix such as `node@24`, Portler uses the release list from earlier today; when it has none and cannot fetch one, it runs the newest installed match and says so.
- A version that is not installed needs the network.

Linux (glibc, and musl where the project publishes a build) and macOS are supported, on x64 and arm64. Windows is not.

### What is checked, and what is not

The archive's checksum comes from the same site as the archive, or from a list on another site, over HTTPS. That catches a broken or swapped download on the way, but not a compromised release site. Through a [mirror](/guide/mirrors), both come from the mirror, so it has to be one you trust. Five tools are signed, and Portler checks the signature against keys written into Portler itself, so a mirror or a compromised site cannot forge it:

- **Node.js:** `SHASUMS256.txt` counts only with a valid `SHASUMS256.txt.sig` from one of the Node.js releasers' keys ([nodejs/release-keys](https://github.com/nodejs/release-keys); RSA and Ed25519 keys). Releases before 6.9 have no `.sig` and are refused. A Node.js mirror must serve the `.sig` too, so unofficial-builds.nodejs.org, which has none, cannot be one.
- **Swift:** swift.org publishes no checksum, only an OpenPGP signature of each file, checked against [Swift's release keys](https://www.swift.org/keys/all-keys.asc): only the key of that major version counts. The folder in the archive must also name the build asked for, since a signature does not cover a file's name.
- **Zig:** each file's minisign signature, against the Zig project's key.
- **Maven:** each archive's `.asc`, against the keys in the Apache Maven project's [KEYS](https://downloads.apache.org/maven/KEYS) file (its RSA and Ed25519 keys that have not expired). The folder in the archive must also name the release asked for.
- **Gradle:** each zip's `.asc`, against [Gradle's keys](https://gradle.org/keys/): its signing subkey, and the key before it, which Gradle retired on 2026-08-08 at 12:00 UTC (not because it leaked) and which signed every release before 9.7.1 and 8.14.6. A signature that key made after then is refused. The folder in the zip must also name the release asked for.

The Node.js, Zig, Maven and Gradle checks run on this machine; an image build relies on the checksum. Portler reads a Maven or Gradle signature before the download, so a release signed by a key it does not know is not downloaded. `portler lock` and writing a generated image read it too (once, then from its copy), so a mirror must serve the `.asc` files next to the archives. A release signed with a key newer than your Portler is refused until Portler is updated. Portler does not check sigstore signatures (Ruby, Erlang on macOS); from those it only reads the checksum. Plain `http` is only accepted for `localhost`, never as a redirect from `https`. An image built for `up docker` or `up k8s` downloads inside Docker, where only `https` works, so a `localhost` mirror serves local runs only.

Behind a proxy, a company CA or a mirror such as JFrog Artifactory, see [Proxies and mirrors](/guide/mirrors).

### Locking versions

`node@24` runs the newest 24 release, so two machines, or one machine a week apart, can run different versions. [`portler lock`](/reference/cli/lock) writes `portler.lock` next to `portler.yml`. For each entry it records the version, and for every machine the upstream URL and checksum of each download. Commit it. From then on every command installs exactly that and stops with an error on anything else: an entry that is not in the lock, or a download whose URL or checksum differs. `portler lock --upgrade` moves the entries to newer releases, and `portler lock --check` tells CI whether the lock still covers `portler.yml`.

The lock names no mirror, so mirror rules still apply. A `mise:` or `swift` entry is locked to its version only: mise checks its own downloads, and swift.org publishes no checksum, so each install checks the Swift signature instead. A Swift build is per Linux distribution, so a machine on another one may find no build of the locked version.

## In Docker and Kubernetes mode

`portler up docker` and `portler up k8s` run every service in a container. A service with a `runtime` and a `command` needs no Docker config for that: Portler builds an image from what `portler.yml` already says.

| In `portler.yml` | In the image |
| --- | --- |
| `runtime` | Downloaded and checked in the build, under `/opt/portler/runtimes` |
| The project folder | Copied to `/app` |
| Top-level `setup` steps | Run in `/app`, with the top-level entries |
| The service's `setup` steps | Run in the service's `cwd`, with the service's entries |
| `command` (`prod.command` under `--prod`) | What the container runs |

Portler resolves each entry on this machine first, so the image gets the same version that runs here. It writes that version's Linux download URLs and checksums for amd64 and arm64 into the Dockerfile, and the build runs `curl`, `sha256sum -c` (or `sha512sum`, `sha1sum`) and `tar` or `unzip`. Nothing from Portler is in the image. Portler keeps the release list and the checksums it read, so only the first build of a version needs the network on this machine (the build itself downloads unless Docker has the layer cached).

The service then behaves like any other [Docker service](/guide/docker): `port` is the port inside the container, references such as `${db.address}` resolve to the in-network address, and the app has to listen on `0.0.0.0`.

The image runs as user 10001, not root, like your commands on this machine. The setup steps run as that user too, so they cannot `apt-get install`; `/app`, `HOME` (`/home/app`) and the runtimes belong to it, so `npm install -g` still works. `LANG` is `C.UTF-8`, so tools read and write file names and text as UTF-8, in the setup steps too; set `LANG` (or `LC_ALL`) in the service's `env` for another locale that the image has (the base image has only `C`, `POSIX` and `C.UTF-8`; others need an image of your own). In Kubernetes mode such a service runs with the [restricted](/reference/cli/k8s-render#security-settings) settings by default.

A service with `image`, `build` or `dockerfile` (at the top or in a `docker:` block) is a Docker service of its own and uses that instead: nothing is generated for it. `volumes`, `env`, or a `docker:` block without an image or build (only volumes, env or a `command`) keep the generated image. A `docker:` block without an image or build of its own uses the top-level `build` or `dockerfile`, unless the service names its `image`. A service with top-level `volumes` runs in a container in plain `portler up` too, so Portler builds its image there as well.

### Volumes and the image user

The image creates the folder of each volume (`/data` for `@app-data:/data`) owned by user 10001, so the service can write to its volumes. The folders it has to create above it belong to that user too: for `@cache:/home/app/.cache/other`, `/home/app/.cache` is the user's, so tools can still make their own cache folders next to the volume.

- **A new Docker volume** takes the owner of the folder it is mounted on, so it starts out writable. This holds for `portler up` and for the volumes of [`compose render`](/reference/cli/compose-render).
- **A managed `@name` volume that belongs to root** (filled by an earlier image of the service that ran as root, or a new `nocopy` volume): on `up`, Portler sees that and gives the volume's root-owned files to user 10001, with a notice. Files of another user (a database that shares the volume) keep their owner. It does that only for `@name` volumes labelled as this project's, and not for read-only (`:ro`) ones.
- **Another named volume** (`data:/data`, or a volume from `compose render`) keeps its owner. If it belongs to root, give it to the image user once: `docker run --rm -v <volume>:/data debian:13-slim chown -R 10001:10001 /data`.
- **A bind mount** (`./data:/data`) on Linux keeps the owner of the folder on this machine, usually your own user, which user 10001 cannot write to. Use a managed `@name` volume instead, or make the folder writable for it: `sudo chown -R 10001:10001 ./data` (your user then needs `sudo` to change it) or `chmod -R a+rwX ./data`. Docker Desktop on macOS and Windows maps file ownership, so there it works as it is.
  On Linux, what the container then writes into the bind mount belongs to user 10001, with the modes the app gives it (often `rw-r--r--` and `rwxr-xr-x`). After the `chmod` fix, your user can still remove a new file directly in the folder, but not what is inside a new subfolder: `rm -rf ./data/sub` says "Permission denied". After the `chown` fix, it cannot remove any of them. Remove them without `sudo` through a container: `docker run --rm -v "$PWD/data:/d" docker.io/library/debian:13-slim rm -rf /d/sub`. To take all files back, run `chown -R "$(id -u):$(id -g)" /d` the same way; with rootless Docker or Podman, where root in the container is your user, run `chown -R 0:0 /d` instead. The app then cannot write there until you make the folder writable for it again. With Podman, write `podman` for `docker`. For what the app writes, a managed `@name` volume avoids all of this.
- **In Kubernetes** the pod gets `fsGroup: 10001`, so the cluster makes a PersistentVolumeClaim writable for the user, also one written before (on storage that supports fsGroup, as most does).

### Setup steps run in the build

- The service's `setup` steps run while the image builds, not on this machine. An `if_missing` step runs when its path is not in the image.
- Top-level `setup` steps run in the image too, in every service's image. `up docker` also still runs them on this machine, as before; `up k8s` runs no setup on this machine. So a top-level step that builds the whole project runs in each image, and a service with its own tool version gets both versions: put a step that only one service needs in that service's `setup`.
- The steps get no env from `portler.yml` and cannot reach other services, so a step that needs a running database (a migration) fails there. Give that service a `docker:` block with its own image or build, or run the step as a [task](/reference/configuration#tasks).
- `--no-setup` does not skip them: they are part of the image. With [`--image`](/guide/docker#prebuilt-images) nothing is built, and the steps are expected to be in the pinned image.

### What is left out of the image

The project's own `.dockerignore` applies (with Podman, its `.containerignore` when there is one). Portler adds `.git`, `.portler`, every `node_modules` folder, every `.env` and `.env.*` file except `.env.example`, the paths `if_missing` steps create and the `use_env` files, so a host build or an env file with secrets is not copied in. Env values reach the container when it starts, as for every Docker service. A secret kept in a file with another name needs a line in that ignore file (with Podman, `.containerignore` when there is one, else `.dockerignore`). A `!` line there brings an env file back in, such as `!.env.production` for one that is committed on purpose; the `use_env` files stay out either way.

`.gitignore` is not read. Caches and build output inside the project (`.cache/`, `target/`, `bin/` and `obj/`, `zig-out/`, `_build/`, a `.venv`) are copied into the build and the image unless the ignore file lists them, which makes big images and can put programs built for this machine (macOS, say) into a Linux image. List them in the project's `.dockerignore`.

### Limits

- With Docker, the build needs BuildKit (the default of current Docker), because only BuildKit reads the ignore file Portler writes next to the Dockerfile; Portler sets `DOCKER_BUILDKIT=1` for it, so a Docker without BuildKit fails the build instead of copying env files in. Podman reads that file itself.
- The image is built on `docker.io/library/debian:13-slim` with `git`, `curl` and CA certificates, plus what a tool needs to run: `gcc` and `libc6-dev` for Rust (it links with them), `libicu76` for .NET, `libatomic1` for Node.js, and `unzip` or `xz-utils` to unpack. There is no C compiler or `make` for the other tools. Any other compiler or system library a step needs is not there; use your own `dockerfile` (a `docker:` block with `build:`) then. That is the case for a Ruby app with native gems: Puma's `nio4r` cannot build (`The compiler failed to generate an executable file`) and needs `gcc libc6-dev make` (the `pg` gem 1.6 and later ships prebuilt and needs none of it). The same goes for Erlang/Elixir NIFs and Python packages without wheels. The base image and apt's packages can come from your mirrors: see [Proxies and mirrors](/guide/mirrors#in-docker-and-kubernetes-mode).
- Every change to the project runs the setup steps again in the next build. A hand-written Dockerfile can cache an install step better.
- A `mise:` or `swift` entry cannot be built into the image yet.
- [`compose render`](/reference/cli/compose-render) refuses a service whose image Portler builds from `runtime:`, as Docker Compose cannot build it: pin its image with `--image` or `--release`.
- The image has nothing the entries do not bring: a `maven` or `gradle` entry needs a `java` entry next to it, and `elixir` an `erlang` one, or Portler stops before the build and says so. Plain `k8s render`, which builds nothing, refuses the same entries.
- The tools are on `PATH` in a login shell, which is how Portler runs the command, and a `command` healthcheck in `compose render` and `k8s render --prod`. For `docker exec`, use `docker exec <container> sh -lc '<command>'`.
- The Dockerfile is written to `.portler/build/<service>.Dockerfile` on every build, so read it there but do not edit it. When a step fails, Docker repeats its command several times; Portler prints each install script in it as `[install script for <tool> <version>, see .portler/build/<service>.Dockerfile]`, and a failed download ends with the tool, its version and the URL (without its query) curl could not get. The build's whole output, as it was printed, is kept in `.portler/build/<service>.build.log`, and a failed build's error names that file. It is readable by you only, because it is kept unchanged and can hold a login, for example a proxy's.

## Checking versions

[`portler check`](/reference/cli/check) looks up the version every `runtime` entry resolves to: known advisories on OSV.dev, a newer security release, and its end-of-life date. It also lists the [`end_of_life`](/guide/databases#end-of-life) dates of the project's presets.

For a tool whose advisories OSV.dev files by git repository (Node.js, Python, Ruby, Erlang, Bun, Deno), `check` asks both by version and by the commit of the release's tag, which it reads from GitHub with one small git request. OSV.dev lists some advisories by commit only. When GitHub cannot be reached, `check` still lists the advisories by version and says the rest was not checked.

Not every tool is covered by each source. Where one is not, `check` says "not covered" instead of reporting nothing:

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
