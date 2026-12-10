# Network access

Every host Portler itself contacts, which command contacts it, and how to point it elsewhere or turn it off. Use it to write firewall or proxy rules, or for a security review.

**Portler sends no telemetry.** It has no usage statistics, crash reports or analytics, and nothing on this page sends data about you or your project, except the version numbers named below.

## Hosts Portler contacts

All requests use HTTPS (plain HTTP only to `localhost`, for a local mirror).

| Host | When | What is sent | Change or turn off |
| --- | --- | --- | --- |
| `nodejs.org` | A command needs a [`runtime: node@…`](/guide/runtimes) version: `up`, `restart`, `setup`, `run`, `start`, `up k8s`, `check`. The release list is fetched at most once a day; a download only when the version is not installed | Nothing beyond the request for the release list, `SHASUMS256.txt` and the archive | `PORTLER_NODE_MIRROR`; an installed exact version needs [no network](/guide/runtimes) |
| `go.dev` (downloads redirect to `dl.google.com`) | The same, for `runtime: go@…` | The same | `PORTLER_GO_MIRROR` |
| `api.osv.dev` | [`portler check`](/reference/cli/check) only | The tool name and version of each runtime | `PORTLER_OSV_API`; don't run `check` |
| `endoflife.date` | `portler check` only | The tool name and release line (`node`, `24`) | `PORTLER_ENDOFLIFE_API`; don't run `check` |
| `github.com` (downloads redirect to GitHub's asset host, `release-assets.githubusercontent.com`) | The standalone binary: [`portler update`](/reference/cli/update), and the [new release notice](/reference/cli/update#new-release-notice) at most once a day; `install.sh` | Nothing beyond the request for the latest release and its files | `PORTLER_RELEASES_URL`; `PORTLER_NO_UPDATE_CHECK=1` turns the notice off |
| `registry.npmjs.org` | The npm package: `portler update` and the new release notice, at most once a day | Nothing beyond the request for the latest version of `portler` | `PORTLER_NPM_REGISTRY`; `PORTLER_NO_UPDATE_CHECK=1` turns the notice off |

The new release notice never runs in CI (`CI` is set), without a terminal, under `sudo`, or from a source checkout.

## Through Docker and kubectl

Portler runs `docker` and `kubectl`, which pull images with your own login and registry settings:

- the `image:` of each service, and the images of the built-in [presets](/guide/databases) (`postgres`, `mysql` and `redis` from Docker Hub);
- `alpine:3` for [`portler volumes fork`](/reference/cli/volumes) in Docker;
- `debian:13-slim` as the base of images Portler [builds from `runtime:`](/guide/runtimes). Such a build also runs `apt-get` (Debian's package mirrors) and downloads the runtimes from the hosts above.

`up k8s` talks only to a [local cluster](/guide/kubernetes#local-clusters-only).

## What Portler does not contact

- [`up --share`](/guide/sharing) reads the local `tailscale` CLI only; it never calls Tailscale's servers itself.
- The [proxy](/guide/proxy) and the share forwarders only accept connections and pass them to your own services.
- Commands in `portler.yml` (`setup`, `command`, tasks, healthchecks) are your project's own and reach whatever they reach. Portler does not limit them.
