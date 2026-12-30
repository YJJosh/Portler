# portler ps

Show services started by Portler: this project's, or with `--all` every project's on this machine.

```bash
portler ps [service...] [--json]
portler ps --all [--json]
```

Use `ps` to see what runs. To know which port a service gets, also while nothing runs, use [`portler ports`](/reference/cli/ports).

## Behavior

With service names, filters the rows to those services. When the project has a top-level `proxy:` block, `proxy` is also accepted as a selection; otherwise it is an unknown service.

If `portler.yml` cannot be loaded but `.portler/` exists, `ps` warns and lists what `.portler/pids.json` records (without service names).

While `up`, `up k8s` or `restart` has not started any service yet (setup steps, an image build), `ps` says that this command is starting them (`--json` still prints an empty list).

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
| `starting` | Running, but the `up` or `restart` that started it still waits for it to be ready: its image pull, its container start or its healthcheck. Shown only while that same command still runs and holds the project's lifecycle lock; a run that died before the service was ready leaves it as `running`, also while a later command holds the lock. `up k8s` shows its port-forwards and proxy as `starting` the same way. |
| `running (container)` | A Docker service whose supervising `docker run` process is gone, but whose container runs on, labelled with this project and this service. |
| `running (group)` | The leader has exited but its group still has live members (or cannot be confirmed gone). Ownership is unverified; `ps` warns, and `up` keeps the entry instead of starting another copy. This is not permission to signal the group. |
| `dead (stale)` | The process and its group have exited (including zombie-only groups on Linux), or its pid now belongs to an unrelated process, with no live owned container remaining. |
| `stopped by restart` | A [`restart`](/reference/cli/restart) stopped the service and did not start it again: the start failed, or the restart was ended before it. The next `restart` starts it the way it ran before. `up` and `down` of the service clear the row. |
| `running (cluster)` | A Kubernetes service with no pid entry (one without a port has no port-forward), whose Deployment exists in the cluster `up k8s` deployed to. `ps` asks that cluster only while `up k8s` has a launch record. |
| `unknown (cluster unreachable)` | That cluster could not be asked (kubectl failed, the cluster is down, or its context is gone from the kubeconfig). The row is a service `up k8s` deployed there and no `down k8s` deleted since, according to `.portler/k8s-context.json`; it may still run. `ps` warns and exits 3 (with service names, only when one of them is in question). |
| `unknown` | The process is gone and its container could not be inspected (Docker daemon down, permission error); `ps` prints the reason as a warning. |

## JSON

`--json` prints `{"services": [...]}`, one object per row, and `{"services": []}` when nothing runs. Each has `name`, `mode` (`local`, `docker` or `k8s`), `prod` (`true` for `--prod`), `pid` (`null` for a cluster row and for `stopped by restart`), `status` (`running`, `dead` or `unknown`; a `starting` service has `status` `running`, one `stopped by restart` has `dead`), `via` (for `running`: `pid`, `group`, `container` or `cluster`, as in the table; `cluster` also for an `unknown` row whose cluster could not be asked), `starting` (`true` while the table shows `starting`), `port`, `transport` (`tcp`, `udp` or `tcp+udp`, from `portler.yml` as it is now; `null` without a port or when `portler.yml` no longer has the service), `url`, `shared` (`yes`, `not reachable`, `unknown`, or `null` when not shared), `container` and `image`. Warnings stay on stderr. When the cluster `up k8s` deployed to could not be asked, `ps` still prints the list and exits 3 (see [exit codes](/reference/cli/#exit-codes)).

## Example

```bash
$ portler ps
SERVICE   MODE           PID   STATUS   PORT   URL                     CONTAINER
--------  -------------  ----  -------  -----  ----------------------  -----------------------------
postgres  docker (prod)  4321  running  51234  http://localhost:51234  portler-myapp-ab12cd-postgres
backend   local (prod)   4322  running  51235  http://localhost:51235  -
```

## All projects: `ps --all`

`portler ps --all` (or `-a`) lists every project Portler knows on this machine, from any folder, also the home folder. It reads only: it starts, stops, unpauses and deletes nothing. It takes no service names and no `--file`.

A project is known once `up` or `restart` ran in it and wrote its ports and state (one that failed before that, for example on a folder it could not write, is not listed): Portler keeps a small record of it in `~/.portler/projects/` (its folder and the `portler.yml` it read), which `down` keeps and [`clean --global`](/reference/cli/clean) drops once the folder is gone and nothing of it is recorded as running. Projects that run but have no record yet (started by Portler 0.7 or older) are found by the copy of their `pids.json` in `~/.portler/runs/` and by their ports in `~/.portler/ports.json`.

For each project it checks, as `ps` does, whether each recorded service still runs, and loads its `portler.yml` read-only. What it cannot check is a warning on stderr, and the list goes on:

- a folder that is gone: what still runs there comes from the copy of its `pids.json`; `portler clean --global` stops it;
- a `portler.yml` that cannot be loaded: the project is listed with the error, without the services that are not running;
- a `.portler/` or `pids.json` that is a symbolic link, or that cannot be read: it is not read, and the project's status is `unknown`;
- Docker that does not answer within 10 seconds: that container's service is `unknown`;
- the cluster `up k8s` deployed to that cannot be asked within 15 seconds (all of a project's kubectl calls together), a `k8s-context.json` that cannot be read, or a `portler.yml` that cannot be loaded while `up k8s` has a launch record: the services `up k8s` recorded are `unknown`, the project too, and `ps --all` exits 3.

Ctrl-C stops the lookups it started and exits 130.

Running projects come first, each with its running services, then the stopped ones in one table. A project is called by its folder's name, as in [`down --all`](/reference/cli/down#every-project-down-all) and [`volumes --all`](/reference/cli/volumes#volumes-all), so two checkouts of one app in differently named folders have two names (the path after it tells apart two with the same folder name); when the `name:` in its `portler.yml` differs, it follows in parentheses:

```text
$ portler ps -a
shop  running  ~/code/shop  (volume set: demo)
  SERVICE  MODE    STATUS   PORT   URL
  -------  ------  -------  -----  ----------------------
  web      local   running  51764  http://localhost:51764
  db       docker  running  51000  http://localhost:51000

shop-copy (name: shop)  running  ~/code/shop-copy
  SERVICE  MODE   STATUS   PORT   URL
  -------  -----  -------  -----  ----------------------
  web      local  running  51790  http://localhost:51790

STOPPED  LAST UP           FOLDER
-------  ----------------  ------------------------------------------
blog     2026-12-17 07:15  ~/code/blog
broken   2026-12-17 07:15  ~/code/broken (portler.yml cannot be loaded)
```

Columns line up by how wide text shows in a terminal, so names in Chinese, Japanese or Korean line up too. A name longer than 40 columns ends in `…`, and a folder longer than 80 has `…` in its middle, so one long one does not widen every row; `--json` has them whole.

`--json` prints `{"projects": [...], "problems": [...]}`. `problems` lists global files that could not be read. Each project has:

| Field | Meaning |
| --- | --- |
| `name` | `name:` from `portler.yml`, else the folder's name |
| `folderName` | The folder's name: what the table, `down --all` and `volumes --all` call the project |
| `dir` | The project folder (where `up` ran) |
| `folder` | `present`, `gone` (proven missing) or `unknown` (cannot be checked) |
| `checkout` | Which project this folder is a checkout of, below |
| `status` | `running` (a service runs), `unknown` (none runs, but one or the project's state could not be checked) or `stopped` |
| `config` | `{"file", "error"}`: the `portler.yml` it read (the one `up` last read, which `--file` may have named) and why it could not be loaded (`error` is `null` when it loaded) |
| `projectUrl` | The [proxy](/guide/proxy)'s URL, or `null` |
| `lastUpAt` | When `up` or `restart` last ran there, as an ISO time in UTC, or `null` for a project without a record. The table's `LAST UP` shows it in this machine's time zone |
| `starting` | `true` while an `up`, `up k8s` or `restart` holds the project's lifecycle lock; a project in its setup steps then still has `status` `stopped`, and the table's `FOLDER` says which command starts it (`portler up is starting services, pid 1234`) |
| `services` | One object per service, below |
| `problems` | What could not be checked, as in the warnings |

A project can run from several checkouts: its main checkout, [git worktrees and Workler workspaces](/guide/volumes#git-worktrees-and-clones). `checkout` groups them. Entries with the same `main` are the same project:

| Field | Meaning |
| --- | --- |
| `kind` | `main`, `worktree` (git), `workspace` (Workler), or `null` for a linked checkout that is gone and whose kind is not known any more |
| `name` | The Workler workspace's name, or the branch the git worktree has checked out (its folder's name without a branch, and in a repository with the reftable format); `null` for the main checkout |
| `dir` | This checkout's folder; it differs from the project's `dir` when that goes through a symbolic link |
| `project` | The project's name: `name:` from the main checkout's `portler.yml`, else that folder's name (`shop` for a bare repository `shop.git` or `shop/.bare`) |
| `main` | The project folder in the main checkout, also when Portler never ran there. For worktrees of a bare repository, which has no main checkout, the repository's folder (plus the project's subfolder, if any, which does not exist there) |
| `source` | The project folder in the checkout it was made from: the main checkout, or a Workler workspace for one made inside it. `null` for the main checkout |
| `sourceName` | The `name` of that source, or `null` when it is the main checkout |
| `target` | `true` for a Workler workspace made with `--target`, so in a folder of its own instead of `.workspaces/` |

Paths in it are real paths (symbolic links resolved, except in the project's subfolder of another checkout). A link counts only when the other checkout confirms it, as for [volume copies](/guide/volumes#git-worktrees-and-clones); without one, a folder is the main checkout of its own project. For a folder that is gone or cannot be checked, `checkout` is what `up` or `restart` recorded, or `null` without such a record (an older Portler ran there last).

Each service has the fields of `ps --json` (`name`, `mode`, `prod`, `pid`, `status`, `via`, `starting`, `port`, `transport`, `url`, `shared`, `container`, `image`) and:

- `runMode`: how it was started: `local` (plain `up`, also for a service that runs in a container there), `docker` (`up docker`), `k8s`, or `null` for a stopped service or one an older Portler started (a `dead` service keeps its recorded value);
- `setup`: `false` when it was started with `--no-setup`, `true` otherwise, or `null` when nothing is recorded;
- `volumeSet`: the [volume set](/guide/volumes#volume-sets) its container mounts, or `null` (the base set, or no `@` volumes);
- `share`: the [`--share`](/guide/sharing) target it was started with, or `null`;
- `startedAt`: when it was started, or `null`;
- `earlierRun`: `true` for a service an earlier run of the folder left running (see [global files](/reference/generated-files#global-files-portler)).

Services in `portler.yml` that do not run are listed too, with `status` `stopped`, `mode` and `pid` `null`, and the port and URL last assigned to them (as `ports` shows them), or `null`.
