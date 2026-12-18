# Environment variables

Portler injects a set of generated `PORTLER_*` variables into every service, on top of your `.env` files and config env. See [Environment layering](/guide/services#environment-layering) for precedence.

## Per-service variables

For **every service that has an assigned port**, all services receive (with `<NAME>` being the service name upper-snake-cased, e.g. `my-api` → `MY_API`). Config loading rejects two names that would collapse onto the same prefix (`api-main` and `api_main`, for example), so generated values can never silently overwrite one another:

| Variable | Value |
| --- | --- |
| `PORTLER_<NAME>_PORT` | Assigned host port |
| `PORTLER_<NAME>_URL` | Full URL, e.g. `http://localhost:51235` |
| `PORTLER_<NAME>_LOCAL_URL` | Only for a service whose port is [shared](/guide/sharing) (not `share: false`): the URL this machine uses, e.g. `http://localhost:51235`; `PORTLER_<NAME>_URL` is then the shared one |
| `PORTLER_<NAME>_HOST` | Bind host (default `127.0.0.1`) |
| `PORTLER_<NAME>_URL_HOST` | URL host (default `localhost`) |
| `PORTLER_<NAME>_PROTOCOL` | URL scheme (default `http`) |
| `PORTLER_<NAME>_DESIRED_PORT` | The `port:` declared in portler.yml (only when declared) |
| `PORTLER_<NAME>_CONTAINER` | Docker container name (Docker services only) |
| `PORTLER_<NAME>_IMAGE` | Docker image (Docker services only) |

When a [proxy](/guide/proxy) is configured, it appears as a service named `proxy`: `PORTLER_PROXY_URL`, `PORTLER_PROXY_PORT`, and so on.

## Stack-wide variables

| Variable | Value |
| --- | --- |
| `PORTLER_SERVICE_NAMES` | Comma-separated, sorted names of all services with an assigned port |
| `PORTLER_SERVICE_NAME` | The name of the service receiving this environment |
| `PORTLER_CHECKOUT_ID` | An id of this checkout, different in each git worktree or clone, as `${portler.checkout_id}` gives it; see [one value per checkout](/guide/services#one-value-per-checkout). Also in the env of setup steps and tasks; not in `compose render` or `k8s render` output, where an `env:` entry with `${portler.checkout_id}` carries it |

## port_env

Each name listed in a service's `port_env:` is set to the service's port:

- **Local services** get the assigned host port.
- **Docker services** get the declared internal container port (the Docker port mapping translates the assigned host port to it).

## Variables Portler reads

[Network access](/reference/network) lists every host these variables point at.

### Project and state

| Variable | Effect |
| --- | --- |
| `PORTLER_VOLUME_SET` | Fallback for `--volume-set`; selects [volume set](/guide/volumes#volume-sets) variants of managed volumes |
| `PORTLER_SHARE` | Fallback for `up --share` ([sharing](/guide/sharing)); ignored with `--prod` |
| `PORTLER_TAILSCALE` | Path of the Tailscale CLI that `--share tailscale` reads its status from. Defaults to `tailscale` on `PATH` (on macOS also the CLI inside `Tailscale.app`) |
| `PORTLER_GLOBAL_DIR` | Location of the shared state directory (the global port registry, the [runtime](/guide/runtimes#downloads-and-the-cache) cache and [generated values](/reference/configuration#generated-values)). Defaults to `~/.portler`; must be an absolute path |

### Proxy, CA and mirrors

These are settings of the machine's network. They also go in the [user config](/guide/mirrors#the-user-config) or an [admin policy](/guide/admin-policy), never in `portler.yml`.

| Variable | Effect |
| --- | --- |
| `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` | The [proxy](/guide/mirrors#proxy) Portler's downloads go through, and the hosts they reach directly. Lowercase names win, as in curl. Each one the environment does not set comes from `proxy:` in the user config; `ALL_PROXY` stands for both protocols. An [admin policy](/guide/admin-policy#precedence) that locks the proxy replaces all four |
| `PORTLER_CA_CERTS` | PEM files of [CAs](/guide/mirrors#company-ca) Portler's downloads trust besides Node.js's own and the system's, separated by `:`. `NODE_EXTRA_CA_CERTS` works too. Both also go into images built from `runtime:` |
| `PORTLER_CONFIG` | The [user config](/guide/mirrors#the-user-config) with mirrors, logins, CA files and the proxy. Defaults to `config.yml` in `PORTLER_GLOBAL_DIR`; a file named here must exist |
| `PORTLER_URL_REPLACEMENTS` | [Mirror rules](/guide/mirrors#mirrors): a JSON object that sends upstream URLs to a mirror, in the format of mise's `url_replacements` |
| `PORTLER_IMAGE_REPLACEMENTS` | [Image rules](/guide/mirrors#docker-images): a JSON object that sends the images Docker pulls to a registry mirror, such as `{"docker.io/": "artifactory.corp.example/docker-remote/"}` |
| `NETRC` | The netrc file with [mirror logins](/guide/mirrors#logins). Defaults to `~/.netrc`. The hosts of `PORTLER_RELEASES_URL`, `PORTLER_OSV_API` and `PORTLER_ENDOFLIFE_API` count as mirrors for netrc logins |
| `PORTLER_POLICY_FILE` | An [admin policy](/guide/admin-policy) to read when the system's policy file does not exist, for trying one without root. It must belong to root or you |

### Runtimes and checks

| Variable | Effect |
| --- | --- |
| `PORTLER_NODE_MIRROR` | A mirror rule for `https://nodejs.org/dist`, the site [`runtime: node@…`](/guide/runtimes) downloads from |
| `PORTLER_GO_MIRROR` | A mirror rule for `https://go.dev/dl` and `https://dl.google.com/go`, where `runtime: go@…` reads its release list and downloads from |
| `PORTLER_SWIFT_PLATFORM` | The swift.org Linux build [`runtime: swift@…`](/guide/runtimes) installs, such as `ubuntu24.04` or `ubi9`, instead of the one `/etc/os-release` says |
| `PORTLER_OSV_API` | The OSV.dev API [`portler check`](/reference/cli/check) asks. Defaults to `https://api.osv.dev` |
| `PORTLER_ENDOFLIFE_API` | The endoflife.date API `portler check` asks. Defaults to `https://endoflife.date/api/v1` |

### Install and update

| Variable | Effect |
| --- | --- |
| `PORTLER_RELEASES_URL` | Where [`portler update`](/reference/cli/update) and `install.sh` get the standalone binary, and [`portler interactive install`](/reference/cli/interactive) the interactive app. Defaults to `https://github.com/YJJosh/Portler/releases`. Use `https://` (plain `http://` only to `localhost`); `install.sh` also takes a `file://` folder. For `update`, `<url>/latest` must redirect to `<url>/tag/v<version>` |
| `PORTLER_NPM_REGISTRY` | The npm registry the npm package asks for its newest version, in [`portler update`](/reference/cli/update) and the new release notice. Defaults to `https://registry.npmjs.org`. Use `https://` (plain `http://` only to `localhost`). It must answer without a login: Portler does not read `.npmrc`, and refuses a URL with a login in it |
| `PORTLER_NO_UPDATE_CHECK` | Set to `1` to turn off the [new release notice](/reference/cli/update#new-release-notice). The notice is also off in CI and as root |
| `NO_UPDATE_NOTIFIER` | Set to any value to turn off the new release notice, as for other CLIs |
| `PORTLER_VERSION` | Read by `install.sh` only: the release to [install](/guide/install#standalone-binary), such as `0.8.0`. Defaults to the latest |
| `PORTLER_INSTALL_DIR` | Read by `install.sh` only: the folder for the `portler` binary. Defaults to `~/.local/bin` |
| `PORTLER_INTERACTIVE_PORTLER` | The `portler` command the [interactive app](/guide/interactive#which-one-opens) runs when you start it by its own name. `portler -i` sets it itself |

### Containers and Kubernetes

| Variable | Effect |
| --- | --- |
| `PORTLER_CONTAINER_ENGINE` | The container command Portler runs: `docker` (the default), `podman`, or a path to either. See [Container engines](/guide/container-engines) |
| `PORTLER_SELINUX_RELABEL` | Set to `1` to add `:z` to bind mounts from inside the project, so SELinux lets containers use them. See [SELinux](/guide/container-engines#selinux) |
| `PORTLER_ALLOW_K8S_CONTEXT` | Allows one specific, otherwise-unrecognized kubectl context for [Kubernetes mode](/guide/kubernetes#local-clusters-only). Must name the exact context |
| `PORTLER_ALLOW_K8S_ENDPOINT` | Allows one specific Kubernetes API server URL that is not a loopback endpoint — including a **private/LAN** one such as minikube's `https://192.168.49.2:8443`. Must name the exact URL. Separate from the context override on purpose: the [endpoint check](/guide/kubernetes#the-endpoint-is-checked-too-not-just-the-name) is an independent gate, and it does not cover an endpoint Portler cannot read at all |
| `KUBECONFIG` | Read as `kubectl` reads it. [`up k8s`](/guide/kubernetes#later-commands-use-the-context-up-k8s-deployed-to) records which kubeconfig it deployed with, and `up k8s` and `down k8s` refuse another one |

## Inspecting the environment

```bash
portler env             # generated + top-level env
portler env backend     # everything the backend would receive
```

Values reflect current assignments — run it while the stack is up (or after an `up`) to see real ports.

::: details pnpm note
Portler sets `pnpm_config_verify_deps_before_run=false` for spawned services (unless you set it yourself). Service stdin is not attached to the terminal, and pnpm's script runner might otherwise abort waiting for an interactive prompt to reinstall dependencies.
:::
