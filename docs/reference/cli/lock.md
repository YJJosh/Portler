# portler lock

Write `portler.lock`, which pins every `runtime` entry to one version and its exact downloads.

```bash
portler lock [--upgrade | --check] [-f, --file <path>]
```

`portler lock` resolves each `runtime` entry of `portler.yml` (top-level and per service) as `up` would, from release lists it reads again, not from the copies kept for a day. For every machine Portler supports (Linux x64 and arm64, with glibc and musl, and macOS x64 and arm64), it then records the release's download URLs and checksums. It downloads no runtime. Commit the file. A `portler.yml` with only a top-level `runtime:` and no services works ([a file without services](/reference/configuration#a-file-without-services)).

```text
  go@1.27  1.27.1  linux-x64, linux-arm64, linux-x64-musl, linux-arm64-musl, darwin-x64, darwin-arm64
  node@24  24.2.0  kept
wrote portler.lock (2 entries)
```

- Entries already in the lock stay as they are (`kept`), unless the locked version does not fit the entry (`node@24` locked to a 22 release), or the lock names another download for this machine than the copy of that version installed here. Then the release lists decide, for the same version: when they agree with the install, the lock was wrong (a hand edit or a merge) and `lock` writes the entry again (`written again`); when they agree with the lock, the install is the odd one out and `lock` keeps the entry and says to remove that folder. New entries are added, and entries `portler.yml` no longer has are dropped.
- `--upgrade` resolves every entry again, for example to move `node@24` to the newest 24 release.
- `--check` writes nothing. It exits `1` when the lock is missing, lacks an entry of `portler.yml`, has one it no longer uses, names a version that does not fit its entry, names another download for the machine it runs on than the copy installed there, or has no download of an entry for that machine, and `0` when it covers them all. Run it in CI.
- A file Portler cannot read as its lock is never overwritten. For broken JSON, fix it, or remove it and run `portler lock` again; for one a newer Portler wrote, update Portler.
- `-f, --file <path>` locks another config file. Its lock sits next to it: `staging.portler.lock` for `staging.yml`.

With `portler.lock` next to `portler.yml`, `up`, `restart`, `run`, `exec` (`x`), `setup`, `start`, the image `up docker` and `up k8s` build, and `check` all use the locked versions. They stop with an error, and never pick another version, when:

- an entry is not in the lock, or the locked version does not fit it (run `portler lock`);
- the lock has no download for this machine;
- the release list names a different URL or checksum for the download, or no longer lists the version. When the lock was edited by hand or in a merge, restore it from git, or remove that entry from it and run `portler lock`, which locks the newest matching release (`--upgrade` would move every entry);
- the installed copy of that version came from a different download. Run `portler lock`: it asks the release which side is wrong and either writes the entry again or says to remove that copy's folder. The copy is shared with other projects, so Portler leaves it as it is.

The lock holds the upstream URLs (`https://nodejs.org/dist/…`), never a mirror's: [mirror rules](/guide/mirrors) still apply when downloading, so the same lock works inside and outside a company network. When a release names a download on a mirror (a forge's API read through a mirror can), or one with a login in its URL, `portler lock` stops instead of writing it. Only `portler lock` writes the file. Other commands only read it.

A [`mise:` entry](/guide/runtimes#any-tool-mise-installs) is locked to its version only, since mise downloads and checks the tool itself. Before installing it, Portler asks mise whether it knows exactly that version, so a lock cannot make mise pick another. A `swift` entry is locked to its version only too: swift.org publishes no checksum, and each install checks the file's signature instead.

A `github:`, `gitlab:` or `forgejo:` entry can only be installed while its release is among the newest 100 (50 on Forgejo) the forge lists; a lock does not change that.

Without `portler.lock`, nothing changes: each entry runs the newest matching release. With `--file staging.yml`, the lock is `staging.portler.lock`.

## The file

```json
{
  "portlerLock": 1,
  "runtimes": {
    "node@24": {
      "version": "24.2.0",
      "downloads": {
        "linux-x64": [
          { "url": "https://nodejs.org/dist/v24.2.0/node-v24.2.0-linux-x64.tar.gz", "algorithm": "sha256", "checksum": "…" }
        ]
      }
    },
    "mise:jq@1.7": { "version": "1.7" }
  }
}
```

A machine is missing from `downloads` when the release has no build for it, or one Portler cannot take: two files fit it equally well, or a file has no checksum. For a build it cannot take, `lock` prints `left out <machine>: <reason>` under the entry; a machine the release has no build for is left out without a line. When the machine `lock` runs on is one of them, it also warns that the entry cannot run here with this lock (an old Erlang release on Linux, say), and `lock --check` fails there.
