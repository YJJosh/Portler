# Install

Portler comes in two forms that work the same way:

| | Standalone binary | npm package |
| --- | --- | --- |
| Needs | glibc 2.28+ and libstdc++ on Linux; Node.js is built in | Node.js `>= 22.6` |
| Install | `curl … \| sh` (below) | `npm install -g portler` |
| Runs on | Linux x64/arm64 (glibc 2.28+), macOS 13.5+ (Apple silicon and Intel) | Linux and macOS |
| Update | [`portler update`](/reference/cli/update) | `npm install -g portler@latest` |

On Windows, use WSL2: Portler stops services through POSIX process groups, which Windows does not have.

## Standalone binary

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/YJJosh/Portler/releases/latest/download/install.sh | sh
```

The script picks the build for your OS and CPU, checks it against the release's `SHA256SUMS`, and puts `portler` in `~/.local/bin`. It never uses `sudo` and never edits your shell profile. When that folder is not on `PATH`, it prints the line to add to your shell's profile (`~/.zshrc`, `~/.bashrc`, `~/.bash_profile` on macOS, `~/.profile`, or `fish_add_path` for fish), and it says when another `portler` comes first on `PATH`.

It refuses:

- to run as root under `sudo` or `doas` when your home folder belongs to another user and no `PORTLER_INSTALL_DIR` is set, which would leave root-owned files in your home. Run it without `sudo`, or set `PORTLER_INSTALL_DIR` to a folder such as `/usr/local/bin`.
- to replace a `portler` that is a symlink (an npm install?) or a folder. Remove it, or pick another folder with `PORTLER_INSTALL_DIR`.
- Linux systems using musl (such as Alpine) and other operating systems or CPUs (binaries exist only for Linux and macOS on x64 and arm64).
- a `PORTLER_VERSION` that is not a plain `x.y.z` version (a leading `v`, such as `v0.6.0`, is accepted), or a `PORTLER_RELEASES_URL` that does not start with `https://`, `file://`, or `http://` to `localhost`.
- a download whose checksum does not match `SHA256SUMS` (or a binary that does not run or prints a different version).

Settings:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORTLER_VERSION` | latest release | Install this version, for example `0.8.0` |
| `PORTLER_RELEASES_URL` | `https://github.com/YJJosh/Portler/releases` | A mirror with the same layout. The script runs what the mirror serves, so use an `https://` mirror you trust (plain `http://` only to `localhost`, never through a proxy, and its redirects only to `https://`). A `file://` folder without `latest/download/` gets its newest `download/v<version>/` |
| `PORTLER_INSTALL_DIR` | `~/.local/bin` | Folder for the `portler` binary. Use one that only you can write to |

The script downloads with curl, so curl's own `HTTPS_PROXY` and CA store apply. Portler itself reads the same proxy settings; see [Proxies and mirrors](/guide/mirrors).

```bash
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/YJJosh/Portler/releases/latest/download/install.sh | PORTLER_VERSION=0.8.0 sh
```

The script needs `curl`, `tar`, and `sha256sum` or `shasum`. To read it before you run it, download it first and open it.

### Manual download

Every [release](https://github.com/YJJosh/Portler/releases) has `portler-<os>-<cpu>.tar.gz` for `linux-x64`, `linux-arm64`, `darwin-arm64` and `darwin-x64`, plus `SHA256SUMS`:

```bash
curl -fsSLO https://github.com/YJJosh/Portler/releases/latest/download/portler-linux-x64.tar.gz
curl -fsSLO https://github.com/YJJosh/Portler/releases/latest/download/SHA256SUMS
# macOS: shasum -a 256 --check instead of sha256sum --check
grep ' portler-linux-x64.tar.gz$' SHA256SUMS | sha256sum --check && tar -xzf portler-linux-x64.tar.gz portler
```

The archive holds `portler`, its `LICENSE`, and `LICENSE.node` for the built-in Node.js.

Next to each archive is `portler-<os>-<cpu>.cdx.json`, a [CycloneDX](https://cyclonedx.org) SBOM. It lists the three files with their SHA-256, the official Node.js release the binary is built on (with the checksum of its download), and the libraries inside that Node.js, such as OpenSSL, V8 and libuv. `SHA256SUMS` and the signed build record cover the SBOMs too.

The Linux archives are reproducible: the same commit gives the same bytes on Linux. Every file carries the time of the commit (or `SOURCE_DATE_EPOCH`), root as owner, and a fixed order, and the pinned Node.js does the compression. To check a release, check out its tag and run `npm ci && npm run build:binary -- linux-x64` on a Linux x64 machine with GNU tar; `dist-bin/portler-linux-x64.tar.gz` should then match the release's `SHA256SUMS`. macOS archives are built and signed on macOS.

`SHA256SUMS` comes from the same place as the archive, so it catches a broken download, not a replaced file. For that, the release workflow signs a record of where each file was built. With the GitHub CLI you can check that a file, `install.sh` and `SHA256SUMS` included, was built by this repository's release workflow on `main`:

```bash
gh attestation verify portler-linux-x64.tar.gz --repo YJJosh/Portler \
  --cert-identity https://github.com/YJJosh/Portler/.github/workflows/prepare-release.yml@refs/heads/main \
  --deny-self-hosted-runners
```

### What to know

- **Alpine and other musl systems** can't run the binary. Use the npm package there, with Node.js from the system's packages.
- **macOS and browser downloads.** The binary is signed ad hoc, not notarized by Apple. `curl` downloads work as they are. A file downloaded in a browser is quarantined, and macOS refuses to open it until you remove the quarantine flag: `xattr -d com.apple.quarantine portler`.
- **macOS firewall.** With the macOS firewall on, the first `portler up --share` asks whether `portler` may accept incoming connections. Each new version asks again.
- **Your services still need their own tools.** The built-in Node.js runs Portler only; it is not on `PATH` for your services. A service that runs `npm run dev` on a machine without Node needs [`runtime: node@24`](/guide/runtimes) in `portler.yml`, which makes Portler install that Node for the project.
- **`NODE_OPTIONS`** does not change the binary's own Node.js. Your services still get it.

### The interactive app

`portler -i` opens a [terminal app](/guide/interactive) for your projects. The binary does not contain it: the first `portler -i` offers to install it, or run `portler interactive install`. It is one file of about 0.5 MB, `portler-interactive.js` in the release, listed in `SHA256SUMS` and covered by the signed build record.

`portler update` updates the app with the binary. Updating with `install.sh` does not touch the app: the next `portler -i` offers the new version's file, and the old file stays in `~/.portler/interactive/<old version>/` until you run `portler interactive remove`. A `sudo portler update` leaves the user's old file behind in the same way.

## npm package

```bash
npm install -g portler
portler --help
```

Use this when Node.js is already there, or on a system the binary does not cover.

## Uninstall

Delete the binary (`rm ~/.local/bin/portler`) or run `npm uninstall -g portler`. Portler keeps its port registry and generated secrets in `~/.portler`; delete that folder too to remove everything, the interactive app included (`portler interactive remove` deletes only that).
