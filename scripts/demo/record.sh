#!/usr/bin/env bash
# Records docs/public/demo.gif: the published Portler of package.json's version, in a container (needs Docker).
# Usage: scripts/demo/record.sh
set -euo pipefail
cd "$(dirname "$0")"

image=portler-demo-recorder
version="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' ../../package.json)"
docker build -q -t "$image" --build-arg "PORTLER_VERSION=$version" . >/dev/null
container="$(docker create --init "$image")"
trap 'docker rm -f "$container" >/dev/null; docker rmi "$image" >/dev/null' EXIT
docker start -a "$container"
docker cp "$container:/demo.gif" ../../docs/public/demo.gif
ls -lh ../../docs/public/demo.gif
