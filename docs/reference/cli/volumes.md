# portler volumes

Manage this project's Portler-managed Docker volumes. See the [Volumes guide](/guide/volumes) for concepts and [git worktrees and clones](/guide/volumes#git-worktrees-and-clones).

```bash
portler volumes [list] [--prod] [--json] [--volume-set <name>]
portler volumes [list] --all [--json]
portler volumes fork <volume> <new-set> [--force] [--prod] [--volume-set <name>]
portler volumes fork-set <new-set> [--prod] [--volume-set <from>]
portler volumes remove <volume> [--force] [--prod] [--volume-set <name>]
portler volumes remove-set <set> [--yes] [--prod]
portler volumes prune [--yes]
```

`ls` and `rm` work as short forms of `list` and `remove`. `--volume-set <name>` (or `PORTLER_VOLUME_SET`) picks the active [volume set](/guide/volumes): `list` names it, and a short `<volume>` name means that set's variant.

All volume commands need the Docker daemon; when it is not running they fail with a clear error. With `--prod` they work on the production volumes of a project that sets `name:` (`portler-<name>--<volume>`, listed by their owner label); see [Stable identity on a server](/guide/setup-and-production#stable-identity-on-a-server).

## `volumes` / `volumes list`

Lists this project's volumes with their volume set, declaring services, size, the containers using them, and their checkout. In a checkout that [linked checkouts](/guide/volumes#git-worktrees-and-clones) were made from (and in those checkouts, for their siblings), it also lists their volumes, marking a checkout whose folder is gone (`gone`) or only missing while git still lists the worktree.

`--json` prints the same as JSON for other tools: `prefix` (the volume name prefix), `owner` (the `portler.project` label value a tool must put on volumes it creates for this project, so Portler mounts them), the active `volumeSet`, and one entry per volume (`name`, `fullName`, `volumeSet`, `services`, `exists`, `size`, `usedBy`). `source` is the checkout this one was made from (or `null`), and `checkouts` lists the linked checkouts' volumes (`name`, `fullName`, `volumeSet`, `checkout`, `status`: `exists`, `missing` or `gone`, `usedBy`).

## `volumes --all`

`portler volumes --all` (or `-a`, also `volumes list --all`) lists every Portler volume on this machine, from any folder: every Docker volume whose name starts with `portler-`. It reads only, and takes no `--prod`, `--volume-set` or `--file`.

For each volume it shows its project (its folder's name, as `ps --all` calls it, or `(name: <name>)` for a production volume, whose label holds only the `name:`) and owner (the `portler.project` label: the folder, also when it is gone, or a production `name:`), its volume set, its size, and what uses it: a running container (`running`), only stopped ones (`stopped`), or nothing (`none`). Every Docker call has a deadline of 15 seconds. When Docker does not answer, it says so and exits 3; when only some lookups fail, it lists what it found, warns, and exits 3.

```text
$ portler volumes -a
PROJECT       VOLUME         SET   SIZE     USE      USED BY                  OWNER
------------  -------------  ----  -------  -------  -----------------------  ---------------------------
proj          cache-data     -     89B      none     -                        ~/.cache/proj (gone)
cloudler      postgres-data  -     51.44MB  none     -                        ~/code/cloudler
shop          pgdata         demo  40.79MB  running  portler-shop-1f6x0wc-db  ~/code/shop
(name: site)  website        -     1.393kB  none     -                        site (production name)
```

`--json` prints `{"engine": {"name", "reachable", "error"}, "volumes": [...], "problems": [...]}`. Each volume has `fullName`, `name` (the `portler.volume` label, or `null`), `volumeSet` (or `null`), `owner` (the `portler.project` label value, or `null` without one), `ownerKind` (`folder`, `name` for a production `name:`, `unknown` when its labels could not be read, or `null` without a label), `ownerFolder` (`present`, `gone` or `unknown` for a folder, else `null`), `source` (the checkout a [linked checkout](/guide/volumes#git-worktrees-and-clones)'s volume was copied from, or `null`), `checkout` (which project the owner folder is a checkout of, as in [`ps --all --json`](/reference/cli/ps#all-projects-ps-all), or `null` without an owner folder or when a gone one is not known), `size` (or `null`), `use` (`running`, `stopped`, `none`, or `unknown` when its containers could not be listed) and `users`: one `{"container", "state", "project", "service"}` per container that mounts it, stopped ones too. In a [worktree that shares volumes](/guide/volumes#git-worktrees-and-clones), the owner is the main checkout; `users[].project` names the checkout each container belongs to.

## `volumes fork <volume> <new-set>`

Clones a volume's data into a `<volume>--<new-set>` variant:

```bash
portler volumes fork postgres-data migration
```

- The copy runs `cp -a` inside a throwaway `alpine:3` container; the original is untouched.
- `<volume>` can be the short name from portler.yml (`postgres-data`), a `name--set` variant (`postgres-data--migration`), or the full Docker volume name.
- Set names may contain `a-z0-9_.-` but not `--`, and are up to 40 characters long.
- A volume that a running container mounts is refused, since copying files under a running database can give a broken copy. Stop the container first (`portler down db`); `--force` copies anyway, with a warning. When Docker cannot say which containers use the volume (`docker ps` fails), the fork is refused too: no answer is not proof that nothing uses it. `remove` refuses in that case the same way; the `volumes` list just shows no users.
- The target must not exist yet. If two forks into the same target race, only the one that created it copies; the other fails with "another fork created target volume … at the same time" rather than mixing two datasets.
- In a git worktree that was moved without `git worktree repair`, `fork` and `fork-set` refuse, as `up` does, until `git -C <worktree> worktree repair` ran ([moved worktrees](/guide/volumes#git-worktrees-and-clones)).

Run the stack against the fork with `portler up --volume-set migration`. A fork made with `--prod` (or `--file`) lives in that scope, so run `up` with the same flags: `portler up --prod --volume-set migration`. Without them `up` would mount the development variant instead. The command Portler prints after the fork already includes them.

## `volumes fork-set <new-set>`

Copies every volume of the active [volume set](/guide/volumes#volume-sets) into the new set `<new-set>` in one go: the base set without `--volume-set`, or the set `--volume-set <from>` (or `PORTLER_VOLUME_SET`) names. Its first line says which set it copies from.

```bash
portler down                                   # stop what uses the set first
portler volumes fork-set migration             # the base set -> migration
portler volumes fork-set issue-12 --volume-set baseline
portler up -d --volume-set migration
```

- It copies the volumes of that set this project owns (labelled `portler.project=<project>`), also ones portler.yml no longer declares. A declared volume the set does not have starts empty in the new set, as it says. A volume of the set another owner labelled is not copied; a declared one refuses the fork, as the new set would miss its data.
- All or none: the copies run one after another, and when one fails or `Ctrl+C` stops it, the ones this run made are removed again (by their `portler.fork-attempt` label). If Portler is killed outright, the copy records in `~/.portler/copies/` make `up` and a later `fork-set` refuse the half-copied set; remove it with `remove-set`, which drops those records too, and fork again.
- It refuses when a running container mounts a volume of the set (copying a running database can give a broken copy; there is no `--force`), when the new set already has volumes, when the set has no volumes of this project, and when a volume holds only part of a linked checkout's copy from its source (run `portler up` there once, which copies it again).
- While it copies, it holds the volume locks of both sets, so no `up` of any checkout starts a container on them meanwhile.
- `--prod` works on the production volumes of a project that sets `name:`, as for `fork`. The `up` command it prints repeats `--file` and `--prod`.
- Setup steps run again on the new set: setup receipts an earlier set of that name left are dropped (`remove-set` drops them too).

## `volumes remove <volume> [--force]`

Removes a project volume. This destroys its data for good, so Portler refuses when:

- a running container mounts the volume, or
- the volume is not labelled `portler.project=<project>`, meaning Portler cannot confirm it created it, or
- this is a linked git worktree with `worktrees.volumes: share` (in development): its volumes are the main checkout's, which it shares with every other worktree. The error prints the command to run in the main checkout (or, when there is no `portler.yml` there, how to check and delete it with `docker`).

`--force` skips **only** Portler's own in-use check; ownership and the worktree check are never bypassed. Docker itself still refuses to delete a volume that a container mounts, so stop and remove that container first (`portler down`). An older Portler may have let `docker run -v` create a legitimately expected but unlabelled volume. Portler will not delete that legacy volume: inspect it explicitly with `docker volume inspect <name>`, confirm its data is disposable, then remove it manually with `docker volume rm <name>`.

## `volumes remove-set <set> [--yes]`

Deletes every volume of the volume set `<set>` that this project owns, with its data. The set is always named on the command line, never taken from `--volume-set` or `PORTLER_VOLUME_SET`, so it cannot remove the base set.

```bash
portler volumes remove-set migration          # lists what would go, removes nothing, exits 1
portler volumes remove-set migration --yes    # deletes them
```

- Without `--yes` it lists the volumes, says nothing was removed and exits 1, so `remove-set x && …` does not go on as if they were gone.
- It refuses the whole set while any container, running or stopped, uses a volume of it (`docker volume rm` refuses both): stop those services first (`portler down`). A `portler-copy-…` container is a copy a killed Portler left; wait until it has ended.
- It deletes only volumes labelled `portler.project=<project>`; it lists the others and leaves them. Right before each `docker volume rm` it checks the label and that no container uses the volume again, under the set's volume lock.
- In a linked git worktree with `worktrees.volumes: share` it refuses, as `remove` does, and prints the command to run in the main checkout.

## `volumes prune [--yes]`

Lists the volumes Portler made for [linked checkouts](/guide/volumes#git-worktrees-and-clones) of this repository whose folder no longer exists, and for a git worktree that git no longer lists either. `--yes` deletes them.

- Only volumes labelled as made for that checkout from this repository (`portler.source`), with the name Portler gives that checkout's volumes. Never this checkout's own volumes, the main checkout's, or anything else.
- A volume a running container uses is skipped; the output gives the `docker stop` command for that container.
- Right before deleting, it checks the labels and that nothing uses the volume again.
- A folder that is missing while git still lists the worktree does not count; run `git worktree prune` first if the worktree is really gone. Neither does one that may be on a disk that is not mounted: the nearest folder that still exists is empty, or is where a disk would be mounted (`/Volumes`, `/mnt`, `/media/<user>`, `/run/media/<user>`) or above it.
- `prune --yes` exits 1 when it left a volume alone: one that changed or came into use since it was listed, or one Docker could not remove.
- Development only; it does not take `--prod` (exit 1).

