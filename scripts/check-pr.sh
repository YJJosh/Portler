#!/usr/bin/env bash
# Checks a pull request on this machine, without any CI runner: what CI's test, binary and docs jobs run.
# Usage: scripts/check-pr.sh [--linux]
#   1. npm run verify (typecheck, tests, build, smoke), npm pack --dry-run, npm run docs:build
#   2. the interactive app as one file, and the standalone binary for this machine, run without Node.js (macOS: with Node off PATH)
#   3. with Docker: the Linux binary for Docker's CPU, run in a slim Debian container, as CI does
#   --linux: also the test suite in a Linux container (Node 22), for the /proc code paths a Mac never runs.
# Not covered here, only in CI: the second OS on a Linux machine (macOS), Node 22 and 24 both on the host,
# and the binaries for the other CPU (x64 on an arm64 machine, and the other way round).
set -euo pipefail
cd "$(dirname "$0")/.."

linux_tests=false
case "$#:${1:-}" in
  0:) ;;
  1:--linux) linux_tests=true ;;
  *) echo "usage: scripts/check-pr.sh [--linux]" >&2; exit 2 ;;
esac

step() { printf '\n== %s\n' "$*"; }
version="$(node -p "require('./package.json').version")"
# Inside the checkout, not the system temp folder: Docker on a Mac may share only the home folder with its VM.
tmp="$PWD/dist-bin/check-pr"
rm -rf "$tmp" && mkdir -p "$tmp"
trap 'rm -rf "$tmp"' EXIT

step "npm ci"
npm ci --no-audit --no-fund
(cd interactive && npm ci --no-audit --no-fund)
step "verify on $(uname -s) with Node $(node -v)"
# Without PORTLER_GLOBAL_DIR, npm test makes a fresh state folder: the tests never see yours.
env -u PORTLER_GLOBAL_DIR npm run verify
step "npm pack --dry-run"
npm pack --dry-run
step "docs:build"
npm run docs:build

step "the interactive app as one file"
npm run build:interactive -- --out dist-bin
cp dist-bin/portler-interactive.js "$tmp/"

# The archive holds exactly these files, none writable by others (binaries.yml checks the same).
check_archive() {
  local archive="dist-bin/portler-$1.tar.gz" dir="$tmp/$1"
  [ "$(tar -tzf "$archive" | sort | tr '\n' ' ')" = "LICENSE LICENSE.node portler " ] || { echo "unexpected files in $archive" >&2; exit 1; }
  mkdir -p "$dir" && tar -xpzf "$archive" -C "$dir"
  [ "$(cd "$dir" && ls -l LICENSE LICENSE.node portler | cut -c1-10 | tr '\n' ' ')" = "-rw-r--r-- -rw-r--r-- -rwxr-xr-x " ] || { echo "wrong file modes in $archive" >&2; exit 1; }
}

cpu() { case "$1" in arm64 | aarch64) echo arm64 ;; x86_64 | amd64) echo x64 ;; *) echo "$1" ;; esac; }
if [ "$(uname -s)" = Darwin ]; then
  target="darwin-$(cpu "$(uname -m)")"
  step "binary $target, run without Node.js"
  npm run build:binary -- --out dist-bin "$target"
  check_archive "$target"
  env -i HOME="$HOME" TMPDIR="$tmp" PATH=/usr/bin:/bin:/usr/sbin:/sbin bash scripts/smoke-binary.sh "$tmp/$target/portler" "$version" "" "$tmp/portler-interactive.js"
fi

if ! docker info >/dev/null 2>&1; then
  echo "Docker is not running: start it for the Linux binary$($linux_tests && echo ' and the Linux tests'). Everything before passed." >&2
  exit 1
fi

target="linux-$(cpu "$(docker info --format '{{.Architecture}}')")"
step "binary $target, run in debian:13-slim"
npm run build:binary -- --out dist-bin "$target"
check_archive "$target"
docker run --rm --init -v "$tmp/$target:/opt/portler:ro" -v "$PWD/scripts:/scripts:ro" -v "$tmp/portler-interactive.js:/app/portler-interactive.js:ro" debian:13-slim \
  bash -c "/scripts/smoke-binary.sh /opt/portler/portler $version \"\$(hostname -i | cut -d' ' -f1)\" /app/portler-interactive.js"

if $linux_tests; then
  step "tests on Linux (node:22)"
  # A copy of the checkout without node_modules or build output: npm ci installs Linux packages in the container.
  # Not root, as on a CI runner: some tests check file permissions.
  COPYFILE_DISABLE=1 tar --no-xattrs --exclude=./node_modules --exclude=./dist --exclude=./dist-bin --exclude=./docs/.vitepress/cache \
    --exclude=./docs/.vitepress/dist --exclude=./.worktrees --exclude=./.portler -cf - . |
    docker run --rm -i --init --user node node:22 bash -c 'set -e; mkdir ~/work; cd ~/work; tar -xf -; npm ci --no-audit --no-fund >/dev/null; npm run check; npm test'
fi
step "all checks passed"
