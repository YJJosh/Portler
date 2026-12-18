# portler update

Update Portler to the newest release.

```bash
portler update [--check [--json] | --force]
```

| Flag | Meaning |
| --- | --- |
| `--check` | Only say whether a newer release exists |
| `--json` | With `--check`: print the answer as JSON |
| `--force` | Reinstall when this version is the latest, for example to repair a damaged binary. It never installs an older version |

`--check` and `--force` do not go together.

What it does depends on how Portler was [installed](/guide/install):

| Install | `portler update` when there is a newer release | Command it names |
| --- | --- | --- |
| Standalone binary | Downloads the newest release and replaces the binary | `portler update` |
| npm, installed globally | Prints the command to run and exits 1 | `npm install -g portler@latest` |
| A project dependency, or a pnpm, Yarn or Bun global install | Prints the command to run and exits 1 | `npm install portler@latest` in the project, or your package manager's global update |
| `npx` | Prints the command to run and exits 1 | `npx portler@latest` |
| Source checkout | Prints the command to run and exits 1 | `git pull` (`git pull && npm run build` when it runs the build in `dist/`) |

When Portler is up to date, `update` prints `portler <version> is up to date` and exits 0. The standalone binary and a source checkout look up the newest version on the GitHub releases page; npm installs ask the npm registry, which gets a version a few minutes after GitHub does.

The standalone binary updates itself the way the [install script](/guide/install#standalone-binary) installs it:

1. It reads the newest version from where the `/latest` link of the [releases page](https://github.com/YJJosh/Portler/releases) redirects to (`…/releases/tag/v0.7.0`). A mirror in `PORTLER_RELEASES_URL` must answer `<mirror>/latest` the same way, over `https` (plain `http` only to `localhost`); the install script only needs its `latest/download/` files.
2. It downloads `portler-<os>-<cpu>.tar.gz` and `SHA256SUMS` of that release, checks the archive against its checksum, and prints `Verified sha256 <hex>`.
3. It runs the new binary once with `--version`, which must print the release's version.
4. It renames the new binary over the old one. Until then, the old binary stays as it was, also when you press Ctrl-C. Services that are already running keep the old version until they restart.

It stages the download in a `.portler-update-*` folder next to the binary. Before it stages, it deletes such folders there that are more than an hour old, which an update killed outright leaves behind.

Behind a proxy or a mirror, `update` reads the proxy, the company CA and the mirror rules like every other download; see [Proxies and mirrors](/guide/mirrors).

`SHA256SUMS` comes from the same place as the archive, so it catches a broken download, not a replaced file; see [Manual download](/guide/install#manual-download) to check where a release was built.

`update` refuses to replace a binary:

- in a folder a package manager owns (`/nix/store`, Homebrew). Update it with that package manager.
- that belongs to root, in a folder that belongs to root. Run `sudo portler update`.
- that belongs to another user, in a folder that is not yours. Run `portler update` as that user. In your own folder, `update` replaces it, even when it belongs to root.
- as root, when the binary or its folder belongs to another user, so `sudo` cannot leave a root-owned file in your folder. Run `portler update` as that user, without `sudo`.
- in a folder you cannot write to. Fix the folder's permissions, or use the install script with `PORTLER_INSTALL_DIR` to install into another folder.

When the [admin policy](/guide/admin-policy) sets `updates.self_update: false`, `update` prints the policy's `message` (or that the policy turns it off) and exits 1, and the notice names that message instead of the command. `update --check` still works. A policy newer than this Portler stops most commands but not `update`; see [A policy newer than Portler](/guide/admin-policy#a-policy-newer-than-portler).

`update` installs only a newer version (with `--force`, also the same one), never an older one. To install a specific version, use the install script with `PORTLER_VERSION`.

## With the interactive app

When the [interactive app](/guide/interactive) is installed for the version you run, `update` gets the one of the new release too. Both are downloaded and checked before anything is replaced: the new app file goes into a folder of its own, then the binary is renamed into place, then the old app file is deleted. When one part fails, the old binary and the old app stay and keep working. When the new release has no app, `update` stops; `portler interactive remove` first updates Portler alone. An own mirror (`PORTLER_RELEASES_URL`) must also hold `<url>/download/v<version>/SHA256SUMS` and `portler-interactive.js` next to it, or `update` stops when the app is installed.

A `sudo portler update` does not write into the global folder of another user: it updates the binary only, and `portler -i` then offers the matching app.

## Exit codes and JSON

`update --check` exits `0` both when Portler is up to date and when a newer release exists, and `1` when it could not find out (`could not look up the latest version: …`). With `--json` it prints `{"current": "0.6.0", "latest": "0.7.0", "updateAvailable": true, "install": "binary"}`; `install` is `binary`, `npm`, `project`, `npx` or `source`.

## New release notice

Once a day, `up`, `down`, `restart`, `ps`, `logs`, `setup`, `clean`, `check`, `init` and `volumes` look up the newest release in the background. When there is a newer release, the next one that succeeds prints a line on stderr, at most once a day:

```text
[portler] portler 0.7.0 is available (you have 0.6.0). Run: portler update
```

A global npm install names `npm install -g portler@latest` instead. The lookup never slows down or fails a command: it runs in a separate process that gives up after 5 seconds. Its result is kept in `~/.portler/update-check.json`, one entry per releases page. The command records the day's lookup there before it starts one, so an offline machine tries once a day, and when that file cannot be written there is no notice and no lookup. An npm install asks the npm registry (`PORTLER_NPM_REGISTRY` points it at a mirror), so the notice waits until npm has the new version.

There is no notice, and no lookup:

- after a command that failed;
- when stdout or stderr is not a terminal, so scripts and piped output never see it;
- in commands whose output scripts read or that run something else: `env`, `ports`, `run`, `exec`, `start`, `lock`, `policy`, `update`, `interactive`, `compose render` and `k8s render`;
- with `--json`, and with `--all`;
- in CI (the `CI` variable is set), with `PORTLER_NO_UPDATE_CHECK=1`, or when `NO_UPDATE_NOTIFIER` is set to any value;
- as root, with or without `sudo`;
- when the [admin policy](/guide/admin-policy) sets `updates.check: false`;
- for `npx`, for Portler installed as a dependency in a project's `node_modules` (the project pins its version), and for a source checkout.
