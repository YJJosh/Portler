# Volumes

Portler manages project-scoped Docker named volumes for you, with built-in support for **forking data** — designed for testing a migration against a copy of your database.

## Managed `@` volumes

Declare a managed volume by prefixing its source with `@`:

```yaml
services:
  postgres:
    image: postgres:16-alpine
    port: 5432
    volumes:
      - '@postgres-data:/var/lib/postgresql/data'
```

Built-in [database presets](/guide/databases) (such as `use: postgres@18`) declare `@<service>-data` for you automatically.

How Portler names and verifies managed volumes:

- **Default name:** `@postgres-data` becomes `portler-<project>-<hash>-postgres-data`, where `<project>` and `<hash>` come from the project root.
- **Production with `name:`:** Under `--prod` with a top-level `name:`, it becomes `portler-<name>--postgres-data` so a release unpacked into a new folder keeps its data. See [Stable identity on a server](/guide/setup-and-production#stable-identity-on-a-server).
- **Ownership labels:** Portler creates each volume with `portler.*` labels before the first run so it can find it later. Before mounting, Portler re-verifies that project label (including after a concurrent create race) and refuses any unlabelled or foreign volume that merely shares the expected name.

::: tip Git worktrees and clones
A git worktree or Workler clone automatically gets **its own copy** of the data on its first `up`; see [Git worktrees and clones](#git-worktrees-and-clones).
:::

## Listing volumes

```bash
portler volumes
```

Lists this project's volumes with their volume set, declaring services, size, the containers using them, and their checkout. In a checkout that linked checkouts were made from, it also lists their volumes and marks any checkout whose folder no longer exists as *gone*.

To inspect every Portler volume on this machine across all projects:

```bash
portler volumes --all
```

It lists each volume with its project and folder (even when the folder is gone), its size, and whether a running container, a stopped container, or nothing uses it. It works from any folder and deletes nothing; see [`volumes --all`](/reference/cli/volumes#volumes-all).

## Forking a volume {#forking-a-volume}

```bash
portler volumes fork <volume> <new-set>
```

Clones one volume's data into a `<volume>--<new-set>` variant:

```bash
portler volumes fork postgres-data migration
```

- `<volume>` can be the short name from `portler.yml`, a `name--set` variant, or the full Docker volume name.
- Portler runs `cp -a` inside a throwaway `alpine:3` container (using your [registry mirror](/guide/mirrors#docker-images) if an image rule matches), leaving the original volume untouched.
- **Running containers:** Copying files from a running database can corrupt the copy, so Portler refuses a volume mounted by a running container. Stop it first (`portler down postgres`), or pass `--force` to copy anyway.
- **Ownership checks:** Both the source and the newly created target must carry this project's ownership label. A name match alone never authorizes reading, overwriting, or rollback-removing volume data.
- **Concurrent forks:** The target gets a random `portler.fork-attempt` label. If two forks into the same new set race, only the creator copies into it while the other stops with `"another fork created target volume … at the same time"`. A failed copy removes only a target its own attempt created.

## Volume sets {#volume-sets}

```bash
portler up --volume-set <name>
```

Runs the stack against the `--<name>` variants of **all** `@` volumes.

- **Base set:** Without `--volume-set`, Portler uses the **base set** — the volumes without a `--<name>` suffix (shown as `-` in the `SET` column of `portler volumes`). `base` does not refer to it: `--volume-set base` is its own set, and `up` warns when it would create it next to the base set.
- **Environment fallback:** `PORTLER_VOLUME_SET=<name>` sets a default volume set (useful per worktree, for example via direnv).
- **Allowed names:** Characters `a-z0-9_.-`, no `--`, up to 40 characters long.
- **`portler restart`:** Keeps the volume set a service was started with (recorded automatically) unless you pass another `--volume-set`.
- **Setup receipts:** [Setup](/guide/setup-and-production) receipts are stored per volume set, so a migration step that ran on one set runs again the first time you start another set (such as an empty one). The same happens when `up` recreates a volume after `portler volumes remove`: an empty volume re-runs every setup step of its set.
- **Unforked sets:** Starting a set that was never forked creates a fresh **empty** variant. When the base volume or other sets already exist — often a sign of a typo — `up` prints a warning with a did-you-mean suggestion, then proceeds. Fork an existing volume first if you wanted its data.

### A second dataset in one checkout

Volume sets let one checkout keep multiple datasets, for example to test a destructive migration while keeping the original data safe:

```bash
portler down
portler volumes fork-set migration        # every volume of the base set, at one point in time
portler up -d --volume-set migration
# … try the migration; to throw it away:
portler down
portler volumes remove-set migration --yes
```

- [`fork-set`](/reference/cli/volumes#volumes-fork-set-new-set) copies every volume of the active set (all or none); [`fork`](#forking-a-volume) copies one.
- [`remove-set`](/reference/cli/volumes#volumes-remove-set-set-yes) deletes a whole set, never the base set.

A linked checkout does not need manual volume sets: it gets its own copy automatically (see [Git worktrees and clones](#git-worktrees-and-clones)).

## Removing volumes

```bash
portler volumes remove <volume> [--force]
```

Removes a project volume:

- Requires the project ownership label and refuses while a running container mounts the volume.
- `--force` skips only Portler's own in-use check — it never authorizes deleting an unlabelled or foreign volume, and Docker itself still refuses to remove a volume that a container mounts.
- In a linked git worktree with `worktrees.volumes: share`, `remove` refuses (even with `--force`) because the volumes belong to the main checkout, and prints the command to run in the main checkout instead.

To remove every volume in a volume set:

```bash
portler volumes remove-set <set> --yes
```

It applies the same checks and refuses the whole set if a container uses any volume in it.

**Legacy unlabelled volumes:** Older Portler versions could leave a managed-name volume unlabelled. Inspect it yourself with `docker volume inspect <name>`, confirm its data is disposable, and delete it manually with `docker volume rm <name>`. Portler deliberately provides no ownership bypass.

## Git worktrees and clones {#git-worktrees-and-clones}

A *linked checkout* is a checkout created from another one:

- A linked git worktree (`git worktree add`), created from the main checkout. A worktree of a bare repository links to the bare repository, and a `portler.yml` in a subfolder links to the same subfolder there.
- A [Workler](https://github.com/YJJosh/Workler) clone, created from the checkout named by `workler.root` in its `.git/config`.

Containers, networks, and ports are always per checkout. For `@` volumes in development, top-level `worktrees.volumes` controls what a linked checkout gets:

```yaml
worktrees:
  volumes: fork
```

| `worktrees.volumes` | A linked checkout's `@` volumes |
| --- | --- |
| `fork` (default) | Its own. On its first `up`, each volume it does not have yet is **copied** from the source checkout (same volume set). Any volume the source does not have starts empty. |
| `empty` | Its own, starting empty. |
| `share` | A git worktree uses the main checkout's volumes, seeing and changing the same data. A Workler clone starts empty: Portler never writes to a clone's source. |

With `fork`, many worktrees can run at once on separate copies, and a branch migration never touches the main checkout's data. Setup steps run again on the copy, so they must be safe to run twice (migrations usually are).

**Generated secrets (`generate: true`):** A git worktree shares the main checkout's generated secrets. A Workler clone reads the source's generated secrets (without writing there) before generating its own, so a copied database keeps working with its password.

**Exceptions:**

- Worktrees of a main checkout created with `git init --separate-git-dir` count as separate checkouts, because git's files do not record where that checkout lives.
- Under `--prod`, `compose render`, and `k8s render`, nothing of this applies: a worktree with `portler.yml` at its root uses the main checkout's volume names, and any other checkout uses its own, as before.

### Copying from a running database (`fork`)

File-copying a database while it writes corrupts the copy, so Portler coordinates the copy automatically:

- **Consistent pause:** Portler pauses (`docker pause`) the source's containers using those volumes — once across all of them so multi-volume data comes from one point in time — and unpauses them right after. `up` prints which containers it paused.
- **Only Portler containers:** Portler pauses only containers it started for a checkout of the same repository. If any other container uses the volume, Portler refuses and asks you to stop it.
- **Taking turns:** Concurrent copies from the same source take turns. A waiting checkout waits as long as the previous copy runs (up to 30 minutes total) and prints which checkout it is waiting for.
- **Ctrl-C and crash recovery:**
  - Pressing Ctrl-C stops the copy, removes the partial copy, and unpauses the source containers.
  - If Portler is killed mid-copy, the next `up`, `down`, `restart`, `ps`, `start`, `logs`, or `volumes` in any checkout unpauses any left-paused containers.
  - The next `up` in the interrupted checkout copies again instead of using the partial copy. (With `empty`, Portler refuses to start on a partial copy and prints how to remove it.)
  - If one of several copies fails, any volumes already copied in that run are removed too, so all volumes stay from one point in time.

### Sharing volumes (`share`)

Two databases writing to the same data directory would corrupt it, so `share` enforces single-writer access:

- `up` refuses to mount a volume used by a running container from another checkout or tool. It checks before allocating ports or running setup, names the checkout using the volume, and prints the commands to free it.
- Two checkouts starting on the same volume set at the same moment take turns so only one gets the volume.
- `restart` runs the same check before stopping anything.
- Because the volumes belong to the main checkout, `portler volumes remove` refuses to delete them from a worktree (even with `--force`) and prints the command to run in the main checkout.

### How Portler verifies linked checkouts

Portler trusts a linked checkout only when the other side confirms it, just as git and Workler do. This stops a downloaded archive or a plain `cp -r` copy of a worktree from claiming another project's data or secrets.

If the other side does not confirm the link:

- The folder is treated as its own project with empty volumes and its own generated secrets.
- Portler prints one warning line naming the folder, why it is not trusted, and the command that fixes it if it really is a worktree or workspace.
- Under `--prod` and renders, a worktree folder copied to a machine where its main checkout's path is missing or empty (such as a server) keeps the main checkout's volume names, as before.

::: details Git worktree verification and moved worktrees
- For a git worktree, the main repository's `.git/worktrees/<name>/gitdir` must point back to this folder.
- **After moving a worktree:** Run `git worktree repair`. Until you do, `up`, `restart`, and `volumes fork`/`fork-set` refuse to create the moved worktree's `@` volumes (including under `--prod`) — otherwise they would not count as the worktree's and the main checkout could never list or prune them.
- **Missing worktree entry:** If a worktree's `.git` file points to an entry that is not there (for example, created with `--relative-paths` and moved to another depth, or its main checkout moved), Portler prints only a warning because a copy on another machine looks the same. Run `git worktree repair <worktree>` in the main checkout before its first `up`.
- **Pre-move data:** Data from before the move stays in the volumes made for the old folder (or in the main checkout's volumes under `worktrees.volumes: share`). After repair, the main checkout lists the old folder as *gone*, and `volumes prune` offers those volumes.
- **Older Portler versions:** Volumes created in a moved worktree by an older Portler carry no link to the main checkout; `portler volumes --all` lists them.
:::

::: details Workler workspace verification
Portler confirms a Workler clone when any of the following holds (every Workler version writes one of these):

- It sits in the source's `.workspaces/<name>` (`.worktrees/<name>` up to Workler 0.4).
- Created with `--target` (Workler 0.5+), it is listed in the source's `.git/config` as `workler-workspace.<name>.path`.
- It is a project group member at `<group>/.workspaces/<workspace>/<project>`, with the source at `<group>/<project>` and listed by a `project` line in the group's `.workler`.

Moving a Workler clone by hand breaks this link, just as it does for Workler itself.
:::

## Pruning volumes of removed checkouts {#pruning-volumes-of-removed-checkouts}

```bash
portler volumes prune [--yes]
```

Lists volumes Portler created for linked checkouts of this repository whose folder no longer exists (and, for a git worktree, that git no longer lists either). Pass `--yes` to delete them.

- **Reminder during `up`:** Once three or more removed checkouts still have volumes, an `up` that copies volumes for a new checkout tells you so.
- **Safety checks:** `prune` only touches a volume labelled as made for that checkout from this one, named for it, and unused. It re-checks the labels right before deleting.
- **In-use volumes:** Any volume still used by a container is skipped, with the `docker stop` command for that container.
- **Missing vs gone:** A folder that is only missing does not count as gone — for instance, if git still lists the worktree, or if it may live on an unmounted disk (the nearest existing parent folder is empty, or is where disks are mounted, such as `/Volumes`, `/mnt`, or `/media/<user>`).

## Requirements

All volume commands need the Docker daemon; when it is not running they fail with a clear error.
