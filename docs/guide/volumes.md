# Volumes

Portler manages project-scoped Docker named volumes for you, with first-class support for **forking data** — made for the git-worktree workflow of testing a migration against a copy of your database.

## Managed `@` volumes

Declare a managed volume by prefixing the source with `@`:

```yaml
services:
  postgres:
    image: postgres:16-alpine
    port: 5432
    volumes:
      - '@postgres-data:/var/lib/postgresql/data'
```

The built-in [presets](/guide/databases) (`use: postgres@18`) declare one for you: `@<service>-data`.

`@postgres-data` becomes the Docker volume `portler-<project>-<hash>-postgres-data`, where `<project>` and `<hash>` come from the project root (under `--prod` with a top-level `name:` it is `portler-<name>--postgres-data` instead, so a release that unpacks into a new folder keeps it; see [Stable identity on a server](/guide/setup-and-production#stable-identity-on-a-server)). Portler creates it with `portler.*` labels before the first run so it can find it again later. Before mounting it, Portler verifies that project label again (including after a concurrent create race); an unlabelled or foreign volume that merely has the expected name is refused rather than exposed to the service.

::: tip Git worktrees and clones
A git worktree or a Workler clone gets **its own copy** of the data on its first `up`; see [Git worktrees and clones](#git-worktrees-and-clones).
:::

## Git worktrees and clones

A *linked checkout* is a checkout made from another one:

- a linked git worktree (`git worktree add`), made from the main checkout. A worktree of a bare repository is made from the bare repository, and a `portler.yml` in a subfolder from the same subfolder there.
- a [Workler](https://github.com/YJJosh/Workler) clone, made from the checkout that `workler.root` in its `.git/config` names.

Portler trusts such a link only when the other side confirms this checkout, as git and Workler do:

- a git worktree: the main repository's entry for it (`.git/worktrees/<name>/gitdir`) points back to this folder. After moving a worktree, `git worktree repair` fixes it. Until then, `up`, `restart` and `volumes fork`/`fork-set` refuse to make the moved worktree's `@` volumes (also under `--prod`): they would not count as the worktree's, so the main checkout would never list or prune them. A worktree whose `.git` file names an entry that is not there (one made with `--relative-paths` and moved to another depth, or one whose main checkout moved) only gets a warning, since a copy on a machine without the main checkout looks the same: run `git worktree repair <worktree>` in the main checkout before its first `up`. Its data from before the move stays in the volumes made for the old folder (with `worktrees.volumes: share`, in the main checkout's); after the repair the main checkout lists the old folder as *gone*, and `volumes prune` offers those volumes. Volumes that an older Portler made in a moved worktree carry no link to the main checkout: `portler volumes --all` lists them.
- a Workler clone: it sits in the source's `.workspaces/<name>` (`.worktrees/<name>` up to Workler 0.4), or, made with `--target` (Workler 0.5+), the source's `.git/config` lists it as `workler-workspace.<name>.path`, or it is a project group's member at `<group>/.workspaces/<workspace>/<project>`, with the source really at `<group>/<project>` and listed by a `project` line in the group's `.workler`. Every Workler version writes one of these, so existing workspaces keep their link; a clone moved by hand loses it, as it does for Workler itself.

A folder with a `.git` file or `workler.root` that the other side does not confirm, such as a downloaded project or a plain copy (`cp -r`) of a worktree folder, is a project of its own: its own volumes, starting empty, and its own generated secrets. Portler prints one warning line naming the folder, why it is not trusted, and the command that fixes it when it really is a worktree or workspace. So a folder cannot claim another project's data or secrets by naming it. For `--prod` and renders, a worktree folder copied to a machine where its main checkout's path is missing or empty (a server) keeps the main checkout's volume names, as before.

Containers, networks and ports are always per checkout. For `@` volumes, the top-level `worktrees.volumes` setting decides, in development:

| `worktrees.volumes` | A linked checkout's `@` volumes |
| --- | --- |
| `fork` (default) | Its own. On its first `up`, each one it does not have yet is **copied** from the checkout it was made from (same volume set). One the source does not have starts empty. |
| `empty` | Its own, starting empty. |
| `share` | A git worktree uses the main checkout's volumes, so it sees and changes the same data. A Workler clone starts empty: Portler never writes to a clone's source. |

```yaml
worktrees:
  volumes: fork
```

With `fork`, many worktrees can run at the same time, each on its own copy, and a migration on a branch never touches the main checkout's data. Setup steps run again on the copy, so they must be safe to run twice (migrations usually are).

**Copying a running database.** A file copy of a database that is writing is broken, so while it copies Portler pauses (`docker pause`) the source's containers that use the volumes, once for all of them so data spread over several volumes is copied at one point in time, and unpauses them right after; `up` prints which ones. It only pauses containers Portler started for a checkout of the same repository; for any other container it refuses and asks you to stop it. Copies out of one source take turns: a checkout whose turn has not come waits as long as the copy before it runs (up to 30 minutes in all), and prints which checkout it waits for. Ctrl-C stops the copy, removes the partial copy and unpauses them. If Portler is killed during a copy, the next `portler up`, `down`, `restart`, `ps`, `start`, `logs` or `volumes` in any checkout unpauses what it left paused, and the next `up` of the checkout copies again instead of using the partial copy (with `empty` it refuses to start on it and tells you how to remove it). When one of several copies fails, the ones already done are removed too, so all volumes come from one point in time.

**Generated secrets** (`generate: true`) of a git worktree are the main checkout's, and a Workler clone reads the source's (never writing there) before it generates its own, so a copied database keeps working with its password.

**Every volume on this machine.** `portler volumes --all` lists every Portler volume with its project and folder (also when the folder is gone), size, and whether a running container, a stopped one or nothing uses it. It works from any folder and deletes nothing; see [`volumes --all`](/reference/cli/volumes#volumes-all).

**Removed checkouts.** `portler volumes` in the main checkout also lists the volumes of its linked checkouts, with each one's checkout, and marks a checkout that no longer exists as *gone*. `portler volumes prune` lists the volumes of gone checkouts, and `portler volumes prune --yes` deletes them. Once three or more removed checkouts still have volumes, an `up` that copies volumes for a new checkout says so; see [Pruning volumes of removed checkouts](#pruning-volumes-of-removed-checkouts).

With `share`, two databases on one data directory would corrupt it, so `up` refuses to mount a volume that a running container of another checkout or tool uses. It checks before it takes ports or runs setup, names the checkout that uses the volume and prints the commands that free it. Two checkouts that start on the same volume set at the same moment take turns, so only one of them gets the volume. `restart` checks this too, before it stops anything. A worktree's volumes are then the main checkout's, so `portler volumes remove` refuses to delete them from a worktree, even with `--force`, and prints the command to run in the main checkout instead.

Worktrees of a main checkout made with `git init --separate-git-dir` count as separate checkouts, because git's files do not say where that checkout is. Under `--prod` and in `compose render` and `k8s render`, nothing of this applies: a worktree with `portler.yml` at its root uses the main checkout's volume names, and any other checkout its own, as before.

## Listing volumes

```bash
portler volumes
```

Lists this project's volumes with their volume set, declaring services, size, the containers using them, and their checkout. In a checkout that linked checkouts were made from, it also lists their volumes, and marks a checkout that no longer exists as *gone*.

## Forking a volume

```bash
portler volumes fork <volume> <new-set>
```

Clones a volume's data into a `<volume>--<new-set>` variant:

```bash
portler volumes fork postgres-data migration
```

The copy runs `cp -a` inside a throwaway `alpine:3` container (through your [registry mirror](/guide/mirrors#docker-images), if an image rule names one), so the original is untouched. Copying the files of a running database can give a broken copy, so a volume that a running container mounts is refused: stop it first (`portler down postgres`), or pass `--force` to copy anyway. `<volume>` can be the short name from portler.yml, a `name--set` variant, or the full Docker volume name. Both the source and the newly-created target must carry this project's ownership label; a name match alone never authorizes reading, overwriting, or rollback-removing volume data. The target also gets a random `portler.fork-attempt` label: when two forks into the same new set race, only the one that created the target copies into it, the other stops with "another fork created target volume … at the same time", and a failed copy only removes a target its own attempt created.

## Volume sets

```bash
portler up --volume-set <name>
```

Runs the stack against the `--<name>` variants of **all** `@` volumes. Without `--volume-set` it runs on the **base set**, the volumes without a `--<name>` part (`-` in the SET column of `portler volumes`). `base` is not a way to name it: `--volume-set base` is a set of its own, and `up` says so when it would create it next to the base set. `PORTLER_VOLUME_SET=<name>` works as an environment fallback, which is handy as a per-worktree default (e.g. via direnv). Volume set names may contain `a-z0-9_.-` but not `--`, and are up to 40 characters long.

`portler restart` comes back on the set a service was started with (it records it), unless you give it another one with `--volume-set`.

[Setup](/guide/setup-and-production) receipts are kept per volume set, so a migration step that ran against one set's database runs again the first time you start another set, such as a fresh empty one. The same happens when `up` creates a volume again after `portler volumes remove`: an empty volume makes every setup step of its set run again.

Starting with a set that was never forked creates a fresh **empty** variant. When the base volume or other sets already exist for that volume — usually a sign of a typo — `up` prints a warning first (with a did-you-mean suggestion) but still proceeds; fork an existing volume instead if you wanted its data.

### A second dataset in one checkout

Volume sets give one checkout several datasets, for example to try a destructive migration and keep the original:

```bash
portler down
portler volumes fork-set migration        # every volume of the base set, at one point in time
portler up -d --volume-set migration
# … try the migration; to throw it away:
portler down
portler volumes remove-set migration --yes
```

[`fork-set`](/reference/cli/volumes#volumes-fork-set-new-set) copies every volume of the active set (all or none); [`fork`](#forking-a-volume) copies one. [`remove-set`](/reference/cli/volumes#volumes-remove-set-set-yes) deletes a whole set again, never the base set.

A linked checkout does not need this: it gets its own copy anyway (see [Git worktrees and clones](#git-worktrees-and-clones)).

## Removing volumes

```bash
portler volumes remove <volume> [--force]
```

Removes a project volume. Portler requires its project ownership label and refuses while a running container mounts it. `--force` bypasses only the in-use check—it never authorizes deletion of an unlabelled or foreign volume. In a linked git worktree with `worktrees.volumes: share` it refuses, because the volumes are the main checkout's; run it there.

`portler volumes remove-set <set> --yes` removes every volume of one set this way, refusing the whole set while a container uses any of them.

## Pruning volumes of removed checkouts

```bash
portler volumes prune [--yes]
```

Lists the volumes Portler made for linked checkouts of this repository whose folder no longer exists (and, for a git worktree, that git no longer lists either). With `--yes` it deletes them. It only touches a volume labelled as made for that checkout from this one, named for it, and unused; it checks the labels again right before deleting. A volume a container still uses is skipped, with the `docker stop` command for that container. A folder that is only missing (git still lists the worktree, or it may be on a disk that is not mounted: the nearest folder that still exists is empty, or is where a disk would be mounted, such as `/Volumes`, `/mnt` or `/media/<user>`) does not count as gone.

Older Portler versions could leave a managed-name volume unlabelled. Inspect such a legacy volume yourself with `docker volume inspect <name>`; after confirming its data is disposable, remove it manually with `docker volume rm <name>`. Portler deliberately provides no ownership bypass.

## Requirements

All volume commands need the Docker daemon; when it is not running they fail with a clear error.
