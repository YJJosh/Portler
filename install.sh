#!/bin/sh
# Installs the standalone portler binary, which needs no Node.js:
#   curl -fsSL https://github.com/YJJosh/Portler/releases/latest/download/install.sh | sh
# PORTLER_VERSION=0.6.0 picks a release (default: the latest), PORTLER_INSTALL_DIR the folder (default: ~/.local/bin).
# PORTLER_RELEASES_URL points at a mirror of the GitHub releases page.
set -eu

fail() {
  echo "portler install: $*" >&2
  exit 1
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto-redir '=https' -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    fail "needs curl or wget"
  fi
}

# GitHub answers /releases/latest with a redirect to /releases/tag/<tag>.
latest_tag() {
  if command -v curl >/dev/null 2>&1; then
    url="$(curl -fsSLI --proto-redir '=https' -o /dev/null -w '%{url_effective}' "$1/latest")"
  elif command -v wget >/dev/null 2>&1; then
    url="$(wget -q --max-redirect=0 -S -O /dev/null "$1/latest" 2>&1 | sed -n 's/^ *[Ll]ocation: *//p' | tr -d '\r' | tail -n 1)"
  else
    fail "needs curl or wget"
  fi
  tag="${url##*/}"
  case "$tag" in
    v[0-9]*) echo "$tag" ;;
    *) fail "could not find the latest release at $1/latest (got '$url'); set PORTLER_VERSION" ;;
  esac
}

detect_target() {
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail "no binary for $os; Portler runs on Linux and macOS (on Windows, use WSL2)" ;;
  esac
  case "$arch" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) fail "no binary for $os on $arch; install with npm instead: npm install -g portler" ;;
  esac
  # A shell under Rosetta reports x86_64 on an Apple silicon Mac; the arm64 binary runs natively there.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
    arch=arm64
  fi
  if [ "$os" = linux ] && { ls /lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl; }; then
    fail "the binary needs glibc 2.28 or newer, and this system uses musl (Alpine?). Install Node.js 22.6+ and run: npm install -g portler"
  fi
  echo "$os-$arch"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
  else
    fail "needs sha256sum or shasum to verify the download"
  fi
}

main() {
  releases="${PORTLER_RELEASES_URL:-https://github.com/YJJosh/Portler/releases}"
  install_dir="${PORTLER_INSTALL_DIR:-$HOME/.local/bin}"
  target="$(detect_target)"
  if [ -n "${PORTLER_VERSION:-}" ]; then
    tag="v${PORTLER_VERSION#v}"
  else
    tag="$(latest_tag "$releases")"
  fi
  archive="portler-$target.tar.gz"

  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' INT TERM
  echo "Downloading portler $tag for $target"
  download "$releases/download/$tag/$archive" "$tmp/$archive" || fail "download failed: $releases/download/$tag/$archive"
  download "$releases/download/$tag/SHA256SUMS" "$tmp/SHA256SUMS" || fail "download failed: $releases/download/$tag/SHA256SUMS"

  expected="$(awk -v name="$archive" '$2 == name || $2 == "*" name { print $1 }' "$tmp/SHA256SUMS")"
  [ "$(printf '%s\n' "$expected" | grep -c .)" = 1 ] || fail "SHA256SUMS has no single entry for $archive"
  actual="$(sha256_of "$tmp/$archive")"
  [ "$actual" = "$expected" ] || fail "checksum mismatch for $archive: expected $expected, got $actual"

  mkdir -p "$tmp/unpacked"
  tar -xzf "$tmp/$archive" -C "$tmp/unpacked" portler
  version="$("$tmp/unpacked/portler" --version)" || fail "the downloaded binary does not run on this system"

  # A new file renamed over the old one: processes still running the old binary keep it, and a failed copy leaves
  # the old install in place.
  mkdir -p "$install_dir"
  cp "$tmp/unpacked/portler" "$install_dir/.portler.$$"
  chmod 755 "$install_dir/.portler.$$"
  mv -f "$install_dir/.portler.$$" "$install_dir/portler"
  echo "Installed portler $version to $install_dir/portler"

  case ":$PATH:" in
    *":$install_dir:"*)
      found="$(command -v portler 2>/dev/null || true)"
      if [ -n "$found" ] && [ "$found" != "$install_dir/portler" ]; then
        echo "Note: $found comes first on PATH (an npm install?), so 'portler' runs that one."
      fi
      ;;
    *) echo "Add $install_dir to PATH to run 'portler', for example: export PATH=\"$install_dir:\$PATH\"" ;;
  esac
}

main "$@"
