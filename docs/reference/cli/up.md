# portler up

Start services: assign ports, resolve env, and launch in dependency order.

```bash
portler up [service...] [--detach] [--share <target>] [--volume-set <name>] [--prod] [--setup|--no-setup] [--image <service>=<image>]
portler up docker [service...] [--detach] [--share <target>] [--volume-set <name>] [--prod] [--setup|--no-setup] [--image <service>=<image>]
portler up k8s [service...] [--detach] [--share <target>] [--image <service>=<image>]
portler up -i
```

`portler up -i` picks services, volume set and share in the [interactive app](/guide/interactive), then runs `portler up -d` with them. It takes no other arguments and needs a terminal and the [app](/guide/interactive#install).

## Behavior

- Runs setup automatically: root setup before any starts, service setup just before its service starts, after dependency readiness. A plain step runs when it has never succeeded in this checkout or its definition changed, and a `watch` step also when one of its listed files changed (receipts live in `.portler/setup.json`, separately for dev/prod and local/Docker modes); an `if_missing` step runs while its path is absent; an `always` step runs every time. See [Setup & production](/guide/setup-and-production).
- Existing running-service overlaps are rejected, running as [`portler ps`](/reference/cli/ps) reports it: a Docker service whose container runs on after its `docker run` process has gone counts, so `up` does not replace that container. A surviving process group whose leader has exited also blocks startup: Portler keeps its PID entry and warns that ownership cannot be verified, rather than starting an untracked second copy. A proven reused PID is stale, not such an overlap. Containers whose liveness cannot be checked also block startup. These overlap checks apply to `up k8s` too, including when switching from Docker mode. `up k8s` also refuses to start in another kubectl context while the project still has Deployments in the one it was last started in (see [Kubernetes mode](/guide/kubernetes#later-commands-use-the-context-up-k8s-deployed-to)). `up` does not implicitly restart existing processes. To bring a service back next to what is running, use [`portler restart <name>`](/reference/cli/restart), which the refusal suggests with this command's mode and options (`--file`, `--prod`, `--setup`/`--no-setup`, `--image`, `--volume-set`) and only the requested services that are not running; restart runs them in the background. The suggestion appears only when that restart would do what was asked: it is left out when what is running was started in another mode or with another `--prod` (restart refuses to mix them, or would replay the recorded launch), when the requested service has a leftover entry that restart would replay instead, and when restart would refuse the command, such as an `--image` pin for a service it leaves running. To start over (including when switching dev/prod), use `down` first.
- In a git worktree or Workler clone, first copies each `@` volume it does not have yet from the checkout it was made from, before setup, pausing that checkout's containers that use it during the copy ([git worktrees and clones](/guide/volumes#git-worktrees-and-clones)).
- In development, refuses before it takes ports or runs setup when a running container of another checkout (such as the main checkout of a git worktree with [`worktrees.volumes: share`](/guide/volumes#git-worktrees-and-clones)) or of another tool uses one of the [managed `@` volumes](/guide/volumes) a Docker service would mount: two servers on one data directory corrupt it. The error names that checkout and prints the commands that free the volume. When Docker cannot say which containers use the volume, `up` refuses too. Checkouts that share volumes start such containers on the same volume set one at a time, so two that start at once cannot both get the volume. [`restart`](/reference/cli/restart) runs the same check before it stops anything.
- Also refuses (with `--prod` too) before it takes ports when a managed `@` volume a Docker service would mount exists but is labelled as another checkout's or project's (`portler.project`), or not labelled at all. The error names the volume, its label and the owner this checkout expects; `--volume-set <name>` starts this checkout on its own, new and empty data instead. It refuses a volume that holds part of a [`volumes fork-set`](/reference/cli/volumes#volumes-fork-set-new-set) copy that was cut short, too, and to make `@` volumes in a git worktree that was moved before `git worktree repair` ([git worktrees and clones](/guide/volumes#git-worktrees-and-clones)).
- Assigns a free port to every service that declares one (see [Ports](/guide/ports)) and prints the `SERVICE / PORT / URL` table.
- Starts services in [dependency order](/guide/dependencies), waiting for each dependency's healthcheck.
- When startup fails, `up` stops what it started and releases its ports. That includes a service whose command exited but left processes running in its process group (a build server that `dotnet run` or Gradle starts): this `up` started that group, so it stops it. A later `down` cannot prove such a group its own and leaves it.
- With service names, starts only those services **plus their dependencies**.
- Before anything starts, `up` asks Docker (or Podman) whether it answers when a selected service runs in a container. When it does not (Docker stopped, another `DOCKER_HOST`, or no access to its socket), `up` says so and starts nothing.
- A Docker service counts as started once its container runs: `up` waits for that (through an image pull too) before its healthcheck runs and before it prints `started`. When the container exits first, `up` fails with its exit code and the last lines of its log (with `-d`), and rolls back what it started. The healthcheck's `timeout_ms` counts from when the container runs, so a slow image pull on a first `up` does not use it up; a slow image build (`build:`) runs before the container too, so it does not use it up either. After 10 seconds without the container, `up` prints that it is still waiting. Ctrl-C (or `SIGTERM`, also with `-d`) stops the wait and rolls back what this `up` started. While `up` waits, `down` and other `up`s wait for it; when they time out, they name the `up` and how to stop it.
- In the foreground (default), `Ctrl+C` stops the stack. `Ctrl+C`, `SIGTERM` or `SIGHUP` (a closed terminal) during startup (including setup and readiness checks, and for `up k8s` image builds, applies and rollout waits), in the foreground and with `-d` (not `up k8s -d`), rolls back only this invocation’s services and releases their ports, exiting with code 130, 143 or 129 respectively. With `-d`, a second `Ctrl+C` or `SIGTERM` during that rollback stops it (no watcher runs then): what it did not stop yet stays until `portler down`. Closing the terminal of a running foreground stack stops it like `Ctrl+C`, also under `nohup` (Node does not keep an inherited ignored SIGHUP): to keep services running after the terminal closes, use `-d`. For `up k8s` that also stops the port-forwards it started and deletes the Deployments and Services it created (never PersistentVolumeClaims). A Deployment that existed before the run stays until `portler down k8s`. If another run depends on some of it (`portler restart api` from a second terminal keeps the db this run started), the foreground run stops the rest, names what it kept, and keeps showing that output until it stops; a `Ctrl+C` at that point stops it too. If a foreground `up` (not `up k8s`) is killed without a chance to stop the stack (SIGKILL, the out-of-memory killer, or a second `Ctrl+C` during a slow stop), a small watcher it started stops this run's services and releases their ports, as `Ctrl+C` would. It may first wait for the lifecycle lock, so this can take up to about two minutes; if another command still holds that lock by then, the services stay until `portler down`. It never touches a service another run replaced, and exits when it is done. If `.portler/` no longer records the run (the folder was deleted or moved, or `.portler/` was removed), `Ctrl+C` stops the processes this `up` started directly, and does not create a deleted folder again; a Docker container that ignores the stop signal for 10 s may be left running then. If `up` is killed while `.portler/` is gone, the watcher leaves its services running. With `-d/--detach`, services keep running in the background — use [`portler ps`](/reference/cli/ps), [`portler logs`](/reference/cli/logs), and [`portler down`](/reference/cli/down).
- A foreground `up` prints each service's output with a `[service]` prefix. When the reader of its output falls behind (`portler up | less`), Portler stops reading that service's output until the reader catches up, as a plain pipe would: the service waits on its next write instead of Portler buffering without limit.
- When a [`proxy:`](/guide/proxy) block exists, the proxy starts with the stack and the project URL is printed. `proxy.host` independently overrides its bind address (default: root `host`); backend assignments stay unchanged. `proxy.trusted_proxies` (default `[]`) allows exact edge IPs to supply validated original HTTP/HTTPS scheme, allowed hostname and client IP chain, equally for HTTP and WebSocket upgrades. No implicit loopback trust; an allowlisted edge must sanitize incoming client forwarding headers. See [TLS-edge deployment and the full trust boundary](/guide/proxy#behind-a-tls-edge).

## Run modes

| Invocation | Meaning |
| --- | --- |
| `portler up` | Local mode: `command` services run as local processes; services with Docker config (e.g. `image:`) run in Docker |
| `portler up docker` | [Docker mode](/guide/docker#docker-mode-portler-up-docker): every service with any Docker config runs in a container; per-service `docker:` overrides apply |
| `portler up k8s` | [Kubernetes mode](/guide/kubernetes): build, load, apply manifests to a local cluster, port-forward back to localhost |

## Options

| Flag | Description |
| --- | --- |
| `--prod` | Use production setup, command and env overrides (local/Docker only) |
| `--setup` | Run every plain setup step of the selection, dependencies and root included, ignoring receipts. `if_missing` steps still skip while their path exists |
| `--no-setup` | Run no setup command on this machine (receipts are still reconciled); cannot be combined with `--setup`. Steps built into an image from [`runtime:`](/guide/runtimes#setup-steps-run-in-the-build) still run in that build |
| `-d, --detach` | Start in the background; local service output is captured to `.portler/logs/` |
| `-i, --interactive` | Pick services, volume set and share in the [interactive app](/guide/interactive), then start; alone, with a terminal |
| `--share <target>` | Make the stack reachable from other machines: `tailscale`, `tailscale-dns`, an IP address of this machine, or `none` ([sharing](/guide/sharing)); env fallback `PORTLER_SHARE`. Not with `--prod` |
| `--volume-set <name>` | Run against the `--<name>` variants of all managed `@` volumes ([volume sets](/guide/volumes#volume-sets)); env fallback `PORTLER_VOLUME_SET` |
| `--image <service>=<image>` | Run that Docker service from this image instead of building it; repeatable ([prebuilt images](/guide/docker#prebuilt-images)) |
| `-f, --file <path>` | Use a specific portler.yml |

## Examples

```bash
portler up                       # everything, foreground
portler up -d                    # everything, background
portler up backend               # backend + its dependencies
portler up docker -d             # full Docker mode, detached
portler up -d --share tailscale  # reachable from the tailnet
portler up --volume-set my-branch   # forked data variants
portler up docker -d --image api=ghcr.io/org/api@sha256:3dc17e…   # CI-built image, nothing built
```

Kubernetes mode refuses a service with `transport: udp` (including dependencies): `kubectl port-forward` only carries TCP. A `tcp+udp` service gets a warning and only its TCP half is forwarded. To generate UDP manifests without port-forwarding, use [`portler k8s render`](/reference/cli/k8s-render).

Kubernetes mode ignores setup definitions and rejects `--prod`, `--setup` and `--no-setup`; the one exception is an image built from [`runtime:`](/guide/runtimes#setup-steps-run-in-the-build), whose build runs the setup steps. Source files, lockfiles, ports and env values are not part of setup fingerprints unless a step lists the files in `watch:`: use `watch`, `if_missing` or `always` steps for commands that must follow them, or force setup after changing these inputs.
