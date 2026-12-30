# portler up

Start services: assign ports, run setup, resolve env, and start in dependency order.

```bash
portler up [docker|k8s] [service...] [options]
portler up -i
```

With service names, `up` starts only those services **and what they depend on**. Without names it starts all of them.

`portler up -i` opens this folder's project in the [interactive app](/guide/interactive), where you pick services, volume set and share. For a stopped project it then runs `portler up -d` with them; for a running one it restarts the picked services, or asks before it stops and starts the project. It takes no other arguments and needs a terminal and the [app](/guide/interactive#install).

## Run modes

| Invocation | Meaning |
| --- | --- |
| `portler up` | Local mode: `command` services run as local processes; services with Docker config (e.g. `image:`) run in Docker |
| `portler up docker` | [Docker mode](/guide/docker#docker-mode-portler-up-docker): every service runs in a container, from its Docker config or from an image Portler builds from its `runtime:`; per-service `docker:` overrides apply. A service with neither is refused |
| `portler up k8s` | [Kubernetes mode](/guide/kubernetes): build, load, apply manifests to a local cluster, port-forward back to localhost |

## Options

| Flag | Description |
| --- | --- |
| `-d, --detach` | Start in the background; local service output is captured to `.portler/logs/`. Use [`portler ps`](/reference/cli/ps), [`portler logs`](/reference/cli/logs) and [`portler down`](/reference/cli/down) from then on |
| `-i, --interactive` | Pick services, volume set and share in the [interactive app](/guide/interactive), then start; alone, with a terminal |
| `--share <target>` | Make the stack reachable from other machines: `tailscale`, `tailscale-dns`, an IP address of this machine, or `none` ([sharing](/guide/sharing)); env fallback `PORTLER_SHARE`. With `--prod` only `--share none` is accepted |
| `--image <service>=<image>` | Run that Docker service from this image instead of building it; repeatable ([prebuilt images](/guide/docker#prebuilt-images)) |
| `--volume-set <name>` | Run against the `--<name>` variants of all managed `@` volumes ([volume sets](/guide/volumes#volume-sets)); env fallback `PORTLER_VOLUME_SET`. Not for `up k8s` |
| `--prod` | Use production setup, command and env overrides. It does not start services again after a crash or a reboot ([systemd](/guide/setup-and-production#keep-it-running-with-systemd), [Compose](/guide/docker#what-docker-keeps-running-and-what-not)). Not for `up k8s` |
| `--setup` | Run every plain setup step of the selection, dependencies and root included, ignoring receipts. `if_missing` steps still skip while their path exists. Not for `up k8s` |
| `--no-setup` | Run no setup command on this machine (receipts are still reconciled); cannot be combined with `--setup`. Steps built into an image from [`runtime:`](/guide/runtimes#setup-steps-run-in-the-build) still run in that build. Not for `up k8s` |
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

## What `up` does, in order

1. **Checks.** It refuses before it takes a port when something is in the way; see [What `up` refuses](#what-up-refuses).
2. **Ports.** It assigns a free port to every service that declares one (see [Ports](/guide/ports)) and prints the `SERVICE / PORT / URL` table.
3. **Volumes of a new checkout.** In a git worktree or Workler clone, it copies each `@` volume it does not have yet from the checkout it was made from, before setup. It pauses that checkout's containers that use the volume during the copy ([git worktrees and clones](/guide/volumes#git-worktrees-and-clones)).
4. **Setup.** Root setup runs before any service starts. A service's setup runs just before that service starts, after what it depends on is ready; see [Setup](#setup).
5. **Start.** It starts services in [dependency order](/guide/dependencies) and waits for each dependency's healthcheck.
6. **Proxy.** When a [`proxy:`](/guide/proxy) block exists, the proxy starts with the stack and the project URL is printed.

### A port that changed

A running service keeps the addresses it was started with. When a service starts on another port than before, for example because another program took the old one, `up` and [`restart`](/reference/cli/restart) name the running services that were started with the old port, and the command that starts them again:

```text
[portler] warning: web still uses the old port of api (4000, now 4001): run "portler restart web"
```

That covers a service that names the other one in its `env:` (`${api.url}`) or in its `command` (`$PORTLER_API_URL`), and a local service with the other one in `depends_on`. When a restart of such a service would be refused, because it runs in another mode than this start (development next to `--prod`, for example), the warning gives no command and only says to start it again. It does not cover a container that reaches another one by its container name, which stays the same, or a service that an older Portler started.

### When startup fails

When startup fails, `up` stops what it started and releases its ports. That includes a service whose command exited but left processes running in its process group (a build server that `dotnet run` or Gradle starts): this `up` started that group, so it stops it. A later `down` cannot prove such a group its own and leaves it.

## Setup

- A plain step runs when it has never succeeded in this checkout or its definition changed.
- A `watch` step also runs when one of its listed files changed.
- An `if_missing` step runs while its path is absent.
- An `always` step runs every time.

Receipts live in `.portler/setup.json`, separately for dev/prod and local/Docker modes. Source files, lockfiles, ports and env values are not part of a step's fingerprint unless the step lists the files in `watch:`. Use `watch`, `if_missing` or `always` steps for commands that must follow them, or force setup with `--setup` after you change these inputs. See [Setup & production](/guide/setup-and-production).

## What `up` refuses

### A service that still runs

`up` does not restart what runs. It refuses a service that is running as [`portler ps`](/reference/cli/ps) reports it:

- A Docker service whose container runs on after its `docker run` process has gone counts as running, so `up` does not replace that container.
- A process group that lives on after its leader exited blocks startup too. Portler keeps its PID entry and warns that ownership cannot be verified, rather than starting an untracked second copy.
- A container whose liveness cannot be checked blocks startup.
- A PID that was provably reused by another program is stale, and does not block.

These checks apply to `up k8s` too, also when you switch from Docker mode.

To bring a service back next to what is running, use [`portler restart <name>`](/reference/cli/restart). The refusal suggests that command with this command's mode and options (`--file`, `--prod`, `--setup`/`--no-setup`, `--image`, `--volume-set`) and only the requested services that are not running; restart runs them in the background. The suggestion appears only when that restart would do what was asked. It is left out:

- when what is running was started in another mode or with another `--prod` (restart refuses to mix them, or would replay the recorded launch),
- when the requested service has a leftover entry that restart would replay instead,
- when restart would refuse the command, such as an `--image` pin for a service it leaves running.

To start over, also when you switch between dev and prod, run `down` first.

### A volume someone else uses or owns

- **In use.** In development, `up` refuses before it takes ports or runs setup when a running container of another checkout or of another tool uses one of the [managed `@` volumes](/guide/volumes) a Docker service would mount: two servers on one data directory corrupt it. The other checkout can be the main checkout of a git worktree with [`worktrees.volumes: share`](/guide/volumes#git-worktrees-and-clones). The error names that checkout and prints the commands that free the volume. When Docker cannot say which containers use the volume, `up` refuses too. Checkouts that share volumes start such containers on the same volume set one at a time, so two that start at once cannot both get the volume. [`restart`](/reference/cli/restart) runs the same check before it stops anything.
- **Not this project's.** With `--prod` too, `up` refuses before it takes ports when a managed `@` volume a Docker service would mount exists but is labelled as another checkout's or project's (`portler.project`), or not labelled at all. The error names the volume, its label and the owner this checkout expects. `--volume-set <name>` starts this checkout on its own, new and empty data instead.
- **Half a copy.** It refuses a volume that holds part of a [`volumes fork-set`](/reference/cli/volumes#volumes-fork-set-new-set) copy that was cut short.
- **A moved worktree.** It refuses to make `@` volumes in a git worktree that was moved before `git worktree repair` ([git worktrees and clones](/guide/volumes#git-worktrees-and-clones)).

### Docker that does not answer

Before anything starts, `up` asks Docker (or Podman) whether it answers when a selected service runs in a container. When it does not (Docker stopped, another `DOCKER_HOST`, or no access to its socket), `up` says so and starts nothing.

## When a Docker service counts as started

A Docker service counts as started once its container runs. `up` waits for that, through an image pull too, before the healthcheck runs and before it prints `started`.

- When the container exits first, `up` fails with its exit code and the last lines of its log (with `-d`), and rolls back what it started.
- The healthcheck's `timeout_ms` counts from when the container runs. A slow image pull on a first `up` does not use it up, and neither does a slow image build (`build:`), which also runs before the container.
- After 10 seconds without the container, `up` prints that it is still waiting.
- Ctrl-C (or `SIGTERM`, also with `-d`) stops the wait and rolls back what this `up` started.
- While `up` waits, `down` and other `up`s wait for it. When they time out, they name the `up` and how to stop it.

## Output

A foreground `up` prints each service's output with a `[service]` prefix. When the reader of its output falls behind (`portler up | less`), Portler stops reading that service's output until the reader catches up, as a plain pipe would: the service waits on its next write instead of Portler buffering without limit.

With `-d`, the output of local services goes to `.portler/logs/`; read it with [`portler logs`](/reference/cli/logs).

## Stopping, Ctrl-C and exit codes

In the foreground (the default), `Ctrl+C` stops the stack. With `-d/--detach`, services keep running in the background until [`portler down`](/reference/cli/down).

| What happens | Result |
| --- | --- |
| `Ctrl+C` during startup | Rolls back only this run's services and releases their ports. Exit 130 |
| `SIGTERM` during startup | The same. Exit 143 |
| `SIGHUP` (a closed terminal) during startup | The same. Exit 129 |
| A service of a foreground `up` exits by itself | `up` stops the other services and exits with that service's status |

"During startup" includes setup and readiness checks, and for `up k8s` image builds, applies and rollout waits. It holds in the foreground and with `-d`, but not for `up k8s -d`.

- **A second signal.** With `-d`, a second `Ctrl+C` or `SIGTERM` during that rollback stops it (no watcher runs then): what it did not stop yet stays until `portler down`.
- **A closed terminal.** Closing the terminal of a running foreground stack stops it like `Ctrl+C`, also under `nohup` (Node does not keep an inherited ignored SIGHUP). To keep services running after the terminal closes, use `-d`.
- **`up k8s`.** A rollback also stops the port-forwards it started and deletes the Deployments and Services it created (never PersistentVolumeClaims). A Deployment that existed before the run stays until `portler down k8s`.
- **Another run depends on it.** If another run depends on some of the stack (`portler restart api` from a second terminal keeps the db this run started), the foreground run stops the rest, names what it kept, and keeps showing that output until it stops; a `Ctrl+C` at that point stops it too.

### When `up` is killed

If a foreground `up` (not `up k8s`) is killed without a chance to stop the stack (SIGKILL, the out-of-memory killer, or a second `Ctrl+C` during a slow stop), a small watcher it started stops this run's services and releases their ports, as `Ctrl+C` would.

- It may first wait for the lifecycle lock, so this can take up to about two minutes. If another command still holds that lock by then, the services stay until `portler down`.
- It never touches a service another run replaced, and exits when it is done.

If `.portler/` no longer records the run (the folder was deleted or moved, or `.portler/` was removed):

- `Ctrl+C` stops the processes this `up` started directly, and does not create a deleted folder again. A Docker container that ignores the stop signal for 10 s may be left running then.
- If `up` is killed while `.portler/` is gone, the watcher leaves its services running.

## Proxy

When a [`proxy:`](/guide/proxy) block exists, the proxy starts with the stack and the project URL is printed. `ps proxy`, `logs proxy` and `down proxy` select just the proxy.

- `proxy.host` independently overrides its bind address (default: root `host`); backend assignments stay unchanged.
- `proxy.trusted_proxies` (default `[]`) allows exact edge IPs to supply validated original HTTP/HTTPS scheme, allowed hostname and client IP chain, equally for HTTP and WebSocket upgrades. No implicit loopback trust; an allowlisted edge must sanitize incoming client forwarding headers. See [TLS-edge deployment and the full trust boundary](/guide/proxy#behind-a-tls-edge).

## Kubernetes mode

- `up k8s` rejects `--prod`, `--setup`, `--no-setup` and `--volume-set`.
- It ignores setup definitions. The one exception is an image built from [`runtime:`](/guide/runtimes#setup-steps-run-in-the-build), whose build runs the setup steps.
- It refuses a service with `transport: udp` (including dependencies): `kubectl port-forward` only carries TCP. A `tcp+udp` service gets a warning and only its TCP half is forwarded. To generate UDP manifests without port-forwarding, use [`portler k8s render`](/reference/cli/k8s-render).
- It refuses to start in another kubectl context while the project still has Deployments in the one it was last started in (see [Kubernetes mode](/guide/kubernetes#later-commands-use-the-context-up-k8s-deployed-to)).
