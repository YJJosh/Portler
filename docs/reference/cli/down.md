# portler down

Stop services started by Portler.

```bash
portler down [docker|k8s] [service...] [--volumes] [--force]
portler down --all [--yes]
```

## Options

| Flag | Description |
| ---- | ----------- |
| `--volumes` | **`down k8s` only.** Also delete stored data. Without service names it deletes the whole namespace with its PersistentVolumeClaims; with service names, the PersistentVolumeClaims of those services. |
| `-a, --all` | Every project on this machine, from any folder: list what runs; with `--yes`, stop it ([below](#every-project-down-all)). |
| `--yes` | With `--all`: stop what it lists. |
| `--force` | **Dangerous last resort.** Signal the process group of a pid whose identity Portler cannot verify (see [PID safety](#pid-safety)). If the OS recycled that pid, this kills an unrelated process tree. Never signals a pid proven to belong to another process. |

## Examples

```bash
portler down                 # stop everything (including the proxy)
portler down backend         # stop one service
portler down proxy           # stop only the reverse proxy
portler down k8s             # remove workloads + port-forwards, keep volumes
portler down k8s --volumes   # also delete the namespace and its PVCs
portler down --all           # list what runs in every project
portler down --all --yes     # and stop it
```

## Behavior

- Stops the selected services (all by default): local processes are signalled, Docker containers stopped and removed.
- **Order.** Dependents stop before what they depend on: with `api` and `worker` depending on `redis`, both are stopped before `redis` is. The proxy and services nothing depends on go first.
  - Each service gets its grace period to drain: 10 s from SIGTERM to SIGKILL for a local service, as `docker stop -t 10` gives a container.
  - The order comes from the `depends_on` each service had when it started.
  - Ctrl+C on a foreground `up`, and `restart` when it stops several services, use the same order.
  - If a service cannot be stopped, what it depends on is left running with it, and `down` names both and exits non-zero.
- **With service names,** `down` stops only those. Services that depend on them are left running; `down` names the ones still running (`warning: still running and depending on what was stopped: api (on db)`) so you can stop them too or bring the dependency back.
  - It goes by the dependencies each running service recorded when it started, so editing `portler.yml` does not change who is warned.
  - The suggested command repeats how the stopped services were started (mode, `--prod`, `--no-setup`, `--image`, `--volume-set`, and your `--file`). It is `portler up`, or `portler restart` while something the stopped services depend on is still running (`up` would refuse to start that again; `restart` leaves it alone).
  - When no single command can bring them back, the warning says so instead of guessing. That is the case when they were started differently, an entry from an older Portler does not say which volume set it was on, a running prerequisite was started another way, a stopped service's entry had to be kept because it is not fully stopped yet, or they ran in Kubernetes, whose entries do not record an `--image` pin.
  - A service whose running container `down` removed counts even when its entry has to be kept, and `down k8s` counts a service whose Deployment it deleted from the cluster even when it had no port-forward (one with nothing deployed is not counted, and `down k8s` says it found nothing to delete).
- Releases reservations only for services whose teardown completed. A service whose PID entry or Docker resource is kept after a failure keeps its reservation too, so another Portler run cannot claim its port while it may still bind or listen.
- A plain `portler down` (without `k8s`) stops only the port-forwards of a Kubernetes stack, and warns that what `up k8s` deployed may still run in the cluster. `portler down <service>` warns the same for a selected service that `up k8s` may have deployed without a port.
- `portler down k8s` additionally deletes the generated Kubernetes Deployments, Services and Secrets (for the whole project, or just the selected services) and stops the port-forwards.
  - It deletes in the kubectl context `portler up k8s` deployed to, not in whichever one is active now (see [Kubernetes mode](/guide/kubernetes#later-commands-use-the-context-up-k8s-deployed-to)), and a full `down k8s` clears that record.
  - If the kubeconfig `up k8s` read no longer has that context, it warns that nothing was deleted from a cluster and forgets it.
  - If this command reads another kubeconfig (another `KUBECONFIG`, even with the same context name), it fails and keeps the record and the reservations.
- With a [proxy](/guide/proxy) configured, `portler down` stops it too; `portler down proxy` stops **just** the proxy.
- Captured log files in `.portler/logs/` are kept after `down` for post-mortem inspection.
- If `portler.yml` cannot be loaded (a syntax error, or the file is gone) but `.portler/` exists, a plain `portler down` warns and stops everything `.portler/pids.json` records. Service names, `down k8s` and `--volumes` still need the config; a Kubernetes deployment stays in the cluster until `portler down k8s` runs with a working `portler.yml`.
- While another `up`, `down` or `restart` runs in the project, `down` waits for it (up to 120 s), and after 2 s says which one (`waiting for pid 1234, portler up is starting services, for up to 120 s (Ctrl-C stops waiting)`). Ctrl+C stops only the wait; to stop a foreground `up` instead, press Ctrl+C where it runs: it then rolls back what it started.
- Exits non-zero when it did **not** finish the job — a service it refused to signal is still running, or a Docker resource could not be removed. It never reports success for work it did not do.

## Every project: `down --all`

`portler down --all` (`-a`), from any folder, lists what runs in every project Portler knows on this machine (the ones [`ps --all`](/reference/cli/ps#all-projects-ps-all) lists, by the same name: the folder's) and stops nothing. `portler down --all --yes` lists it again and then stops it, project by project. It never asks: without `--yes` it prints the list and the command to confirm.

```text
Would stop 3 projects:
  PROJECT  FOLDER                  SERVICES
  -------  ----------------------  ------------------------
  api      /tmp/pa-down/code/api   web (local)
  blog     /tmp/pa-down/code/blog  web (local)
  shop     /tmp/pa-down/code/shop  web (local), db (docker)

Nothing was stopped. Run "portler down --all --yes" to stop them.
```

```text
Stopping 3 projects:
  …the same table…

[portler] api: stopped web
[portler] blog: stopped web
[portler] shop: stopped web, db
[portler] stopped 3 of 3 projects
```

- **As `down` in that folder.** Each project is stopped by its own `.portler/pids.json`, as a plain `portler down` there stops it when its `portler.yml` cannot be read: everything it records, with the same [PID safety](#pid-safety) checks, and never with `--force`. Its ports are released, except those of a service still running. Its `portler.yml` is never loaded. A project whose service no longer runs but whose entry still names a Docker container or network (after a crash, a reboot or an unfinished `down`) is listed too, and `--yes` removes them, as `down` there would.
- **What it leaves, and says so.** A service whose identity cannot be proven is listed with "may be left running" and is not signalled. A project whose `.portler/` holds a link, or whose `pids.json` cannot be read, is listed under "Not checked". Under "Left running": what an earlier run of a folder left (see `ps --all`), and what a deleted folder left, which [`clean --global`](/reference/cli/clean) stops. Also there: what [`up k8s`](/guide/kubernetes) deployed, which keeps running in the cluster; only its port-forwards stop (`portler down k8s` in that folder deletes it).
- **Safe against a command running there.** It waits up to 10 s for an `up`, `down` or `restart` that runs in a project, and skips that project if it does not finish; a lock left by a command that died is taken over once it is stale (about 30 s). A project whose `pids.json` changed after it was listed is not touched. A folder or `.portler/` removed meanwhile is never made again. Each Docker command may take up to 30 s; once one does not answer, that project's other Docker commands are not asked, and what needed them is reported as not stopped. A `.portler/` that is removed or made again while it stops is not written to, and the new one keeps its ports.
- **One bad project is not the end.** A project that cannot be checked (a damaged entry) is listed under "Not checked", and the others as usual.
- **Keeps going.** A project that cannot be stopped (Docker is down, a service is not proven Portler's) is reported, and the next one is stopped.
- **Which folder.** The lines after the table call a project by its folder's name. When two projects it stops have folders of the same name (`~/a/app` and `~/b/app`), their lines also say the folder: `[portler] app (~/b/app): stopped web`.
- **Exit code.** Without `--yes`: 0. With `--yes`: 0 when everything listed was stopped, 1 when anything was left running, could not be stopped or was not checked.
- Takes no service names, no `docker`/`k8s`, and no `--file`, `--force`, `--volumes` or `--json` (exit 2). `portler ps --all --json` lists what runs, for a script.

## Safety

Portler only stops and deletes what it created.

### PID safety

A pid does not identify a process. Between `up` recording a pid and `down` signalling it, the process can exit and the OS can hand that number to something unrelated — and because Portler signals the whole **process group** (`kill(-pid)`, needed because a service leader is usually a shell wrapper whose grandchild is the real server), signalling the wrong pid takes out a stranger's entire process tree.

So Portler records a **start token** — the kernel's own start time for that pid — when it spawns a service, and re-reads it immediately before `SIGTERM` and again before `SIGKILL`. On macOS it is read in C and UTC and kept as `startTime` in `pids.json`, so a shell with another time zone or language reads the same token; a Portler older than that sees such an entry as having no token. The rule is fail-closed:

| Situation | What `down` does |
| --------- | ---------------- |
| The token still matches | Signals the process group. |
| The token differs (the pid was recycled) | **Never** signals it, with or without `--force`. Warns and clears the stale entry. |
| No token recorded — a PID file written before Portler 0.2.0, or a token that could not be captured at spawn | **Not signalled.** Portler warns, keeps the entry so the service stays visible, and exits non-zero. Stop it yourself (see "Upgrading from Portler 0.1.x" below). |
| The pid is gone but its process group still has members | Signals the group — but only when Portler proved that pid was its own earlier in the same `down`. The kernel keeps a pgid reserved while the group has members, so that number cannot have been recycled underneath us. |

The identity check runs **twice**: immediately before `SIGTERM`, and again before `SIGKILL`. The pid can be released and recycled inside the grace window between them — precisely when Portler is about to signal it — so a service that matched at `SIGTERM` but is no longer provably ours at `SIGKILL` is left alone, is **not** reported as stopped, and keeps its PID entry.

### "Stopped" means gone

`down` reports a service as `stopped` only when its **process group is confirmed gone**. Sending a signal is not a teardown: the kill can be refused by the kernel (`EPERM`), the second identity check can refuse to send it, or the group can simply survive. Each of those keeps the service out of `stopped`, keeps its PID entry (so it stays visible to `portler ps`), prints what happened, and makes `down` exit non-zero.

### Zombies under a PID 1 that does not reap

A process that has exited but whose parent never collected it (a zombie) still answers `kill(pid, 0)`, and so does a process group that holds nothing else. That is what happens when Portler runs inside a container whose PID 1 does not reap orphans, such as `tail -f /dev/null` or a plain shell: every service `down` stops becomes a zombie and stays one.

On **Linux**, `down` therefore reads the group's members from `/proc` once the signal check says the group is there, and counts the group as gone only when two scans in a row find the same processes and threads, with nothing exiting while a scan reads them, and every one of them is a zombie, all its threads included (a process whose main thread has exited reads as a zombie while its other threads still run). If other processes on a busy host keep exiting while the scans read them, so that no two qualify, `down` waits out the grace period and sends SIGKILL as usual; after its own SIGKILL no member can start another process, so a single scan that finds only zombies is enough. Such a service is reported as stopped, and its PID entry and reservation are released. Anything unclear keeps the answer "still running": a member or thread that is not a zombie, one whose state cannot be read, or a `/proc` mounted with `hidepid`, which hides other users' processes. On macOS launchd always collects zombies, so this never comes up there.

The zombies themselves stay until PID 1 collects them. Run such containers with `docker run --init`, or with tini as PID 1, so it does.

### `--force` is a last resort

`--force` signals a pid Portler **cannot identify** — and it signals its whole process group. If the OS recycled that pid onto something else, `--force` kills a stranger's process tree. It is not a routine flag and it is not the way to migrate.

Prefer stopping the process yourself:

```bash
ps -o pid,ppid,lstart,command -p <pid>   # is this really your service?
kill -TERM -<pid>                        # signal its process group, once you are sure
```

Only reach for `portler down --force` when you have inspected the pid, are confident it is yours, and accept that Portler cannot verify it.

### How Portler tells a process apart {#start-token}

On **Linux** the token is the process start time in clock ticks from `/proc/<pid>/stat` — distinct for any process that started at a different tick. On **macOS** there is no `/proc`, so it comes from `ps -o lstart=,pgid=`: the start time only to the **second**, plus the process-group id. That is weaker: a process that took the recycled pid within the same second *and* leads its own process group would still pass. Pid reuse requires the pid counter to wrap first, so the residual risk is small — but it is not zero, and Portler does not claim otherwise.

::: details Upgrading from Portler 0.1.x
PID entries written by Portler 0.1.x have no start token, so Portler 0.2.0 cannot prove they are still its processes and will **not** signal them.

**The clean path — do this before you upgrade:**

```bash
portler down     # with the 0.1.x Portler still installed
ps -eo pid,pgid,lstart,command | grep -i portler   # confirm nothing is left behind
```

Then upgrade. Every service started by 0.2.0 records a start token, so this never comes up again.

**If you have already upgraded** and `down` reports services it will not signal, stop them by hand:

1. Read `.portler/pids.json` — it lists each service's recorded `pid` and `command`.
2. Check each pid: `ps -o pid,ppid,lstart,command -p <pid>`. If it is not your service (the command is something else entirely), the pid was recycled — do **not** signal it.
3. Stop the ones that are yours: `kill -TERM -<pid>` (the leading `-` signals the process group, which is what Portler would have done).
4. Re-run `portler down` to clean up the ports and the remaining bookkeeping; `portler clean --force` clears a `.portler/` directory whose entries are all dealt with.
:::

### Docker and Kubernetes

- A Docker container or network is only removed when it carries this project's `portler.project` label — and it is then removed by its immutable **ID**, captured in the same inspect that read the label, never by the name (which can be re-pointed at a different container in between). One that merely holds a colliding name is left alone, with a warning.
- A container or network Portler could **not** remove (Docker unreachable, permission denied) leaves its PID entry in place rather than erasing the only record of what is left behind, and `down` exits non-zero. Re-run it once Docker is reachable or the cause Docker names is fixed.
- A network stays while a service on it keeps running (one a dependent that could not be stopped still needs); the kept service's entry still records it, so a later `down` removes it.
- A Docker service whose `docker run` shell has exited while its container ran on (`portler ps` shows it as `running (container)`) is stopped by removing that container. The `docker run` client left in its process group exits once the container is gone; `down` waits up to the 2 s confirm window for that group to go and then reports the service as stopped. Nothing is signalled while it waits, and a group that is still there afterwards is handled as described in [PID safety](#pid-safety): left alone, with its PID entry kept.
- A Kubernetes namespace is only deleted when Portler created and labelled it. `down k8s` against a namespace Portler does not own fails instead, and so does a `down k8s` that cannot read the namespace's labels at all. See [Kubernetes mode](/guide/kubernetes#namespace-ownership).

::: warning `down k8s` keeps your data
By default `down k8s` leaves PersistentVolumeClaims (and the namespace) in place, so a database's data survives a down/up cycle. Deleting it must be explicit:

```bash
portler down k8s --volumes    # destroys stored data
```

With `--volumes`, Portler waits (up to 60s) for the namespace to finish terminating.
:::
