#!/bin/sh
# Installs the standalone portler binary, which needs no Node.js:
#   curl --proto '=https' --tlsv1.2 -fsSL https://github.com/YJJosh/Portler/releases/latest/download/install.sh | sh
# PORTLER_VERSION=0.6.0 picks a release (default: the latest), PORTLER_INSTALL_DIR the folder (default: ~/.local/bin).
# PORTLER_RELEASES_URL points at a mirror of the GitHub releases page: https://, a file:// folder, or http:// to this machine.
set -eu

fail() {
  printf 'portler install: %s\n' "$*" >&2
  exit 1
}

# curl only: BusyBox wget does not check TLS certificates, and no wget refuses a redirect from https to http.
download() {
  # A stalled mirror fails instead of hanging: under 1 byte/s for 60 s ends the download.
  # This machine is never reached through a proxy, as in Portler's own downloads. --noproxy replaces NO_PROXY, so
  # the user's list is added; curl reads "*" only as the whole value.
  bypass="${no_proxy:-${NO_PROXY:-}}"
  [ "$bypass" = '*' ] || bypass="localhost,127.0.0.1,::1${bypass:+,$bypass}"
  curl -fsSL --proto "$protocols" --proto-redir '=https' --noproxy "$bypass" --tlsv1.2 --connect-timeout 30 --speed-limit 1 --speed-time 60 -o "$2" "$1"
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
  # A glibc system can have musl installed next to it; only a system without glibc can't run the binary.
  if [ "$os" = linux ] && ! getconf GNU_LIBC_VERSION >/dev/null 2>&1 && { ls /lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl; }; then
    fail "the binary needs glibc 2.28 or newer, and this system uses musl (Alpine?). Install Node.js 22.6+ and run: npm install -g portler"
  fi
  echo "$os-$arch"
}

sha256_of() {
  # From stdin: with a file name, GNU sha256sum puts a "\\" before the hash when the path holds a backslash.
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum <"$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 <"$1" | cut -d' ' -f1
  else
    fail "needs sha256sum or shasum to verify the download"
  fi
}

# The version becomes part of the download URL, where a "/", "?" or "%" would fetch, and then run, another repository's file.
is_version() {
  case "$1" in
    *[!0-9.]* | *.*.*.* | .* | *. | *..*) return 1 ;;
    *.*.*) return 0 ;;
    *) return 1 ;;
  esac
}

# Plain http only to this machine, as for Portler's own downloads: nobody on the network can change what it serves.
is_loopback_http() {
  authority="${1#http://}"
  authority="$(printf '%s' "${authority%%/*}" | tr 'A-Z' 'a-z')"
  case "$authority" in
    localhost | 127.0.0.1 | '[::1]') return 0 ;;
    localhost:* | 127.0.0.1:*) port="${authority#*:}" ;;
    '[::1]:'*) port="${authority#'[::1]:'}" ;;
    *) return 1 ;;
  esac
  case "$port" in '' | *[!0-9]*) return 1 ;; esac
}

# The highest v<version> folder in $1, for a folder mirror without GitHub's latest/download/.
newest_version() {
  for entry in "$1"/v*; do
    candidate="${entry##*/}"
    candidate="${candidate#v}"
    if [ -d "$entry" ] && is_version "$candidate"; then printf '%s\n' "$candidate"; fi
  done | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 | grep .
}

main() {
  command -v curl >/dev/null 2>&1 || fail "needs curl"
  releases="${PORTLER_RELEASES_URL:-https://github.com/YJJosh/Portler/releases}"
  releases="${releases%/}"
  # A value such as "-K" would reach curl as an option.
  case "$releases" in
    https://* | file://*) protocols='=https,file' ;;
    http://*)
      is_loopback_http "$releases" || fail "PORTLER_RELEASES_URL must start with https:// (plain http:// only to localhost)"
      protocols='=http,https'
      ;;
    *) fail "PORTLER_RELEASES_URL must start with https:// (or file:// for a folder, http:// only to localhost)" ;;
  esac
  # sudo on macOS keeps the caller's HOME: root would own ~/.local there and run a file from a folder the user controls.
  # Only under sudo or doas: root in a CI container often has a HOME made by another user, on purpose.
  # shellcheck disable=SC3067 # -O is not in POSIX; dash, bash, ksh and BusyBox ash have it
  if [ -z "${PORTLER_INSTALL_DIR:-}" ] && [ -n "${SUDO_USER:-}${DOAS_USER:-}" ] && [ "$(id -u)" = 0 ] && [ -d "${HOME:-}" ] && ! [ -O "$HOME" ]; then
    fail "running as root, but $HOME belongs to another user; run this without sudo, or set PORTLER_INSTALL_DIR to a folder such as /usr/local/bin"
  fi
  install_dir="${PORTLER_INSTALL_DIR:-${HOME:?must be set, or set PORTLER_INSTALL_DIR}/.local/bin}"
  # Absolute, so that a name starting with "-" is never read as an option, and the PATH hint works from any folder.
  case "$install_dir" in
    /*) ;;
    *) install_dir="$PWD/$install_dir" ;;
  esac
  [ "$install_dir" = / ] || install_dir="${install_dir%/}"
  target="$(detect_target)"
  # GitHub serves the newest release's files under /releases/latest/download/.
  if [ -n "${PORTLER_VERSION:-}" ]; then
    is_version "${PORTLER_VERSION#v}" || fail "PORTLER_VERSION must be a version such as 0.6.0"
    tag="v${PORTLER_VERSION#v}"
    base="$releases/download/$tag"
  else
    tag=latest
    base="$releases/latest/download"
    case "$releases" in
      file://*)
        # A URL whose path curl decodes (%20) has no folder under that name here, and keeps GitHub's layout.
        folder="${releases#file://}"
        folder="${folder#localhost}"
        if [ -d "$folder/download" ] && ! [ -d "$folder/latest/download" ]; then
          newest="$(newest_version "$folder/download")" || fail "$releases has no latest/download/ and no download/v<version>/ folder; set PORTLER_VERSION"
          tag="v$newest"
          base="$releases/download/$tag"
        fi
        ;;
    esac
  fi
  archive="portler-$target.tar.gz"

  [ -L "$install_dir/portler" ] && fail "$install_dir/portler is a link (an npm install?); remove it or choose another folder with PORTLER_INSTALL_DIR"
  [ -d "$install_dir/portler" ] && fail "$install_dir/portler is a directory"
  # A new folder only this user can enter: in a shared install folder, nobody else can put a symlink in the way.
  # It sits next to the final place, as /tmp may be mounted noexec and the rename must stay on one filesystem.
  mkdir -p "$install_dir"
  tmp="$(mktemp -d "$install_dir/.portler.XXXXXX")"
  staged="$tmp/portler"
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' HUP INT PIPE TERM
  echo "Downloading portler $tag for $target"
  download "$base/$archive" "$tmp/$archive" || fail "download failed: $base/$archive"
  download "$base/SHA256SUMS" "$tmp/SHA256SUMS" || fail "download failed: $base/SHA256SUMS"

  # Windows line ends and uppercase hex are still the same checksums.
  expected="$(tr -d '\r' < "$tmp/SHA256SUMS" | awk -v name="$archive" '$2 == name || $2 == "*" name { print $1 }' | tr 'A-F' 'a-f')"
  [ "$(printf '%s\n' "$expected" | grep -c .)" = 1 ] || fail "SHA256SUMS has no single entry for $archive"
  actual="$(sha256_of "$tmp/$archive")"
  [ "$actual" = "$expected" ] || fail "checksum mismatch for $archive: expected $expected, got $actual"

  mkdir "$tmp/unpacked"
  tar -xzf "$tmp/$archive" -C "$tmp/unpacked" portler
  # cp follows a link: a link in the archive would install whatever file it points to.
  { [ -f "$tmp/unpacked/portler" ] && ! [ -L "$tmp/unpacked/portler" ]; } || fail "the portler in $archive is not a regular file"
  # A copy belongs to this user, whoever owns the file in the archive.
  cp "$tmp/unpacked/portler" "$staged"
  chmod 755 "$staged"
  version="$("$staged" --version)" || fail "the downloaded binary does not run on this system (Linux needs glibc 2.28 or newer)"
  # Also for "latest", and before the version is printed: anything else could carry terminal escapes.
  is_version "$version" || fail "the downloaded binary did not print a version"
  [ "$tag" = latest ] || [ "v$version" = "$tag" ] || fail "the $tag download contains portler $version"
  # Renamed over the old binary: processes still running it keep it, and a failure before this leaves it in place.
  mv -f "$staged" "$install_dir/portler"
  echo "Installed portler $version to $install_dir/portler"

  # By file identity, so /tmp and /private/tmp, a trailing / or a relative entry still match.
  on_path=
  set -f
  old_ifs=$IFS
  IFS=:
  for entry in ${PATH:-}; do
    if [ -n "$entry" ] && [ "$entry" -ef "$install_dir" ]; then
      on_path=1
    fi
  done
  IFS=$old_ifs
  set +f
  if [ -z "$on_path" ]; then
    # shellcheck disable=SC2088 # shown to the user, not expanded
    case "${SHELL:-}" in
      */zsh) profile='~/.zshrc' ;;
      # Terminal on macOS starts login shells, which read ~/.bash_profile, not ~/.bashrc.
      */bash) case "$target" in darwin-*) profile='~/.bash_profile' ;; *) profile='~/.bashrc' ;; esac ;;
      */fish) profile= ;;
      *) profile='~/.profile' ;;
    esac
    # Single-quoted for the shell the line is pasted into, so a folder name holding $( ) or ` stays text.
    quoted="$(printf '%s' "$install_dir" | sed "s/'/'\\\\''/g")"
    if [ -n "$profile" ]; then
      printf '%s\n' "Add $install_dir to PATH to run 'portler': add this line to $profile and open a new terminal:" "  export PATH='$quoted':\"\$PATH\""
    else
      printf '%s\n' "Add $install_dir to PATH to run 'portler': fish_add_path '$quoted'"
    fi
  fi
  found="$(command -v portler 2>/dev/null || true)"
  if [ -n "$found" ] && ! [ "$found" -ef "$install_dir/portler" ]; then
    printf '%s\n' "Note: $found comes first on PATH (an npm install?), so 'portler' runs that one."
  fi
}

main "$@"
