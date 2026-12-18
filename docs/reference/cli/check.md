# portler check

Look up the versions `portler.yml` pins for known problems.

```bash
portler check [--json]
```

A `portler.yml` with only a top-level `runtime:` and no services works ([a file without services](/reference/configuration#a-file-without-services)). Two things are checked:

- **`runtime` entries.** Each entry is resolved to the version it runs here (`node@24` → `24.22.3`), as `up` would, without downloading it; with a [`portler.lock`](/reference/cli/lock), that is the locked version, also when the lock has no download for this machine. Then Portler asks:
  - [OSV.dev](https://osv.dev) for known advisories of that version (Node.js by its GitHub repository, Go as `stdlib` and `toolchain`, Maven and Gradle as the Maven packages `org.apache.maven:maven-core` and `org.gradle:gradle-core`);
  - the tool's release list for a newer release in the same line marked as a security release (Node.js only), since OSV.dev lists most, not all, Node.js advisories;
  - [endoflife.date](https://endoflife.date) for the end of life of its release line.

  This needs the network.
- **`end_of_life` dates**, which the built-in [presets](/guide/databases#end-of-life) set per version. No network is used.

```text
Runtimes (advisories from OSV.dev, end of life from endoflife.date)
  node@24  24.22.3
    advisories: none known to OSV.dev
    end of life: 24 gets fixes until 2028-04-30
  node@20.0.0  20.0.0
    advisories: 32 known to OSV.dev
      CVE-2023-30581  no fixed version listed  https://osv.dev/vulnerability/CVE-2023-30581
      ...
      and 22 more on https://osv.dev
    security release: 20.20.2 has security fixes this version lacks
    end of life: 20 gets no more fixes since 2026-04-30

Services (end_of_life dates from presets and portler.yml)
  db  postgres@14  no more fixes since 2026-11-12
  cache-db  postgres@18  gets fixes until 2030-11-14
```

The exit code is:

- `1` when an entry has an advisory or a newer security release, or a date has passed;
- `3` when nothing was found but something could not be checked (an entry that does not resolve or has no download for this machine, or a lookup that failed);
- `0` when every check that covers the entry ran and found nothing.

A source that has nothing for a tool says "not covered" and does not change the exit code: OSV.dev for Java, Rust, .NET, Elixir, Zig, Swift, `mise:` entries, and `gitlab:` and `forgejo:` entries on a host of your own; endoflife.date for Zig, Swift, some Java vendors, and `mise:`, `github:`, `gitlab:` and `forgejo:` entries. So `0` for a Zig entry means only that it resolved. The [coverage table](/guide/runtimes#checking-versions) lists each tool.

`--json` prints the same as one JSON object: `runtimes` (per entry: `entry`, `version`, `error`, `advisories` with `id`, `severity`, `summary`, `fixed` and `url`, `advisoryError`, `commitError` (the lookup by the release's commit), `securityRelease`, `securityError`, `endOfLife` with `cycle`, `eolFrom`, `ended` and `error`, and `notCovered`, which lists `advisories` or `endOfLife` when a source has nothing for the tool), `services` (`name`, `use`, `endOfLife`, `ended`), and the counts `found` and `unchecked`. A lookup that could not be made has `null` in its field and the reason in the matching `…Error`.

Not checked: Docker images, your app's dependencies, and presets without a date. Use an image scanner (`docker scout`, `trivy`) and your package manager's audit for those.

Portler keeps no advisory list of its own. `check` starts nothing, downloads no runtime and changes no project files (it keeps the release lists it reads in `~/.portler/runtimes`); `--file <path>` selects a config.
