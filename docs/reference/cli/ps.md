# portler ps

Show services started by Portler.

```bash
portler ps [service...] [--json]
```

## Behavior

With service names, filters the rows to those services. When the project has a top-level `proxy:` block, `proxy` is also accepted as a selection; otherwise it is an unknown service.

If `portler.yml` cannot be loaded but `.portler/` exists, `ps` warns and lists what `.portler/pids.json` records (without service names).

Prints one row per running service with:

- **mode** — `local`, `docker`, or `k8s` for a port-forward started by `up k8s`, with `(prod)` when the service was started with `--prod`
- **pid** — the process id
- **status** — whether the service is still alive (below)
- **port / URL** — the assigned port and generated URL; a `udp` or `tcp+udp` port shows its [transport](/guide/ports#udp-ports), as in `19132/udp` (not for a `k8s` port-forward, which is TCP only)
- **shared** — for a stack started with [`--share`](/guide/sharing): `yes` when the shared address answers on the port, `not reachable` when it does not, `unknown` when this machine cannot connect to its own shared address to check it, `-` for a port that stays on this machine (shown only for a shared stack)
- **container** — the Docker container name (Docker services)
- **image** — the `--image` pin the service runs from (shown when any service has one)

The status comes from the recorded process, its surviving process group, and, for a Docker service, its container:

| Status | Meaning |
|---|---|
| `running` | The recorded process is alive and is the one Portler started (its start time matches). |
| `running (container)` | A Docker service whose supervising `docker run` process is gone, but whose container runs on, labelled with this project and this service. |
| `running (group)` | The leader has exited but its group still has live members (or cannot be confirmed gone). Ownership is unverified; `ps` warns, and `up` keeps the entry instead of starting another copy. This is not permission to signal the group. |
| `dead (stale)` | The process and its group have exited (including zombie-only groups on Linux), or its pid now belongs to an unrelated process, with no live owned container remaining. |
| `running (cluster)` | A Kubernetes service with no pid entry (one without a port has no port-forward), whose Deployment exists in the cluster `up k8s` deployed to. `ps` asks that cluster only while `up k8s` has a launch record. |
| `unknown (cluster unreachable)` | That cluster could not be asked (kubectl failed, the cluster is down, or its context is gone from the kubeconfig). The row is a service `up k8s` deployed there and no `down k8s` deleted since, according to `.portler/k8s-context.json`; it may still run. `ps` warns and exits 3 (with service names, only when one of them is in question). |
| `unknown` | The process is gone and its container could not be inspected (Docker daemon down, permission error); `ps` prints the reason as a warning. |

## JSON

`--json` prints `{"services": [...]}`, one object per row, and `{"services": []}` when nothing runs. Each has `name`, `mode` (`local`, `docker` or `k8s`), `prod` (`true` for `--prod`), `pid` (`null` for a cluster row), `status` (`running`, `dead` or `unknown`), `via` (for `running`: `pid`, `group`, `container` or `cluster`, as in the table; `cluster` also for an `unknown` row whose cluster could not be asked), `port`, `transport` (`tcp`, `udp` or `tcp+udp`, from `portler.yml` as it is now; `null` without a port or when `portler.yml` no longer has the service), `url`, `shared` (`yes`, `not reachable`, `unknown`, or `null` when not shared), `container` and `image`. Warnings stay on stderr. When the cluster `up k8s` deployed to could not be asked, `ps` still prints the list and exits 3 (see [exit codes](/reference/cli/#exit-codes)).

## Example

```bash
$ portler ps
SERVICE   MODE           PID   STATUS   PORT   URL                     CONTAINER
postgres  docker (prod)  4321  running  51234  http://localhost:51234  portler-myapp-ab12cd-postgres
backend   local (prod)   4322  running  51235  http://localhost:51235  -
```
