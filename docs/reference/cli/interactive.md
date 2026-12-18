# portler interactive

Show, install or remove the [interactive app](/guide/interactive), which `portler -i` opens.

```bash
portler interactive [--json]
portler interactive install
portler interactive remove
```

| Command | What it does |
| --- | --- |
| `portler interactive` | Says whether the app is installed, for which version, and which file it is |
| `portler interactive install` | Downloads the app of this Portler version, about 0.5 MB. It asks nothing. Run it again to repair a damaged file |
| `portler interactive remove` | Deletes the app, for every Portler version. Portler itself stays as it is |

| Flag | Meaning |
| --- | --- |
| `--json` | Print one JSON value instead of text: `portler` (its version), `app` (`addon` for the installed file, `path` for a `portler-interactive` command on `PATH`, or `null`), `file`, and `addonVersions` (the versions with an app file) |

The app is for people at a terminal. Scripts and agents have no use for it.

## Who installs it this way

Only the [standalone binary](/guide/install#standalone-binary). The app is one JavaScript file, which the binary runs with the Node.js it has inside. With an npm install or a source checkout, `install` says what to do instead and exits 1; see [Install](/guide/interactive#install).

## What install does

1. It reads `SHA256SUMS` of the release of this very Portler version. When that release has no app, it says so and stops.
2. It downloads `portler-interactive.js` into a private folder in `~/.portler/interactive/` and checks it against `SHA256SUMS`, as [`portler update`](/reference/cli/update) checks the binary.
3. The file names the Portler version it belongs to. Any other version than this one is refused.
4. It renames the file to `~/.portler/interactive/<version>/app.js`. Until then nothing changed, also when you press Ctrl-C or two installs run at once.

`PORTLER_GLOBAL_DIR` moves the folder. The proxy, company CA, mirror rules and logins apply as for [`portler update`](/guide/mirrors#which-downloads-go-through-it), and so does `PORTLER_RELEASES_URL`.

An own mirror (`PORTLER_RELEASES_URL`) must hold `<url>/download/v<version>/SHA256SUMS` and `portler-interactive.js` next to it. With the app installed, `portler update` stops when the mirror's release has no app.

Without network, `portler interactive install` and the first `portler -i` exit 1 (`the interactive app cannot be installed: could not reach …`) before any question is asked. The lookup times out after 15 seconds.

`install` refuses:

- when the [admin policy](/guide/admin-policy) sets `updates.self_update: false`. It shows the policy's message.
- when `~/.portler/interactive/` is a link, belongs to another user, or others can write to it. `portler -i` does not open an app file there either. Delete the folder and install again.
- as root, when the global folder belongs to another user. Run it as that user, without `sudo`.

`portler update` updates an installed app together with the binary; see [portler update](/reference/cli/update#with-the-interactive-app).

## Exit codes

| Case | Exit code |
| --- | --- |
| `portler interactive` (also when the app is not installed) or `portler interactive remove` | `0` |
| `portler interactive` with a damaged or untrusted app file (error, no status, also with `--json`) | `1` |
| A failed `portler interactive install` (also without network) | `1` |
| Answering no to the install question in `portler -i` | `1` |
| `portler up -i` in a folder without `portler.yml` | `1` |
| A wrong argument, `portler interactive install --json`, or `portler interactive remove --json` | `2` |
| `portler -i` without a terminal, with extra arguments, or with `TERM=dumb` | `2` |
| Ctrl-C at the install question or inside the app | `130` |
