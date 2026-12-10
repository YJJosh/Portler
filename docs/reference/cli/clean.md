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

## Options

| Flag | Description |
| --- | --- |
| `--ports` | Only release this project's port reservations, keeping `.portler/` |
| `--global` | Prune stale entries left behind by crashed or deleted projects from the global registry (entries whose port is free again, that are more than five minutes old, and whose service is not running), and every entry of a project whose folder no longer exists |
| `--force` | Stop running services first. With `--global`, explicitly reset an unreadable/corrupt global registry (pending not-yet-bound reservations may be lost). |

## Examples

```bash
portler clean            # remove .portler/ + release this project's ports
portler clean --ports    # only release ports
portler clean --global   # machine-wide registry cleanup
portler clean --global --force  # recover an unreadable global registry
portler clean --force    # stop services, then clean
```
