# portler restart

Restart services in the background.

```bash
portler restart [docker] [service...] [--prod] [--setup|--no-setup] [--image <service>=<image>] [--volume-set <name>]
```

## Behavior

- Stops the named services (all by default) and starts them again **detached**, like `up -d`.
- Restarted services keep their previously assigned ports whenever they are still free.
- `portler restart api` restarts a single service: dependencies that are **not** running are started too; running ones are left untouched. Running means what [`portler ps`](/reference/cli/ps) reports as running: a Docker dependency whose `docker run` process is gone but whose container runs on counts, and so does one whose container cannot be inspected, rather than having its container replaced.
- `portler restart docker api` restarts in [Docker mode](/guide/docker#docker-mode-portler-up-docker).
- **Without flags, `restart` replays how the services were started.** `pids.json` records, per service, whether it was started with `--prod`, in which run mode (`docker` or plain), with which `--image` pin, whether with `--no-setup`, and, for a container that mounts a [managed volume](/guide/volumes), from which `--volume-set`. It also records `--share`, which a restart always keeps: a stack only partly shared is refused ([sharing](/guide/sharing#restart-up-again-and-down)). A routine `portler restart api` on a production Docker stack therefore comes back as a production container, from the same pinned image, without running setup steps, and a database started on `--volume-set branch` comes back on that set's volumes, not the base ones. For a container started by an older Portler, which did not record the set, the set is read from the volumes the container mounts at its `@` paths; if that cannot be read, a volume at one of those paths is not this project's `@` volume of that name, or the container still mounts that `@` volume at a path the config has since changed, the restart is refused before anything is stopped and asks for `--volume-set`, or `down` first to start on the base volumes. The notice `restart keeps the recorded launch: ...` says what was replayed.
- **Flags override, for the services the restart starts again.** `--prod` restarts with the production overrides like `up --prod`; `docker` restarts in [Docker mode](/guide/docker#docker-mode-portler-up-docker); `--image <service>=<image>` replaces a recorded pin ([prebuilt images](/guide/docker#prebuilt-images)); `--setup` forces the plain setup steps and `--no-setup` skips them (receipts are still reconciled); `--volume-set <name>` (or `PORTLER_VOLUME_SET`) mounts that set for every service the restart starts. A recorded pin that does not apply in the chosen run mode is dropped with a notice.
- **What the restart leaves running has to agree.** A dependency left running in the other mode (development next to a production restart, or the reverse), or started in the other run mode, is refused before anything is stopped, naming it. Restarting everything (`portler restart --prod` with no names) may switch the whole stack, since nothing is left behind; so may `down` and then `up`. A stack whose recorded services mix the two modes cannot be replayed and needs the flag. Setup is one choice for the whole restart, so the same holds when the recorded services it starts again (a dead dependency that comes back included) were started some with `--no-setup` and some without: pass `--setup` or `--no-setup`. The volume set is one choice too: containers it starts again that were mounted from different sets are refused, naming each; pass `--volume-set` or restart them separately.
- A restart without names stops every recorded service, including ones removed from the config since they started (their ports are freed, so a new service can take them), and replays their mode for the current config.
- A replayed `--prod` narrows to `prod.services` like a typed one: a service it leaves out is the deployment's, so a development copy of it that happens to be running is neither stopped, started nor counted when the mode to replay is decided. It narrows to `prod.services` as they are now: a service recorded with `--prod` that has since been dropped from them is refused by name, as `restart --prod` refuses it, before anything is stopped.
- With `--prod`, typed or replayed, `prod.require` is checked before anything is stopped, so a deployment value that has gone missing leaves the running services up instead of taking them down and failing to start them again.
- A managed `@` volume that exists but is labelled as another checkout's or project's, or not labelled at all, is refused before anything is stopped too, as [`up`](/reference/cli/up) refuses it, and so are `@` volumes in a git worktree moved before `git worktree repair`.
- When a service it starts runs in a container, the restart checks that Docker can be reached before anything is stopped, and says so if not. A restart of local services only goes ahead without Docker.
- Every env and healthcheck reference is resolved before anything is stopped, so a typo such as `${missing.url}` leaves the services running.
- The [`runtime:`](/guide/runtimes) entries of the services it starts are resolved before anything is stopped too, and a missing version is installed then: an entry with no release, or one `portler.lock` does not name, leaves the services running. `up`'s offer to restart running services does not download anything for this check.
- **Setup steps and image builds run before anything is stopped**, with the ports the start will give the services (worked out as `up` picks them, once the old copies freed theirs): the top-level `setup:`, a [`runtime:` image](/guide/docker) (which runs its service's setup steps in its build), and for each service it starts, its `setup:` and then its plain `build:` image, in the order `up` runs them. A step or build that fails stops nothing, and the error says which services still run (`Restart stopped nothing. api is still running.`). So does a port that cannot be found for the start (a full `port_range`). Ctrl+C during them stops nothing either (exit 130). The start after the stop does not run them again. `.portler/runtime.env` is written only at that start, so a step that reads it sees the one from before.
- So a setup step now runs **while the old copy of the service still runs**. Most steps do not mind (installing packages, compiling, a migration the old code can live with). A step that does mind, for example one that writes over a binary the old copy is running (`ETXTBSY`, "text file busy") or a database migration the old code cannot handle, needs the service down first: run `portler down`, then `portler up -d` (the error of such a failed step names both commands, with the services, the `--file` and the flags this restart used, recorded ones included).
- Setup (and a plain `build:` image after it) runs after the stop, as before, for a service with a dependency that this restart starts too, or that is not running: its setup may need the new copy of it. A plain `build:` image of a service without setup steps is built before the stop anyway. All of it runs after the stop when the port of a service changes in the restart (a `port_range` that no longer holds it), when the restart switches a service to another run mode, to or from `--prod`, or to another volume set, when a container started by an older Portler did not record its volume set, and when it first makes a new managed volume; the restart then says why (`setup runs after the stop: …`). If the ports after the stop are not the ones setup saw (another program took one in between), or a dependency exited during the restart and is started again, the steps that ran before the stop run again, and so does a step whose receipt they wrote; the same receipts are put back when the start fails before it gets that far. When nothing the restart would stop runs, setup runs at the start, as with `up`. A start that fails after the stop (a setup step that ran after it, a service that does not get ready) names the services the restart had stopped.
- The launch is checked against the current config before anything is stopped too: a replayed Docker mode for a service whose `docker:` block has since been removed, a service with neither a command nor Docker config, or an `--image` the run mode cannot use is refused while the services are still up.
- A running dependency that exits on its own while the restart is stopping the requested services is started again with them, and with its own recorded launch: the restart plans again from what is running after the stop, so the dependency's record takes part in the choices above and the same checks run. If its record disagrees with the rest (for example, it was started with `--no-setup` and they were not), the restart stops there and says so; the requested services are then stopped and nothing has been started.

::: warning No Kubernetes mode
`portler restart k8s` is rejected, and so is a plain `portler restart` of anything `portler up k8s` started, before anything is stopped. Restarting a Kubernetes stack has to re-apply manifests and re-establish port-forwards, which `restart` does not do. Run the two steps instead:

```bash
portler down k8s && portler up k8s
```

(Earlier versions accepted `restart k8s` and quietly did the wrong thing: they applied the Kubernetes config overlay — in-cluster DNS hostnames and `k8s.env` — and then ran the services as **local** processes, never touching the cluster.)
:::

## Examples

```bash
portler restart              # restart everything, detached
portler restart backend      # restart one service
portler restart docker api   # restart in Docker mode
portler restart api --prod   # restart in production mode (a plain restart keeps it)
portler restart --no-setup   # restart without running setup steps (receipts are still reconciled)
portler restart --prod       # switch a whole development stack to production
```
