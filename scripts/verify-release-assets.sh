#!/usr/bin/env bash
# Checks the files of a release before npm publish: the folder holds exactly what prepare-release attaches, the
# prepare-release workflow built its SHA256SUMS on main from the given commit, and every file matches that list.
# Usage: scripts/verify-release-assets.sh <folder with the downloaded release files> <owner/repo> <commit>
set -euo pipefail

dir="$1"
repo="$2"
commit="$3"

fail() {
  echo "::error::$*" >&2
  exit 1
}

files='install.sh
portler-darwin-arm64.cdx.json
portler-darwin-arm64.tar.gz
portler-darwin-x64.cdx.json
portler-darwin-x64.tar.gz
portler-interactive.js
portler-linux-arm64.cdx.json
portler-linux-arm64.tar.gz
portler-linux-x64.cdx.json
portler-linux-x64.tar.gz'

cd "$dir"
# In the C locale ls sorts by byte, which puts the upper-case SHA256SUMS first.
[ "$(LC_ALL=C ls -A)" = "SHA256SUMS"$'\n'"$files" ] || fail "the release must hold exactly SHA256SUMS, ${files//$'\n'/, }"
[ "$(awk '{ print $2 }' SHA256SUMS | LC_ALL=C sort)" = "$files" ] || fail "SHA256SUMS must list exactly ${files//$'\n'/, }"

# Whoever can edit a release can swap a file together with SHA256SUMS, so the list itself is checked against its build
# provenance. --cert-identity names the workflow and its ref exactly; --signer-workflow matches any name with that prefix.
gh attestation verify SHA256SUMS --repo "$repo" \
  --cert-identity "https://github.com/${repo}/.github/workflows/prepare-release.yml@refs/heads/main" \
  --source-ref refs/heads/main --source-digest "$commit" --deny-self-hosted-runners
sha256sum --check --strict SHA256SUMS
