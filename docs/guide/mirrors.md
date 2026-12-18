# Proxies and mirrors

Portler downloads a few things itself: the tools of [`runtime:`](/guide/runtimes), the answers [`portler check`](/reference/cli/check) reads, and new releases for [`portler update`](/reference/cli/update) and the [interactive app](/reference/cli/interactive). It also names the images Docker pulls and writes the Dockerfiles of [generated images](/guide/runtimes#in-docker-and-kubernetes-mode). In a company network these often may not go straight to the internet. Portler can go through an HTTP proxy, trust a company CA, and fetch everything from a mirror such as JFrog Artifactory or Nexus.

| You have | Set |
| --- | --- |
| An HTTP proxy | `HTTPS_PROXY` and `NO_PROXY`, or `proxy:` in your user config |
| A proxy or mirror with a company CA | Nothing if the CA is in the system's store, but an image build only gets a CA you name; `ca_certs:` in your user config or `PORTLER_CA_CERTS` |
| A mirror for an upstream site | `mirrors: urls:` in your user config, or `PORTLER_URL_REPLACEMENTS` |
| A registry mirror for images (Docker Hub, ghcr.io) | `mirrors: images:` in your user config, or `PORTLER_IMAGE_REPLACEMENTS` |
| A Debian mirror for generated images | A mirror rule for `http://deb.debian.org/debian/` |
| A mirror that needs a login | `logins:` in your user config, or a `machine` entry in `~/.netrc` |

## Where the settings go

- **The environment:** the variables below. Handy in CI.
- **The user config:** `~/.portler/config.yml`, or the file `PORTLER_CONFIG` names. It is yours alone and never part of a project.
- **The [admin policy](/guide/admin-policy)** of the machine, if it has one.

[Precedence](/guide/admin-policy#precedence) says which one wins: without a policy, the environment comes before the user config.

None of it goes in `portler.yml`, on purpose. A mirror, a proxy or a CA is a fact about the network a machine is in, not about the app, and the same `portler.yml` must work on a laptop at home, in a company network and in CI without an edit. A `mirrors:` key in `portler.yml` is an error that says where it goes instead. To set up every machine of a team, hand out the user config file, set `PORTLER_CONFIG` or the variables in the machines' setup, or install an [admin policy](/guide/admin-policy).

### The user config

```yaml
# ~/.portler/config.yml
mirrors:
  urls:
    "https://nodejs.org/dist/": "https://artifactory.corp.example/artifactory/nodejs-dist/"
  images:
    "docker.io/": "artifactory.corp.example/docker-remote/"
logins:
  artifactory.corp.example:
    username: ci-user
    password_env: ARTIFACTORY_TOKEN   # the variable that holds it
  ghcr.example:
    token_env: GHCR_TOKEN             # sent as a bearer token
ca_certs:
  - ~/certs/corp-root.pem
proxy:
  https: http://proxy.corp.example:3128
  no_proxy: [corp.example, 10.0.0.0/8]
```

| Key | Meaning |
| --- | --- |
| `mirrors.urls` | [Mirror rules](#mirrors) |
| `mirrors.images` | [Image rules](#docker-images) |
| `logins.<host>` | The login for one host: `username` with `password` or `password_env` (HTTP basic auth), or `token` or `token_env` (a bearer token). A login whose variable is not set is left out. Prefer the `_env` forms, so the file holds no secret |
| `ca_certs` | PEM files of CAs to trust, besides Node.js's own and the system's. A relative path is relative to the config file |
| `proxy.https`, `proxy.http`, `proxy.no_proxy` | Each one used when the environment names no proxy for its protocol (`HTTPS_PROXY`, `HTTP_PROXY`, or `ALL_PROXY` for both), or no `NO_PROXY`; see [the proxy](#proxy) |

## Proxy

Portler reads the same variables as curl, lowercase first:

| Variable | Effect |
| --- | --- |
| `HTTPS_PROXY` | The proxy for `https` downloads, which is all of them. `http://host:port` or `https://host:port`; a login goes in the URL (`http://user:pass@proxy:3128`) |
| `HTTP_PROXY` | The proxy for plain `http`. Portler only uses plain `http` for a mirror on this machine, which never goes through a proxy |
| `ALL_PROXY` | Used when the one above is not set |
| `NO_PROXY` | Hosts reached directly, separated by commas: `*`, a host or domain (`corp.example` and `.corp.example` cover the domain and its subdomains, `*.corp.example` only the subdomains), an IP, or an IPv4 range such as `10.0.0.0/8`, each with an optional `:port` |

Without an [admin policy](/guide/admin-policy), the environment wins per protocol, and the user config's `proxy:` fills in what it leaves out:

| The environment sets | `https` downloads go through | `http` goes through |
| --- | --- | --- |
| Nothing | `proxy.https` | `proxy.http` |
| `HTTP_PROXY` only | `proxy.https` | `HTTP_PROXY` |
| `HTTPS_PROXY` only | `HTTPS_PROXY` | `proxy.http` |
| `ALL_PROXY` | `HTTPS_PROXY`, else `ALL_PROXY` | `HTTP_PROXY`, else `ALL_PROXY` |

`ALL_PROXY` names a proxy for both protocols, so with it set the config's `https` and `http` count for neither. The config's `no_proxy` counts when the environment sets no `NO_PROXY`. To skip the config's proxy in one shell, set `NO_PROXY='*'`. The same values go to mise and to the builds of [generated images](#in-docker-and-kubernetes-mode).

An [admin policy](/guide/admin-policy#precedence) can set a proxy too:

- **Locked proxy:** its `https`, `http`, and `no_proxy` replace all proxy settings from the environment and user config — including for mise and image builds.
- **Unlocked proxy:** it fills in whatever the environment and user config leave out, in the same per-protocol way.

Errors and `portler policy` always say where the active proxy was set (an environment variable, a key in the user config, or a key in the policy file).

`localhost` and `127.x.x.x` are always reached directly. SOCKS proxies are not supported. The proxy's login never shows in Portler's messages.

### When a download fails

A failed download reports the actual URL Portler requested (after mirror rules), the upstream URL a rule replaced, and either the proxy with where it was set (`HTTPS_PROXY`, `proxy.https` in the user config, or `network.proxy.https` in the admin policy) or that no proxy was used. An error about the proxy itself (such as a non-URL or a `socks5://` URL) names its source the same way:

```text
https://mirror.corp.example/node/v24.2.0/node-v24.2.0-linux-x64.tar.xz (mirror for https://nodejs.org/dist/v24.2.0/node-v24.2.0-linux-x64.tar.xz, through the proxy http://proxy.corp.example:3128 from HTTPS_PROXY) answered 404 Not Found
https://nodejs.org/dist/index.json (without a proxy): no data for 30 s
```

After a redirect, the message names the URL that failed and the request that redirected to it (`redirected from …`). A URL in a message never carries a login or a query.

- **`mise:` downloads:** when mise cannot reach the proxy for a [`mise:` entry](/guide/runtimes#any-tool-mise-installs), Portler shows the same short line instead of mise's retry messages (`could not reach https://api.github.com/… (through the proxy http://127.0.0.1:3128 from HTTPS_PROXY): cannot connect to the proxy: Connection refused (os error 111)`).
- **Generated image builds:** when a download fails inside a [generated image](#in-docker-and-kubernetes-mode) build, the last line names the service, the tool, and curl's error (`the image build for app could not download github:jqlang/jq 1.7.1: curl: (7) Failed to connect to …`), and repeats the warning about a proxy on this machine when there is one.
- **User config mistakes:** an unknown key or wrong value type in the user config is shown as a config error with the file path and a suggestion for a misspelled key (`the user config /home/you/.portler/config.yml: unknown key "proxi" (did you mean "proxy"?); use "mirrors", "logins", "ca_certs", "proxy"`), not as a project install error. A line under it says [how to update](/reference/versions#when-a-project-needs-another-portler), since a newer Portler may know the key.

## Company CA

Every download checks the server's certificate. Portler trusts:

- the CAs Node.js ships with;
- the system's CA store, where Node.js can read it (Node.js 22.15 and later, and the [standalone binary](/guide/install));
- the PEM files in `NODE_EXTRA_CA_CERTS` (a file that is not there is left out, as Node.js does);
- the PEM files in `PORTLER_CA_CERTS` (several separated by `:`), and in `ca_certs` of the user config and the [admin policy](/guide/admin-policy).

A company proxy that opens HTTPS traffic needs its CA in one of these. Portler never turns the check off.

## Mirrors

A mirror rule sends any URL Portler downloads to a mirror. The rules use the format of mise's [`url_replacements`](https://mise.jdx.dev/url-replacements.html), so one set of rules can serve both. In the environment, `PORTLER_URL_REPLACEMENTS` holds them as JSON:

```sh
export PORTLER_URL_REPLACEMENTS='{
  "https://nodejs.org/dist/": "https://artifactory.corp.example/artifactory/nodejs-dist/",
  "regex:^https://github\\.com/([^/]+)/([^/]+)/releases/download/(.+)": "https://artifactory.corp.example/artifactory/github/$1/$2/$3"
}'
```

- A plain key is replaced wherever it appears in the URL. Write the scheme and the trailing `/` to match one site.
- A key starting with `regex:` is a regular expression, read by JavaScript with Rust's `(?P<name>…)` also accepted. The value can use its groups as `$1`, `${1}`, `$name` or `${name}`; as in mise, a bare name takes every letter, digit and `_` after the `$`, so write `${1}_x` for group 1 followed by `_x`.
- A plain rule leaves a URL that already holds its value alone, so a redirect inside the mirror is not rewritten twice.
- The rules are tried in the order of [precedence](/guide/admin-policy#precedence) (without a policy: the environment's, then the user config's). The first one that turns the URL into a different valid URL wins; the rules do not chain.
- They apply to every hop of a redirect, too.
- A rule that leads to plain `http` works only for `localhost`. Every other mirror needs `https`.

`PORTLER_NODE_MIRROR` and `PORTLER_GO_MIRROR` still work: each is a rule for `https://nodejs.org/dist`, or for both `https://go.dev/dl` and `https://dl.google.com/go`, right after `PORTLER_URL_REPLACEMENTS`.

Portler keeps upstream URLs in its cache and in the [runtime folders](/guide/runtimes#downloads-and-the-cache), and keeps a release list per mirror, so switching a mirror on or off never mixes them up.

### JFrog Artifactory

For each upstream site, create a **generic remote repository** whose URL is that site, and point a rule at `https://<artifactory>/artifactory/<repo-key>/`:

| Upstream | Remote repository URL | Rule |
| --- | --- | --- |
| Node.js | `https://nodejs.org/dist/` | `"https://nodejs.org/dist/": "https://<artifactory>/artifactory/nodejs-dist/"` |
| Go downloads | `https://dl.google.com/` | `"https://dl.google.com/go/": "https://<artifactory>/artifactory/google-dl/go/"` |
| GitHub release files (Python, Bun, Deno, Ruby, Erlang on macOS, some Java vendors) | `https://github.com/` | `"regex:^https://github\\.com/(.+)/releases/download/": "https://<artifactory>/artifactory/github/$1/releases/download/"` |
| mise's version lists (Python, Rust, Bun, Deno, .NET) | `https://mise-versions.jdx.dev/` | `"https://mise-versions.jdx.dev/": "https://<artifactory>/artifactory/mise-versions/"` |
| Java's list | `https://mise-java.jdx.dev/` | `"https://mise-java.jdx.dev/": "https://<artifactory>/artifactory/mise-java/"` |
| Rust | `https://static.rust-lang.org/` | `"https://static.rust-lang.org/": "https://<artifactory>/artifactory/rust-static/"` |
| Maven | `https://repo.maven.apache.org/maven2/`, as a Maven remote repository | `"https://repo.maven.apache.org/maven2/": "https://<artifactory>/artifactory/maven-remote/"` |
| Gradle | `https://services.gradle.org/` | `"https://services.gradle.org/": "https://<artifactory>/artifactory/gradle-services/"` |
| Erlang and Elixir | `https://builds.hex.pm/` | `"https://builds.hex.pm/": "https://<artifactory>/artifactory/hex-builds/"` |
| .NET | `https://builds.dotnet.microsoft.com/` | `"https://builds.dotnet.microsoft.com/": "https://<artifactory>/artifactory/dotnet/"` |
| Zig | `https://ziglang.org/` | `"https://ziglang.org/": "https://<artifactory>/artifactory/zig/"` |
| Swift's list and downloads | `https://www.swift.org/`, `https://download.swift.org/` | `"https://www.swift.org/": "https://<artifactory>/artifactory/swift-org/"`, `"https://download.swift.org/": "https://<artifactory>/artifactory/swift-download/"` |

[Runtimes](/guide/runtimes#downloads-and-the-cache) lists where each tool's list and checksums come from. A Java JDK comes from its vendor's own site (`corretto.aws`, `cdn.azul.com`, …): give each vendor you use a remote repository and a rule.

- **Go release list:** `https://go.dev/dl/?mode=json&include=all` cannot come from a generic remote repository, because Artifactory answers a URL ending in `/` with its own folder listing. Let Portler reach `go.dev` through the proxy for the list; the downloads themselves still come from Artifactory.
- **Ruby and macOS Erlang lists:** both are git tag lists (`https://github.com/jdx/ruby.git/info/refs`), which Artifactory refuses to serve from a generic remote repository. That is why the GitHub rule above matches only release files: the lists stay on `github.com` through the proxy.
- **Redirects (Go vs GitHub):** a generic remote repository does not follow `go.dev`'s redirect to `dl.google.com`, which is why Go downloads need their own remote. GitHub's redirect of release files to `release-assets.githubusercontent.com` is followed.
- **Metadata cache:** release lists change over time. Give each remote repository a short metadata cache period so it does not serve an old list.
- **Maven:** the Maven rule can point at the Maven Central proxy your builds already use, in Artifactory or Nexus (such as `https://nexus.corp.example/repository/maven-central/`). Portler reads `maven-metadata.xml`, the archive, its `.sha512`, and its `.asc`, so the proxy must serve all four as Maven Central does.
- **Gradle:** zips redirect from `services.gradle.org` to `https://github.com/gradle/gradle-distributions/releases/download/`, and `.asc` files redirect to `https://downloads.gradle.org/`.
  - A remote repository that follows redirects needs nothing more.
  - One that passes redirects back works on this machine — Portler applies rules to every hop (the GitHub rule above, plus one for `https://downloads.gradle.org/`) — but not in an [image build](#in-docker-and-kubernetes-mode), where `curl` follows redirects without applying mirror rules.

## Docker images

An image rule sends the images Docker pulls to a registry mirror. The key is the start of the image's full name, the value what replaces it; both end in `/`. They go in your user config, or as JSON in `PORTLER_IMAGE_REPLACEMENTS` (`{"docker.io/": "artifactory.corp.example/docker-remote/"}`):

```yaml
# ~/.portler/config.yml
mirrors:
  images:
    "docker.io/": "artifactory.corp.example/docker-remote/"
    "ghcr.io/": "artifactory.corp.example/ghcr-remote/"
```

- Rules match the name Docker pulls: `postgres:18` is `docker.io/library/postgres:18`, so the rule above makes it `artifactory.corp.example/docker-remote/library/postgres:18`. A name whose first part has a `.` or a `:`, or is `localhost`, names its registry; any other is on Docker Hub.
- A key can name a path in a registry too (`ghcr.io/acme/`). The rules are tried in the order of [precedence](/guide/admin-policy#precedence); the first that matches wins.
- A key and a value each start with a registry host that has a `.` or a port, or is `localhost`: Docker would read `registry/` as a path on Docker Hub. Docker Hub's key is `docker.io/`, however an image spells it.
- For an `image:` service, a [preset](/guide/databases), or the `alpine:3` image Portler [copies volumes](/guide/volumes) with, that Docker does not have yet, Portler pulls it from the mirror and tags it with its own name. It then runs under the name as written, so `docker ps`, `portler ps` and an image only this machine has (`docker build -t`, `docker load`, `--image`) work as before.
- A name pinned by digest (`postgres@sha256:…`) cannot be tagged, so `up` runs it under the mirror's name; the digest makes it the same image.
- `up k8s` does the same on this machine and then loads the image into kind, k3d or minikube, as it does a built one. Docker Desktop, OrbStack and the like share this machine's Docker. The manifests keep the names as written, so a cluster pulls a name pinned by digest itself, as does a context allowed with `PORTLER_ALLOW_K8S_CONTEXT`, whose images Portler cannot load.
- The base image of a [generated image](/guide/runtimes#in-docker-and-kubernetes-mode) comes from the mirror too (`FROM` names it). An image Portler builds keeps its own name.
- Files written for another machine keep the names as written: [`portler compose render`](/reference/cli/compose-render) and [`portler k8s render`](/reference/cli/k8s-render).
- This machine's Docker pulls the image, so the mirror's login is Docker's own (`docker login artifactory.corp.example`), and so is its CA. Portler's `logins:` are not used for it.
- With Artifactory, a Docker **remote repository** for `https://registry-1.docker.io` serves Docker Hub. Its key is the path after the host, as in the rule above (with the repository path method; a subdomain per repository works too: `"docker.io/": "docker-remote.artifactory.corp.example/"`).

Docker's own `registry-mirrors` in `daemon.json` still works on its own, for Docker Hub only. An image rule also covers other registries and leaves the daemon's settings alone.

## Logins

A mirror that needs a login gets it from the user config's `logins:`, or from `~/.netrc` (or the file `NETRC` names), as curl reads it:

```text
machine artifactory.corp.example login ci-user password <token or password>
```

- Each request gets only the login of its own host, so a login never follows a redirect to another host.
- A login from `logins:` goes to its host whenever Portler downloads from it.
- A login from netrc goes only to a mirror: a host a rule, `PORTLER_RELEASES_URL`, `PORTLER_OSV_API` or `PORTLER_ENDOFLIFE_API` points at. Your netrc login for `github.com`, say, stays out of Portler's downloads from GitHub, unless a rule points at `github.com`.
- A URL cannot carry a login (`https://user:pass@…`); it would show up in messages and Dockerfiles.
- An Artifactory access token works as the password, or as a bearer `token`.

## In Docker and Kubernetes mode

The image `up docker` and `up k8s` build for a [`runtime:`](/guide/runtimes#in-docker-and-kubernetes-mode) service downloads its tools inside Docker, so the build gets the same setup:

- **Mirrors:**
  - The Dockerfile downloads from the mirror URLs, giving up if a mirror does not connect within 30 seconds or sends nothing for 60 seconds.
  - A mirror on `localhost` cannot be reached from inside a build; Portler warns.
  - `curl` follows redirects without applying mirror rules, so a rule for a redirect-only host works on this machine but not in the image. Write rules for the URLs Portler names directly: with a rule for `github.com`, the mirror fetches the `release-assets.githubusercontent.com` redirect itself and the build never sees it.
- **Proxy:**
  - `docker build` gets `--build-arg HTTPS_PROXY` (and the other set proxy variables, in both upper and lower case, because `apt` reads only `http_proxy`) by name. Values come from your environment or user config, never show in a process list, and stay out of image history.
  - A proxy on `localhost` cannot be reached from inside a build; Portler warns, and you need an address the build container can reach.
  - On Docker Desktop (macOS, Windows), use `host.docker.internal` with the proxy's port (named in the warning). On Linux Docker Engine, there is no such name in a build: let the proxy listen on an address of this machine's network and use that one.
  - Proxies in Docker's own `~/.docker/config.json` apply as well.
- **Company CA:**
  - CA files from `PORTLER_CA_CERTS`, `NODE_EXTRA_CA_CERTS`, and `ca_certs` go into the image's CA store. A CA only in this machine's system store does not: name its file explicitly.
  - The image sets `NODE_EXTRA_CA_CERTS` to that store so downloads, setup steps, and the app all trust it.
  - **Java exception:** a JDK trusts only its own `cacerts` file, so `mvn`, `gradle`, and a Java app in the image do not trust the CA. Give such a service its own Dockerfile that imports the CA with `keytool`.
- **Logins:** each download step gets the login of its own host as a BuildKit secret, which Docker reads from a variable Portler sets for `docker build` only. It is never in the Dockerfile, in a layer, in a file, or in a process list.

- **Base image:** Docker pulls `debian:13-slim` itself, with its own proxy and CA settings. An [image rule](#docker-images) for `docker.io/` changes its name, so it comes from your registry mirror.
- **Debian packages:** the image installs a few packages with apt (`curl`, `git`, a tool's libraries). A [mirror rule](#mirrors) for `http://deb.debian.org/debian/` (and one for `http://deb.debian.org/debian-security/`) points apt at your Debian mirror, such as an Artifactory Debian remote repository:

  ```yaml
  # ~/.portler/config.yml
  mirrors:
    urls:
      "http://deb.debian.org/debian/": "https://artifactory.corp.example/artifactory/debian-remote/"
      "http://deb.debian.org/debian-security/": "https://artifactory.corp.example/artifactory/debian-security-remote/"
  ```

  - `apt` checks Debian's signatures itself, so a mirror without a login may use plain `http`.
  - A mirror with a login must use `https`. The login (`username` and `password` in `logins:`, or netrc; not a token) reaches `apt` as a BuildKit secret in its `auth.conf.d`, never in a layer.
  - An `https` mirror is checked against the CA files above.
  - These rules only change where Portler's own step downloads: the image keeps Debian's own sources, so a setup step that runs `apt` itself still goes to `deb.debian.org`.

## Which downloads go through it

| Download | Proxy and CA | Mirror rules and logins |
| --- | --- | --- |
| `runtime:` release lists, checksums and archives | Yes | Yes |
| What mise downloads for a [`mise:` entry](/guide/runtimes#any-tool-mise-installs) | Yes | Yes, as mise's `url_replacements`; username and password logins, and a token for `api.github.com` |
| `portler check`: OSV.dev and endoflife.date | Yes | Yes; `PORTLER_OSV_API` and `PORTLER_ENDOFLIFE_API` also replace them |
| `portler check`: a release's commit (`github.com/<owner>/<repo>.git/git-upload-pack`) | Yes | Yes. An Artifactory generic remote cannot serve it: keep your GitHub rule to `/releases/download/` paths |
| `portler update`, its new release notice, and `portler interactive install` | Yes | Yes; `PORTLER_RELEASES_URL` also replaces the releases page |
| `install.sh` | curl's own `HTTPS_PROXY` and CA store | `PORTLER_RELEASES_URL` |
| Readiness checks (`ready: http://…`) | No: they ask your own services directly | No |
| Images (`image:`, presets, a generated image's base) | Docker's own settings | `mirrors: images:` or `PORTLER_IMAGE_REPLACEMENTS`; the login is Docker's own (`docker login`) |
| apt in a generated image | The image build's proxy and CA | Mirror rules for `http://deb.debian.org/…`, with logins |

An own releases mirror (`PORTLER_RELEASES_URL`) must also hold `<url>/download/v<version>/SHA256SUMS` and `portler-interactive.js` next to it when people use the interactive app. With the app installed, `portler update` stops when the mirror's release has no app.
