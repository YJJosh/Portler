# portler lock

Write `portler.lock`, which pins every `runtime` entry to one version and its exact downloads.

```bash
portler lock [--upgrade | --check]
```

`portler lock` resolves each `runtime` entry of `portler.yml` (top-level and per service) as `up` would. For every machine Portler supports (Linux x64 and arm64, with glibc and musl, and macOS x64 and arm64), it then records the release's download URLs and checksums. It downloads no runtime. Commit the file.

```text
  go@1.27  1.27.1  linux-x64, linux-arm64, linux-x64-musl, linux-arm64-musl, darwin-x64, darwin-arm64
  node@24  24.2.0  kept
wrote portler.lock (2 entries)
```

- Entries already in the lock stay as they are (`kept`). New entries are added, and entries `portler.yml` no longer has are dropped.
- `--upgrade` resolves every entry again, for example to move `node@24` to the newest 24 release.
- `--check` writes nothing. It exits `1` when the lock is missing, lacks an entry of `portler.yml` or has one it no longer uses, and `0` when it covers them all. Run it in CI.

With `portler.lock` next to `portler.yml`, `up`, `run`, `setup`, `start`, the image `up docker` and `up k8s` build, and `check` all use the locked versions. They stop with an error, and never pick another version, when:

- an entry is not in the lock (run `portler lock`);
- the lock has no download for this machine;
- the release list names a different URL or checksum for the download;
- the installed copy of that version came from a different download. It is shared with other projects, so it is left as it is.

The lock holds the upstream URLs (`https://nodejs.org/dist/…`), never a mirror's: [mirror rules](/guide/mirrors) still apply when downloading, so the same lock works inside and outside a company network. Only `portler lock` writes the file. Other commands only read it.

A [`mise:` entry](/guide/runtimes#any-tool-mise-installs) is locked to its version only, since mise downloads and checks the tool itself.

Without `portler.lock`, nothing changes: each entry runs the newest matching release. With `--file staging.yml`, the lock is `staging.lock`.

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
    "mise:jq@1.7": { "version": "1.7.1" }
  }
}
```

A machine is missing from `downloads` when the release has no build for it.
