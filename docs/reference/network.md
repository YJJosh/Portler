# Network access

Every host Portler itself contacts, which command contacts it, and how to point it elsewhere or turn it off. Use it to write firewall or proxy rules, or for a security review.

**Portler sends no telemetry.** It has no usage statistics, crash reports or analytics, and nothing on this page sends data about you or your project, except the version numbers named below.

## Hosts Portler contacts

All of these use HTTPS. Portler itself also accepts plain HTTP to `localhost`, for a local mirror; `install.sh` and image builds take HTTPS only. Portler's own requests go through the [proxy](/guide/mirrors#proxy) in `HTTPS_PROXY`, the user config or the [admin policy](/guide/admin-policy), and every URL through the [mirror rules](/guide/mirrors#mirrors).

| Host | When | What is sent | Change or turn off |
| --- | --- | --- | --- |
| `nodejs.org` | A command needs a [`runtime: node@…`](/guide/runtimes) version: `up`, `restart`, `setup`, `run`, `start`, `up k8s`, `check`. The release list is fetched at most once a day, except by `check`, which fetches it every time; a download only when the version is not installed | Nothing beyond the request for the release list, `SHASUMS256.txt` and the archive | `PORTLER_NODE_MIRROR`; an installed exact version needs [no network](/guide/runtimes) on this machine; an image build still reads the release list |
| `go.dev` (downloads redirect to `dl.google.com`) | The same, for `runtime: go@…` | Nothing beyond the request for the release list, which holds the checksums, and the archive | `PORTLER_GO_MIRROR` |
| `repo.maven.apache.org` | The same, for `runtime: maven@…` | Nothing beyond the request for `maven-metadata.xml`, and the archive's `.sha512`, `.asc` and the archive | A [mirror rule](/guide/mirrors) for `https://repo.maven.apache.org/maven2/` |
| `services.gradle.org` (zips redirect to `github.com` and its asset host, signatures to `downloads.gradle.org`) | The same, for `runtime: gradle@…` | Nothing beyond the request for the release list, which holds the checksums, the zip's `.asc` and the zip | A mirror rule for `https://services.gradle.org/` |
| `api.osv.dev` | [`portler check`](/reference/cli/check) only | The tool name and version of each runtime | `PORTLER_OSV_API`; don't run `check` |
| `endoflife.date` | `portler check` only | The product and release line (`nodejs` and `24`, `go` and `1.27`) | `PORTLER_ENDOFLIFE_API`; don't run `check` |
| `github.com` (downloads redirect to GitHub's asset host, `release-assets.githubusercontent.com`) | The standalone binary: [`portler update`](/reference/cli/update), [`portler interactive install`](/reference/cli/interactive) (also when you say yes to it in `portler -i`, which first looks up its size), and the [new release notice](/reference/cli/update#new-release-notice) at most once a day; `install.sh` | Nothing beyond the request for the latest release and its files | `PORTLER_RELEASES_URL`; `PORTLER_NO_UPDATE_CHECK=1` or the [admin policy](/guide/admin-policy) turns the notice off |
| `registry.npmjs.org` | The npm package: `portler update` and the new release notice, at most once a day | Nothing beyond the request for the latest version of `portler` | `PORTLER_NPM_REGISTRY`; `PORTLER_NO_UPDATE_CHECK=1` or the [admin policy](/guide/admin-policy) turns the notice off |

The new release notice never runs in CI (`CI` is set), without a terminal, under `sudo`, or from a source checkout.

## Through Docker and kubectl

Portler runs `docker` and `kubectl` (and `kind`, `k3d` or `minikube` to load a built image into that cluster), which pull images with your own login and registry settings:

- the `image:` of each service, and the images of the built-in [presets](/guide/databases) (`postgres`, `mysql` and `redis` from Docker Hub; Docker lists the hosts a pull from Docker Hub needs in its [allowlist](https://docs.docker.com/desktop/enterprise/allow-list/));
- the `FROM` images of a service's own [`build:`](/reference/configuration#build) Dockerfile, and whatever its steps download;
- `alpine:3` for [`portler volumes fork`](/reference/cli/volumes) in Docker;
- `debian:13-slim` as the base of images Portler [builds from `runtime:`](/guide/runtimes). Such a build also runs `apt-get` (Debian's package mirrors) and downloads the runtimes from the hosts above.

`up k8s` talks only to a [local cluster](/guide/kubernetes#local-clusters-only), unless `PORTLER_ALLOW_K8S_CONTEXT` and `PORTLER_ALLOW_K8S_ENDPOINT` allow another one; then `kubectl` sends the project's manifests, with their env values, to that API server.

## Healthchecks

A service with an `http` [healthcheck](/reference/configuration#healthcheck) gets a `GET` from Portler itself while it starts: to its assigned port on this machine, or to the `url:` the healthcheck names. That URL can be any host, over plain HTTP too, and carries whatever `portler.yml` puts in it. A `command` healthcheck is your project's own command, as below.

## What Portler does not contact

- [`up --share`](/guide/sharing) reads the local `tailscale` CLI only; it never calls Tailscale's servers itself.
- The [proxy](/guide/proxy) and the share forwarders only accept connections and pass them to your own services.
- Commands in `portler.yml` (`setup`, `command`, tasks, `command` healthchecks) are your project's own and reach whatever they reach. Portler does not limit them.
