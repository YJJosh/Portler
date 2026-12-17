# portler clean

Remove runtime files and release port reservations.

```bash
portler clean [--ports] [--global] [--force]
```

## Behavior

Plain `portler clean` removes the local [`.portler/` runtime files](/reference/generated-files) and releases this project's ports from the global registry (`~/.portler/ports.json`). That includes `.portler/setup.json`, so the next `up` runs the plain [setup steps](/guide/setup-and-production) again.

Removing `.portler/` also forgets which kubectl context [`up k8s`](/guide/kubernetes#later-commands-use-the-context-up-k8s-deployed-to) deployed to: `clean` warns that what it deployed stays in that cluster. Run `portler down k8s` first to delete it; `clean` is the way out when that cluster is gone for good.

It works when `portler.yml` cannot be loaded too, as long as `.portler/` exists: it warns and goes by what `.portler/` records. It removes only the files and folders Portler writes in `.portler/`, and `.portler/` itself only when nothing else is left in it; anything else you put there stays, and `clean` names it. It never touches a global folder: in a folder whose `.portler` is, or holds, one (the home folder, also under `sudo` or with `PORTLER_GLOBAL_DIR` set elsewhere) it refuses, and only `clean --global` works there.

Clean **refuses to run while services are running**; pass `--force` to stop them first. This includes a Docker container that outlives its host supervisor, and a container whose liveness cannot be checked (for example, when the Docker daemon is unavailable). A surviving process group whose leader has exited also counts as running, even though its ownership cannot be verified. The same guard applies to `--ports`.

## Projects whose folder is gone

When a project's folder is deleted or moved while its services run, no command in that folder can stop them any more. Portler keeps a copy of each project's `pids.json` in the global folder (`~/.portler/runs/`), and `portler clean --global` uses it: for each project whose folder no longer exists, it stops what the copy records, the same way `down` does, after the same checks that each process is still the one Portler started. A process it cannot prove is that project's (no start time was recorded, or it cannot be read) is named and left running, never signalled, and `clean --global` exits 1; `--force` does not change that. A copy of a folder that still exists is left alone while that folder's own `pids.json` exists or anything the copy records runs.

A folder on a drive or network share that is not mounted right now counts as gone too: `clean --global` then stops its services and releases its ports. Mount it first if they should keep running.

It also forgets such a project for [`ps --all`](/reference/cli/ps#all-projects-ps-all): its record in `~/.portler/projects/` goes once the folder is gone and no copy of its `pids.json` is left.

This happens only when you run `clean --global`, never by itself. After moving a folder, you can also move it back and run `portler down` there instead.

When a folder is deleted and made again while its services run (a fresh clone in the same place, or `.portler/` removed), its new `pids.json` no longer lists them, so `down` there does not stop them. The next command that writes `pids.json` there (usually `up`) warns about each one Portler can still prove is that earlier run's, with how to stop it (`kill -TERM -- -<pid>`, or removing its container), and signals nothing. Portler keeps them in a copy of their own in `~/.portler/runs/`: if the folder is deleted again, `clean --global` stops them like any other gone project's.

## Options

| Flag | Description |
| --- | --- |
| `--ports` | Only release this project's port reservations, keeping `.portler/` |
| `--global` | Stop the services of projects whose folder is gone (see below), then prune stale entries left behind by crashed or deleted projects from the global registry (entries whose port is free again, that are more than five minutes old, and whose service is not running) |
| `--force` | Stop running services first. With `--global`, explicitly reset an unreadable/corrupt global registry (pending not-yet-bound reservations may be lost). |

## Examples

```bash
portler clean            # remove .portler/ + release this project's ports
portler clean --ports    # only release ports
portler clean --global   # machine-wide registry cleanup
portler clean --global --force  # recover an unreadable global registry
portler clean --force    # stop services, then clean
```
