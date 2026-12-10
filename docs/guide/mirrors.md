# Proxies and mirrors

Portler downloads a few things itself: the tools of [`runtime:`](/guide/runtimes), the answers [`portler check`](/reference/cli/check) reads, and new releases for [`portler update`](/reference/cli/update). In a company network these often may not go straight to the internet. Portler can go through an HTTP proxy, trust a company CA, and fetch everything from a mirror such as JFrog Artifactory or Nexus.

| You have | Set |
| --- | --- |
| An HTTP proxy | `HTTPS_PROXY` and `NO_PROXY`, or `proxy:` in your user config |
| A proxy or mirror with a company CA | Nothing if the CA is in the system's store, but an image build only gets a CA you name; `ca_certs:` in your user config or `PORTLER_CA_CERTS` |
| A mirror for an upstream site | `mirrors: urls:` in your user config, or `PORTLER_URL_REPLACEMENTS` |
| A mirror that needs a login | `logins:` in your user config, or a `machine` entry in `~/.netrc` |

## Where the settings go

Two places, and the first one that sets something wins:

1. **The environment:** the variables below. Handy in CI.
2. **The user config:** `~/.portler/config.yml`, or the file `PORTLER_CONFIG` names. It is yours alone and never part of a project.

None of it goes in `portler.yml`, on purpose. A mirror, a proxy or a CA is a fact about the network a machine is in, not about the app, and the same `portler.yml` must work on a laptop at home, in a company network and in CI without an edit. A `mirrors:` key in `portler.yml` is an error that says where it goes instead. To set up every machine of a team, hand out the user config file, or set `PORTLER_CONFIG` or the variables in the machines' setup.

### The user config

```yaml
# ~/.portler/config.yml
mirrors:
  urls:
    "https://nodejs.org/dist/": "https://artifactory.corp.example/artifactory/nodejs-dist/"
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
| `mirrors.urls` | [Mirror rules](#mirrors), tried after the environment's |
| `logins.<host>` | The login for one host: `username` with `password` or `password_env` (HTTP basic auth), or `token` or `token_env` (a bearer token). A login whose variable is not set is left out. Prefer the `_env` forms, so the file holds no secret |
| `ca_certs` | PEM files of CAs to trust, besides Node.js's own and the system's. A relative path is relative to the config file |
| `proxy.https`, `proxy.http`, `proxy.no_proxy` | Used when the environment sets no proxy (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`) or no `NO_PROXY` |

## Proxy

Portler reads the same variables as curl, lowercase first:

| Variable | Effect |
| --- | --- |
| `HTTPS_PROXY` | The proxy for `https` downloads, which is all of them. `http://host:port` or `https://host:port`; a login goes in the URL (`http://user:pass@proxy:3128`) |
| `HTTP_PROXY` | The proxy for plain `http`. Portler only uses plain `http` for a mirror on this machine, which never goes through a proxy |
| `ALL_PROXY` | Used when the one above is not set |
| `NO_PROXY` | Hosts reached directly, separated by commas: `*`, a host or domain (`corp.example` and `.corp.example` cover the domain and its subdomains, `*.corp.example` only the subdomains), an IP, or an IPv4 range such as `10.0.0.0/8`, each with an optional `:port` |

The user config's `proxy:` counts only when the environment sets no proxy at all, `ALL_PROXY` included. Its `no_proxy` counts when the environment sets no `NO_PROXY`.

`localhost` and `127.x.x.x` are always reached directly. SOCKS proxies are not supported. The proxy's login never shows in Portler's messages.

## Company CA

Every download checks the server's certificate. Portler trusts:

- the CAs Node.js ships with;
- the system's CA store, where Node.js can read it (Node.js 22.15 and later, and the [standalone binary](/guide/install));
- the PEM files in `NODE_EXTRA_CA_CERTS` (a file that is not there is left out, as Node.js does);
- the PEM files in `PORTLER_CA_CERTS` (several separated by `:`) and in `ca_certs` of the user config.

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
- The rules are tried in order: the environment's, then the user config's. The first one that turns the URL into a different valid URL wins; the rules do not chain.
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
| Erlang and Elixir | `https://builds.hex.pm/` | `"https://builds.hex.pm/": "https://<artifactory>/artifactory/hex-builds/"` |
| .NET | `https://builds.dotnet.microsoft.com/` | `"https://builds.dotnet.microsoft.com/": "https://<artifactory>/artifactory/dotnet/"` |
| Zig | `https://ziglang.org/` | `"https://ziglang.org/": "https://<artifactory>/artifactory/zig/"` |

[Runtimes](/guide/runtimes#downloads-and-the-cache) lists where each tool's list and checksums come from. A Java JDK comes from its vendor's own site (`corretto.aws`, `cdn.azul.com`, …): give each vendor you use a remote repository and a rule.

- Go's release list, `https://go.dev/dl/?mode=json&include=all`, cannot come from a generic remote repository: Artifactory answers a URL that ends in `/` with its own folder listing, and the list stays on go.dev. Let Portler reach go.dev through the proxy for it. The downloads themselves come from Artifactory.
- The Ruby list, and on macOS the Erlang one, are git tag lists (`https://github.com/jdx/ruby.git/info/refs`), which Artifactory refuses to serve from a generic remote repository. That is why the GitHub rule above only takes release files: the lists stay on github.com, through the proxy.
- go.dev's redirect to dl.google.com is not followed by a generic remote repository, which is why Go's downloads get a remote of their own. GitHub's redirect of release files to `release-assets.githubusercontent.com` is followed.
- A release list changes over time: give the remote repository a short metadata cache period, or it serves an old list.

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

- **Mirrors:** the Dockerfile downloads from the URLs the rules give. curl follows a redirect without the rules, so a rule for a host a download only reaches by redirect works on this machine but not in the image. Write rules for the URLs Portler names: a GitHub release file redirects to `release-assets.githubusercontent.com`, but with a rule for `github.com` the mirror fetches it, and the build never sees that redirect.
- **Proxy:** `docker build` gets `--build-arg HTTPS_PROXY` (and the others that are set, in both upper and lower case, as apt reads only `http_proxy`) by name, so the value comes from your environment or user config and never shows in a process list; Docker keeps these out of the image's history. A proxy on `localhost` cannot be reached from inside a build: Portler warns, and you need an address the build container can reach. Proxies in Docker's own `~/.docker/config.json` apply as well.
- **Company CA:** the CA files from `PORTLER_CA_CERTS`, `NODE_EXTRA_CA_CERTS` and `ca_certs` go into the image's CA store (a CA only in this machine's system store does not: name its file), and the image sets `NODE_EXTRA_CA_CERTS` to that store, so the downloads, the setup steps and the app all trust it.
- **Logins:** each download step gets the login of its own host as a BuildKit secret, which Docker reads from a variable Portler sets for `docker build` only. It is never in the Dockerfile, in a layer, in a file, or in a process list.

Docker pulls the base image (`debian:13-slim`) itself, with its own proxy, CA and registry mirror settings.

## Which downloads go through it

| Download | Proxy and CA | Mirror rules and logins |
| --- | --- | --- |
| `runtime:` release lists, checksums and archives | Yes | Yes |
| `portler check`: OSV.dev and endoflife.date | Yes | Yes; `PORTLER_OSV_API` and `PORTLER_ENDOFLIFE_API` also replace them |
| `portler check`: a release's commit (`github.com/<owner>/<repo>.git/git-upload-pack`) | Yes | Yes. An Artifactory generic remote cannot serve it: keep your GitHub rule to `/releases/download/` paths |
| `portler update` and its new release notice | Yes | Yes; `PORTLER_RELEASES_URL` also replaces the releases page |
| `install.sh` | curl's own `HTTPS_PROXY` and CA store | `PORTLER_RELEASES_URL` |
| Readiness checks (`ready: http://…`) | No: they ask your own services directly | No |
| Images (`image:`, presets) | Docker's own settings | Docker's own settings |
