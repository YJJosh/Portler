# portler update

Update Portler to the newest release.

```bash
portler update           # install the newest release
portler update --check   # only say whether there is one
```

What it does depends on how Portler was [installed](/guide/install):

| Install | `portler update` |
| --- | --- |
| Standalone binary | Downloads the newest release and replaces the binary |
| npm package | Prints the npm command to run, `npm install -g portler@latest`, and exits 1 |
| Source checkout | Prints that you update it with `git pull` |

The standalone binary updates itself the way the [install script](/guide/install#standalone-binary) installs it:

1. It reads the newest version from the `/latest` link of the [releases page](https://github.com/YJJosh/Portler/releases), or of the mirror in `PORTLER_RELEASES_URL`.
2. It downloads `portler-<os>-<cpu>.tar.gz` and `SHA256SUMS` of that release, and checks the archive against its checksum.
3. It runs the new binary once with `--version`, which must print the release's version.
4. It renames the new binary over the old one. Until then, the old binary stays as it was. Services that are already running keep the old version until they restart.

`SHA256SUMS` comes from the same place as the archive, so it catches a broken download, not a replaced file; see [Manual download](/guide/install#manual-download) to check where a release was built.

`update` refuses to replace a binary:

- in a folder a package manager owns (`/nix/store`, Homebrew). Update it with that package manager.
- that belongs to root. Run `sudo portler update`.
- in a folder you cannot write to. Fix the folder's permissions, or use the install script with `PORTLER_INSTALL_DIR` to install into another folder.

`update` installs only a newer version, never an older one. To install a specific version, use the install script with `PORTLER_VERSION`.

`update --check` exits `0` both when Portler is up to date and when a newer release exists, and `1` when it could not find out.

## New release notice

Once a day, `up`, `down`, `restart`, `ps`, `logs`, `setup`, `clean`, `check`, `init` and `volumes` look up the newest release in the background. The next time one of them finishes, Portler prints a line on stderr when there is a newer release:

```text
[portler] portler 0.7.0 is available (you have 0.6.0). Run: portler update
```

The lookup never slows down or fails a command. Its result is kept in `~/.portler/update-check.json`. An npm install asks the npm registry, so the notice waits until npm has the new version.

There is no notice:

- when stdout or stderr is not a terminal, so scripts and piped output never see it;
- in commands whose output scripts read: `env`, `ports`, `run`, `start`, `compose render`, `k8s render` and `volumes --json`;
- in CI (the `CI` variable is set), or with `PORTLER_NO_UPDATE_CHECK=1`;
- when Portler runs from a source checkout.
