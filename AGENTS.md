# AGENTS.md

Notes for coding agents working on the Portler source. For how to *use*
Portler in another project, see [`skills/portler/SKILL.md`](skills/portler/SKILL.md);
user documentation lives in [`docs/`](docs/).

## Setup and checks

- Node 22.6 or newer and npm (`package-lock.json` is committed). There are no
  runtime dependencies; YAML and `.env` parsing live in `src/parse/`.
- The source is TypeScript that Node runs directly with type stripping.
  Imports use `.ts` extensions, which `tsc` rewrites on build. Only erasable
  syntax works: no `enum`, `namespace` or constructor parameter properties.
- Before opening a PR, run what CI runs. `scripts/check-pr.sh` runs all of it
  in one go, plus the standalone binary for this machine and for Linux (that
  part needs Docker); `--linux` also runs the tests in a Linux container. Keep
  it in step with `.github/workflows/ci.yml`.

  ```sh
  npm run verify       # typecheck (including tests), tests, build, smoke
  npm pack --dry-run   # the files the npm package would contain
  npm run docs:build   # the docs site; dead links fail the build
  ```

- One test file: `node --experimental-strip-types --test test/stop.test.ts`. The
  tests expect `PORTLER_CONTAINER_ENGINE`, `PORTLER_SELINUX_RELABEL` and
  `PORTLER_POLICY_FILE` unset (`npm test` unsets them), and no admin policy
  file on the machine (`portler policy` shows it).
- The standalone binary (Node 24 single executable, pinned in
  `scripts/binary-node.json`): `npm run build:binary` writes
  `dist-bin/portler-<os>-<cpu>.tar.gz` and its SBOM `.cdx.json` for this
  machine (the same commit gives the same bytes), and
  `scripts/smoke-binary.sh <binary> <version>` runs a lifecycle with it (and, with
  `portler-interactive.js` as fourth argument, opens the app). It
  refuses to run where `node` is on `PATH`; on macOS run it under
  `env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin`, for Linux in a
  `debian:13-slim` container. CI does both (`.github/workflows/binaries.yml`).
- `npm run dev -- <args>` runs the CLI from source (Node 23.6+; on Node 22 use
  `node --experimental-strip-types bin/portler.ts`). `npm run dev:link`
  installs the build as `devportler`, leaving an installed `portler` alone.

## The interactive app (`interactive/`)

- `portler -i` and `portler up -i` (`src/cli/interactive.ts`) start the app: the
  standalone binary its add-on file, every other install the
  `portler-interactive` command from `PATH`. The app lives in `interactive/`
  with its own `package.json`, lock and checks (`cd interactive && npm ci && npm
  run verify`, a separate CI job). It is the only place a runtime dependency
  (the `@earendil-works/pi-tui` terminal library) is allowed; Portler never
  imports from it, and neither the npm package nor the binary contains it.
- The add-on (`src/interactive/addon.ts`) is `interactive/` bundled into one
  file, a release asset of its own: `npm run build:interactive` writes
  `dist-bin/portler-interactive.js` (after `npm ci` here and in `interactive/`).
  The binary runs it as `portler __interactive`, with a `require` that gives
  only Node's own modules, so the bundle must load nothing else; the build fails
  when it does. To try it without a release, copy it to
  `<PORTLER_GLOBAL_DIR>/interactive/<version>/app.js`, or serve a releases page
  from localhost with `PORTLER_RELEASES_URL`. Portler refuses a copy that the
  group or others can write: give `interactive/` and `<version>/` mode 700 and
  `app.js` mode 600 (`chmod`), as the install does.
- The app groups checkouts by `checkout.main` of that JSON (`readCheckoutLink`,
  `src/config/checkouts.ts`); it never guesses a project from folder names.
- The app reads `portler ps --all --json` and `portler volumes --all --json` and
  runs plain `portler` commands (`interactive/src/commands.ts`). A new action needs
  a CLI command an agent could run first; the app never passes `--force`.
  `interactive/test/contract.test.ts` runs this checkout's Portler, so a JSON
  change the app cannot read fails there: change both in the same PR.

## Tests

- CI runs on Ubuntu and macOS with Node 22 and 24. Windows is not supported.
- No test needs real Docker or Kubernetes; they use fake `docker` and
  `kubectl` shell scripts.
- Many tests start the CLI from source. `npm test` sets `NODE_COMPILE_CACHE`
  so those starts reuse compiled code instead of stripping the TypeScript
  again, which halves the suite's CPU time on Node 24 and newer. Node 22
  writes the cache but gets no speedup for TypeScript files.
- Tests that touch the port registry or write `pids.json` set
  `PORTLER_GLOBAL_DIR` to a temp directory (in-process: import
  `test/own-global-dir.ts`). New tests must do the same, so they never touch
  `~/.portler`, even when a file runs alone.
- Three zombie-process tests in `pids.test.ts` and `stop.test.ts` only run on
  Linux. On macOS, run them in a container (`--init` reaps orphans, which a
  plain PID 1 does not):

  ```sh
  docker run --rm --init -v "$PWD":/work:ro -w /work node:22 \
    node --experimental-strip-types --test test/pids.test.ts test/stop.test.ts
  ```

- Test files run in parallel and some bind real ports. A rare `EADDRINUSE` or
  readiness timeout is usually two files colliding on a port: rerun that file
  on its own before debugging.
- A test that sets a port range gives its file its own range between 21000
  and 32767: below the ephemeral ports the OS hands out for outgoing
  connections (Linux 32768-60999, macOS 49152-65535), which can take a port
  between Portler's free-port check and the bind, and clear of ports common
  tools use (3000, 5000, 5432, 6379, 8000-9000, 27017). Taken: 21000-27999
  (`grep -rn "port_range\|portRange" test/` lists them); pick the next free one.
- A test server that writes to a socket needs `socket.on('error', ...)`: a
  client that resets the connection otherwise crashes it under load.

## Layout

- `bin/portler.ts`: entry point (`src/cli/entry.ts` also runs the hidden
  `__proxy` and `__share` daemons, and `__reap`, the watcher of a foreground `up`). `src/index.ts`: the public library API.
- The binary has no files next to its code: read package data through
  `src/standalone.ts` (version, presets), and start Portler's own processes
  with `selfCommand` (`src/process/self.ts`), never from `process.argv[1]` or a
  path built from `import.meta.url`. `bin/portler.ts` has no top-level await,
  because the binary bundles it as CommonJS.
- `interactive/`: the `portler-interactive` package (see above).
- `src/cli/`: argument parsing (`args.ts`), help text (`help.ts`), the
  `portler init` sample (`sample.ts`) and one file per command in `commands/`.
- `src/config/`: loading and validating `portler.yml`.
- `src/process/`: spawning, liveness, stopping, Docker ownership.
- `src/ports/`: allocation and the global registry. `src/state/`: `.portler/`
  files and locks.
- `src/env/`, `src/setup/`, `src/readiness/`, `src/proxy/`, `src/k8s/`,
  `src/volumes/`: the features their names say. `src/share/`: `up --share`.

## What belongs in `portler.yml`

`portler.yml` describes how an app runs: its services, commands, ports, env,
setup steps, the tools it needs and the data it keeps. It says nothing about
the place it runs in. The same file must work on a laptop, in a company
network, on any cluster and under Cloudler without being edited.

- Never add a key (or a schema entry) for a server, cluster, network or
  deployment setting: replicas, scaling, shards, CPU and memory, security
  contexts, user ids, storage classes and sizes, namespaces, ingress hosts,
  registries, mirrors, proxies, certificates, base images. An `x-` key is not
  a way around this.
- Test for a new key: would its value differ between a laptop, a staging
  cluster and production, or between two companies? Then it is not the app's.
- Put such a setting where the place is known instead: a flag on the command
  that deploys or renders (`k8s render --pvc-size`, `--namespace`,
  `--ingress-host`), an environment variable, or the user's or machine's
  Portler config. Cloudler keeps its deployment and scaling settings in its
  own UI and state and passes them in that way.
- Where Portler can work a value out by itself, prefer that to a setting.
- `k8s.replicas`, `k8s.volume` and `k8s.env` predate this rule. Do not add
  keys next to them or build on them.
- Refuse what a newer Portler may know (an unknown key, a value outside a
  fixed list, an unknown preset or tool) with `UnknownConfigError`
  (`src/update/hint.ts`): it adds how to update, in the same words everywhere.
  A plain mistake (a wrong type, a missing value) stays an `Error`.
- No example or sample sets `version:`. It is only for a project that breaks
  on a newer Portler; see `docs/reference/configuration.md` ("version").

## Rules that must hold

These describe how the code protects users' processes and data today. The
paths named below are deliberate, but the list is not complete: if you find a
signal or removal it does not cover, assume it is deliberate, read its tests
and history, and raise it in the PR instead of removing it. Call out any new
path in the PR description.

- Signal a process group only with proof that it is ours. Proof is one of:
  - Portler spawned it in this same process and still holds the child:
    signal forwarding and the drain deadline in `runShell`
    (`src/process/shell.ts`), readiness-command timeouts
    (`src/readiness/index.ts`), cancellable startup command trees (kubectl, builds
    and image loads in `src/util/exec.ts`), the port-forward child in
    `src/k8s/forward-supervisor.ts`, the `kubectl logs -f` children a
    foreground `up k8s` holds (`followPodLogs` in `src/k8s/kubectl.ts`), the
    service children a foreground `up` holds once `pids.json` no longer records
    them (`stopOwnChildren` in `src/process/supervise.ts`; as `provenOurs`, a
    group signalled while its leader was unreaped is followed after it exits).
    The `portler-interactive` child that `portler -i` holds gets the SIGTERM
    or SIGHUP Portler receives (`runInteractive` in `src/cli/interactive.ts`);
    only that child, never its group.
  - For a recorded service, the leader's start token matches now (`maySignal`
    in `src/process/identity.ts`), or matched earlier in the same stop while
    the group stayed alive, so `down` can still stop children after the leader
    exits (`provenOurs` in `signalDecision`, `src/process/stop.ts`). The
    rollback of a failed startup also counts a group whose leader it spawned
    and whose group it found alive at every check (each 50 ms) since that leader
    exited, for the same pid and start identity (`startedHere` in `src/process/stop.ts`, the
    group watch in `startPhase`, `src/cli/commands/up.ts`). Its limit: a group
    id emptied and reused within one 50 ms gap would go unseen.
    The same check runs on the copy of a project's `pids.json` in
    `~/.portler/runs/` (`src/process/pids.ts`), a second record of what it
    started: `clean --global` stops a project whose folder is gone by it
    (`src/cli/gone-projects.ts`). It is written next to `pids.json` under the
    project lock, not under the registry lock.
    Under `up --share` the recorded leader is the share wrapper
    (`src/share/daemon.ts`), which runs the service shell as its child in the
    same group and only signals itself, to end with the shell's signal.

  When in doubt, treat it as not ours and still running. Only `down --force`
  and `clean --force` (both through the `force` option of `stopServices`)
  signal an unverifiable process, and never one whose pid was provably reused.
- Docker: only remove existing containers, networks and volumes labelled as
  this project's (`src/process/ownership.ts`), a container only when its
  service label also names the service being started or stopped
  (`src/process/docker.ts`, `removeOwnedContainer`), and re-check ownership
  right before the call. Volumes the user configures as plain names or bind mounts
  are mounted as given, with no label check, and never removed. Removing
  something owned can remove unlabelled things with it, on purpose: a
  container's own anonymous volumes
  (`docker rm -f -v`, so an image `VOLUME` does not leak;
  `test/ownership.test.ts`) and the short-lived `--rm` copy container that
  `volumes fork` starts (`forkVolume` in `src/volumes/manager.ts`).
- Kubernetes: ownership is decided per namespace (`namespaceOwnership` in
  `src/k8s/kubectl.ts`). `ensureNamespace` creates it with `kubectl create`,
  never `apply`, and refuses a namespace that is not this project's. Inside an
  owned namespace, `up k8s` applies its manifests and takes over same-named
  objects. Deletes select by the project's labels (`deleteSelector`), except a
  full `down k8s --volumes`, which deletes the whole namespace and everything
  in it (`deleteK8sResources`).
- `down` never deletes named volumes. Only `portler volumes remove` deletes
  existing ones, and only those this project owns, `portler volumes remove-set
  <set> --yes`, only the volumes of that named set (never the base set) this
  project owns, none while any of them is in use, each re-checked right before
  under the set's volume lock (`removeVolumeSet` in `src/volumes/sets.ts`),
  and `portler volumes prune
  --yes`, only volumes labelled as made for a linked checkout of this one whose
  folder is gone, named for that checkout, unused, re-checked right before
  (`pruneCheckoutVolumes` in `src/volumes/checkouts.ts`). The one other
  deletion is a copy (`volumes fork`, or a linked checkout's first `up`)
  rolling back the target it just created when the copy fails, again only
  while it is still ours (`copyIntoNewVolume` in `src/volumes/manager.ts`),
  or a failed batch of a linked checkout's copies or of `volumes fork-set`
  removing the targets it finished (proven by their attempt labels;
  `forkVolumeSet` in `src/volumes/sets.ts`), or removing on a later `up` a
  target an interrupted copy left, proven by the attempt id recorded in
  `~/.portler/copies/` (`src/volumes/seed.ts`).
- A folder counts as a linked checkout of another one (its data copied, its
  secrets read, `share` mode) only when that other side names it: git's
  `worktrees/<name>/gitdir` (inside its common dir) points back, or the source
  confirms the clone as Workler does: it sits in the source's `.workspaces/`
  or `.worktrees/`, the source's config lists it as a `workler-workspace`, or
  it is a project group's member (`resolveLinkedCheckout`,
  `src/config/volumes.ts`). The release volume root asks for the back-pointer
  wherever anything is at the main checkout's path on this machine.
- A linked checkout's first `up` pauses (`docker pause`) the containers that
  use the source volume while it copies it, only Portler's containers of a
  checkout of the same repository, and always unpauses them. A record in
  `~/.portler/paused/` (by container ID) lets a later command unpause one
  whose copier died (`src/volumes/pause.ts`). While it copies, SIGINT,
  SIGTERM and SIGHUP `docker kill` the copy container it started, named by its
  attempt (`copyIntoNewVolume`), before it unpauses. The source's data is
  only read.
- Never follow a link in `.portler/`, and never use a global folder as a
  project's `.portler/` (a project in the home folder): every command that uses
  it refuses both up front (`assertUsablePortlerDir` in `src/state/index.ts`,
  called from `src/cli/index.ts`; `init` checks the global folder too). Name a
  path in `.portler/` only with `projectStatePath` and one in the global folder
  only with `globalStatePath`: their lists are how `clean` knows what to remove
  (and nothing else), and how a `.portler/` holding global files is told apart.
- Change `.portler/` state and the registry only under the existing locks
  (`src/state/lock.ts`, `src/ports/lock.ts`).

## Comments

- Default: no comment. Clear names come first.
- Comment only what the code can't say: why, a hidden limit, a security reason,
  a fact about an outside system (OS, Docker, k8s, git, a protocol). Name the system.
- Never repeat the name, type or the next line.
- Present tense only. No history ("used to", "previously", "now"). That goes in the commit.
- No review or change notes: no `REVIEW:`, "moved", "reverted", "verified with".
- 1–2 lines; max 2, except a module header (max ~4). A longer explanation that
  is the only record of a design goes in docs/, with a 1-line pointer.
- JSDoc only for the contract: defaults, errors, units, side effects. No JSDoc
  on internal helpers whose name and signature say enough.
- Tests: the test name says what is checked. Comment only unusual setup or timing.
- TODO only for a real, current limit, and say what blocks it.
- When you change code, fix or delete comments that are now wrong.
- Never touch directives, shebangs, `"use client"`, or text inside strings.
- Comments at the paths in 'Rules that must hold' are part of those rules:
  shorten them, don't drop them. They may run past 2 lines.

## Keep docs in sync

A change to a command, flag or config key also updates:

- `src/cli/help.ts` and `docs/reference/cli/<command>.md`;
- for a new or renamed command, also the table in `docs/reference/cli/index.md`
  and the sidebar list in `docs/.vitepress/config.mts` (the docs build does not
  catch these);
- `docs/reference/configuration.md` for config keys;
- `skills/portler/SKILL.md` if it changes how an agent should use Portler.

The GIF in the README and on the docs home page is a recording of the published
Portler: `scripts/demo/record.sh` makes `docs/public/demo.gif` again (needs
Docker). Look at its frames before you commit it.

The `portler.yml` format may still change in breaking ways before 1.0. Call
out any breaking change in the PR description so it reaches the release notes.

## Releases

- The docs site deploys automatically when a release is published, and a
  maintainer can also run **deploy docs** by hand. The skill installs from
  `main`.
- A maintainer runs the GitHub Actions in order: **1. Prepare version PR**
  opens the version bump, then after it is merged **prepare release** tags
  `main` and drafts the notes, and publishing that draft runs **npm publish**
  and **deploy docs**. **prepare release** builds and smoke-tests the four
  binaries before it tags, and creates the draft with them, their SBOMs,
  `portler-interactive.js`, `install.sh` and `SHA256SUMS`; **npm publish**
  checks those files against their build
  provenance (`scripts/verify-release-assets.sh`) before it publishes.
  Feature PRs don't change the version in `package.json`.
- `test/workflows.test.ts` holds the rules for these workflows: actions pinned
  to a commit SHA, no dependency cache, and no write permission or OIDC token
  in a job that runs code from npm packages (`npm ci`, tests, builds).
