# Network access

Every host Portler itself contacts, which command contacts it, and how to point it elsewhere or turn it off. Use it to write firewall or proxy rules, or for a security review.

**Portler sends no telemetry.** It has no usage statistics, crash reports or analytics, and nothing on this page sends data about you or your project, except the version numbers named below.

## How requests leave the machine

- Every request uses HTTPS. Portler also accepts plain HTTP to `localhost`, for a local mirror. `install.sh` takes HTTPS, plain HTTP to `localhost`, or a `file://` folder.
- Portler's own requests go through the [proxy](/guide/mirrors#proxy) in `HTTPS_PROXY`, the user config or the [admin policy](/guide/admin-policy).
- Every URL goes through the [mirror rules](/guide/mirrors#mirrors), so a rule can point any host on this page at your own mirror.

## Hosts Portler contacts

| Host | When | What is sent | Change or turn off |
| --- | --- | --- | --- |
| `github.com` (downloads redirect to GitHub's asset host, `release-assets.githubusercontent.com`) | The standalone binary: [`portler update`](/reference/cli/update), [`portler interactive install`](/reference/cli/interactive) (also when you say yes to it in `portler -i`, which first looks up its size), and the [new release notice](/reference/cli/update#new-release-notice) at most once a day; `install.sh` | Nothing beyond the request for a release and its files (the latest release; for the app, the release of the running Portler) | `PORTLER_RELEASES_URL`; `PORTLER_NO_UPDATE_CHECK=1` or the [admin policy](/guide/admin-policy) turns the notice off |
| `registry.npmjs.org` | The npm package: `portler update` and the new release notice, at most once a day | Nothing beyond the request for the latest version of `portler` | `PORTLER_NPM_REGISTRY`; `PORTLER_NO_UPDATE_CHECK=1` or the [admin policy](/guide/admin-policy) turns the notice off |
| `api.osv.dev` | [`portler check`](/reference/cli/check) only | The tool name and version of each runtime | `PORTLER_OSV_API`; don't run `check` |
| `endoflife.date` | `portler check` only | The product and release line (`nodejs` and `24`, `go` and `1.27`) | `PORTLER_ENDOFLIFE_API`; don't run `check` |
| `github.com`, `gitlab.com`, `codeberg.org` (git) | `portler check` only, for a tool whose advisories are filed by git repository: the commit of the release's tag. On `github.com` for Node.js, Python, Ruby, Erlang, Bun, Deno and `github:` entries; on `gitlab.com` and `codeberg.org` for `gitlab:` and `forgejo:` entries of those hosts | One small git request that names the repository and the tag | A [mirror rule](/guide/mirrors#which-downloads-go-through-it); don't run `check` |
| The hosts of each `runtime:` tool | See [Runtime downloads](#runtime-downloads) | | |

The new release notice never runs in CI (`CI` is set), without a terminal, as root, with `--json`, after a command that failed, or from a source checkout.

## Runtime downloads

A command that needs a [`runtime:`](/guide/runtimes) version contacts the hosts of that tool: `up`, `restart`, `setup`, `run`, `exec`, `env`, `start`, `up k8s`, `lock` and `check`.

- The release list is fetched at most once a day. `check` and `lock` fetch it every time.
- A download happens only when the version is not installed. An installed exact version, or one `portler.lock` names, needs [no network](/guide/runtimes#downloads-and-the-cache) on this machine. An image build still reads the release list.
- Nothing is sent beyond the requests for the release list, the checksum and signature files, and the archive.

| Tool | Hosts |
| --- | --- |
| `node` | `nodejs.org` |
| `go` | `go.dev` for the release list, `dl.google.com` for the files |
| `python` | `mise-versions.jdx.dev`, `github.com` |
| `java` | `mise-java.jdx.dev`, and the download site of the JDK's vendor |
| `maven` | `repo.maven.apache.org` |
| `gradle` | `services.gradle.org` (zips redirect to `github.com`, signatures to `downloads.gradle.org`) |
| `rust` | `mise-versions.jdx.dev`, `static.rust-lang.org` |
| `ruby` | `github.com` |
| `bun`, `deno` | `mise-versions.jdx.dev`, `github.com` |
| `dotnet` | `mise-versions.jdx.dev`, `builds.dotnet.microsoft.com` |
| `zig` | `ziglang.org` |
| `erlang` | `builds.hex.pm` on Linux, `github.com` on macOS |
| `elixir` | `builds.hex.pm` |
| `swift` | `www.swift.org`, `download.swift.org` |
| `github:`, `gitlab:` and `forgejo:` entries | `api.github.com`, `gitlab.com`, `codeberg.org` or the host the entry names, and the host its release files are on |
| `mise:` entries | `github.com` for mise itself, then the hosts mise uses for that tool |

Downloads from `github.com` redirect to GitHub's asset host. `mise-versions.jdx.dev` and `mise-java.jdx.dev` are the version lists [mise](https://mise.jdx.dev) reads; the files come from each project. [Downloads and the cache](/guide/runtimes#downloads-and-the-cache) names the exact list and checksum file of each tool.

To change where they go, write a [mirror rule](/guide/mirrors#mirrors) for the host. `PORTLER_NODE_MIRROR` and `PORTLER_GO_MIRROR` are short forms for Node.js and Go.

## Through Docker and kubectl

Portler runs `docker` and `kubectl` (and `kind`, `k3d` or `minikube` to load a built image into that cluster), which pull images with your own login and registry settings:

- the `image:` of each service, and the images of the built-in [presets](/guide/databases) (`postgres`, `mysql` and `redis` from Docker Hub; Docker lists the hosts a pull from Docker Hub needs in its [allowlist](https://docs.docker.com/desktop/enterprise/allow-list/));
- the `FROM` images of a service's own [`build:`](/reference/configuration#build) Dockerfile, and whatever its steps download;
- `alpine:3` to copy a volume in Docker: [`portler volumes fork` and `fork-set`](/reference/cli/volumes), and the first `up` of a [git worktree or clone](/guide/volumes#git-worktrees-and-clones);
- `debian:13-slim` as the base of images Portler [builds from `runtime:`](/guide/runtimes). Such a build also runs `apt-get` (Debian's package mirrors) and downloads the runtimes from the hosts above.

`up k8s` talks only to a [local cluster](/guide/kubernetes#local-clusters-only), unless `PORTLER_ALLOW_K8S_CONTEXT` and `PORTLER_ALLOW_K8S_ENDPOINT` allow another one; then `kubectl` sends the project's manifests, with their env values, to that API server.

## Healthchecks

A service with an `http` [healthcheck](/reference/configuration#healthcheck) gets a `GET` from Portler itself while it starts: to its assigned port on this machine, or to the `url:` the healthcheck names. That URL can be any host, over plain HTTP too, and carries whatever `portler.yml` puts in it. A `command` healthcheck is your project's own command, as below.

## What Portler does not contact

- [`up --share`](/guide/sharing) reads the local `tailscale` CLI only; it never calls Tailscale's servers itself.
- The [proxy](/guide/proxy) and the share forwarders only accept connections and pass them to your own services.
- Commands in `portler.yml` (`setup`, `command`, tasks, `command` healthchecks) are your project's own and reach whatever they reach. Portler does not limit them.
