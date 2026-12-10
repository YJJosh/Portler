# portler volumes

Manage this project's Portler-managed Docker volumes. See the [Volumes guide](/guide/volumes) for concepts and [git worktrees and clones](/guide/volumes#git-worktrees-and-clones).

```bash
portler volumes [list] [--prod] [--json] [--volume-set <name>]
portler volumes fork <volume> <new-set> [--force] [--prod] [--volume-set <name>]
portler volumes remove <volume> [--force] [--prod] [--volume-set <name>]
portler volumes prune [--yes]
```

`ls` and `rm` work as short forms of `list` and `remove`. `--volume-set <name>` (or `PORTLER_VOLUME_SET`) picks the active [volume set](/guide/volumes): `list` names it, and a short `<volume>` name means that set's variant.

All volume commands need the Docker daemon; when it is not running they fail with a clear error. With `--prod` they work on the production volumes of a project that sets `name:` (`portler-<name>--<volume>`, listed by their owner label); see [Stable identity on a server](/guide/setup-and-production#stable-identity-on-a-server).

## `volumes` / `volumes list`

Lists this project's volumes with their volume set, declaring services, size, the containers using them, and their checkout. In a checkout that [linked checkouts](/guide/volumes#git-worktrees-and-clones) were made from (and in those checkouts, for their siblings), it also lists their volumes, marking a checkout whose folder is gone (`gone`) or only missing while git still lists the worktree.

`--json` prints the same as JSON for other tools: `prefix` (the Docker name prefix), `owner` (the `portler.project` label value a tool must put on volumes it creates for this project, so Portler mounts them), the active `volumeSet`, and one entry per volume (`name`, `fullName`, `volumeSet`, `services`, `exists`, `size`, `usedBy`). `source` is the checkout this one was made from (or `null`), and `checkouts` lists the linked checkouts' volumes (`name`, `fullName`, `volumeSet`, `checkout`, `status`: `exists`, `missing` or `gone`, `usedBy`).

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

Run the stack against the fork with `portler up --volume-set migration`. A fork made with `--prod` (or `--file`) lives in that scope, so run `up` with the same flags: `portler up --prod --volume-set migration`. Without them `up` would mount the development variant instead. The command Portler prints after the fork already includes them.

## `volumes remove <volume> [--force]`

Removes a project volume. This destroys its data for good, so Portler refuses when:

- a running container mounts the volume, or
- the volume is not labelled `portler.project=<project>`, meaning Portler cannot confirm it created it, or
- this is a linked git worktree with `worktrees.volumes: share` (in development): its volumes are the main checkout's, which it shares with every other worktree. The error prints the command to run in the main checkout (or, when there is no `portler.yml` there, how to check and delete it with `docker`).

`--force` overrides **only** the in-use protection; ownership and the worktree check are never bypassed. An older Portler may have let `docker run -v` create a legitimately expected but unlabelled volume. Portler will not delete that legacy volume: inspect it explicitly with `docker volume inspect <name>`, confirm its data is disposable, then remove it manually with `docker volume rm <name>`.

## `volumes prune [--yes]`

Lists the volumes Portler made for [linked checkouts](/guide/volumes#git-worktrees-and-clones) of this repository whose folder no longer exists, and for a git worktree that git no longer lists either. `--yes` deletes them.

- Only volumes labelled as made for that checkout from this repository (`portler.source`), with the name Portler gives that checkout's volumes. Never this checkout's own volumes, the main checkout's, or anything else.
- A volume a running container uses is skipped; the output gives the `docker stop` command for that container.
- Right before deleting, it checks the labels and that nothing uses the volume again.
- A folder that is missing while git still lists the worktree does not count; run `git worktree prune` first if the worktree is really gone. Neither does one that may be on a disk that is not mounted: the nearest folder that still exists is empty, or is where a disk would be mounted (`/Volumes`, `/mnt`, `/media/<user>`, `/run/media/<user>`) or above it.
- Development only; it does not take `--prod`.

