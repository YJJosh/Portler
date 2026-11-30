# portler check

Look up the versions `portler.yml` pins for known problems.

```bash
portler check
```

Two things are checked:

- **`runtime` entries.** Each entry is resolved to the version it runs here (`node@24` → `24.22.3`), as `up` would, without downloading it. Then Portler asks:
  - [OSV.dev](https://osv.dev) for known advisories of that version (Node.js by its GitHub repository, Go as `stdlib` and `toolchain`);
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

The exit code is `1` when an entry has an advisory or a newer security release, a date has passed, or something could not be checked (an entry that does not resolve, or a lookup that failed). `0` means every check ran and found nothing.

Not checked: Docker images, your app's dependencies, and presets without a date. Use an image scanner (`docker scout`, `trivy`) and your package manager's audit for those.

Portler keeps no advisory list of its own. `check` starts nothing, downloads no runtime and changes no project files (it keeps the release lists it reads in `~/.portler/runtimes`); `--file <path>` selects a config.
