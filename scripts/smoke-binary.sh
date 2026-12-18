#!/usr/bin/env bash
# Runs a standalone portler binary through a real project lifecycle, on a machine that has no Node.js.
# Usage: scripts/smoke-binary.sh <path/to/portler> <expected version> [share address] [portler-interactive.js]
# The share address is an IP of this machine other than loopback; without one ("" too), `up --share` is skipped.
# With the interactive app's file, the binary opens it in a pseudo-terminal (`script` on Linux, `expect` on macOS).
set -euo pipefail

portler="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
expected_version="$2"
share_address="${3:-}"
app="${4:+$(cd "$(dirname "$4")" && pwd)/$(basename "$4")}"

fail() {
  echo "smoke: FAIL: $*" >&2
  exit 1
}
step() { echo "smoke: $*"; }

if command -v node >/dev/null 2>&1; then fail "node is on PATH ($(command -v node)); run this where Node.js is not installed"; fi

work="$(mktemp -d)"
project="$work/project"
cleanup() {
  (cd "$project" 2>/dev/null && "$portler" down --force >/dev/null 2>&1) || true
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p "$project"
export PORTLER_GLOBAL_DIR="$work/global"

# A package.json and presets/ next to the binary's folder must not be read: the binary carries its own.
mkdir -p "$work/bin" "$work/presets"
cp "$portler" "$work/bin/portler"
portler="$work/bin/portler"
echo '{"version":"9.9.9"}' >"$work/package.json"
printf 'image: decoy:1\nport: 1\n' >"$work/presets/postgres.yml"

step "version"
version="$("$portler" --version)"
[ "$version" = "$expected_version" ] || fail "--version printed '$version', expected '$expected_version'"
"$portler" --help | grep -q "portler $expected_version" || fail "--help has no version line"

# Runtime flags meant for the user's own Node must not reach the embedded one.
NODE_OPTIONS='--require /nonexistent.js' "$portler" --version >/dev/null || fail "NODE_OPTIONS broke the binary"
if "$portler" --node-options=--version --version >/dev/null 2>&1; then fail "--node-options reached the embedded Node"; fi

if [ "$(uname -s)" = Darwin ]; then codesign --verify --strict "$portler" || fail "the signature is not valid"; fi

step "built-in preset"
cd "$project"
cat >portler.yml <<'YAML'
services:
  db:
    use: postgres@18
YAML
"$portler" check >/dev/null || fail "check rejected a built-in preset"
"$portler" compose render | grep -q 'image: postgres:18' || fail "compose render did not use the built-in postgres preset"

# A plain HTTP GET with bash only: slim images have no curl.
http_status() {
  local host="$1" port="$2" path="$3"
  exec 3<>"/dev/tcp/$host/$port"
  printf 'GET %s HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n' "$path" >&3
  local line
  IFS= read -r line <&3 || true
  exec 3<&- 3>&-
  echo "$line" | cut -d' ' -f2
}

pid_alive() { kill -0 "$1" 2>/dev/null; }

# Every pid Portler recorded, plus each service shell's own pid, which under --share is the wrapper's child.
service_pids() {
  grep -o '"pid": *[0-9]*' .portler/pids.json | grep -o '[0-9]*$'
  cat children.pids
}

proxy_answers() {
  local host="$1" port="$2" status=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    status="$(http_status "$host" "$port" /api/ 2>/dev/null || true)"
    [ -n "$status" ] && break
    sleep 0.5
  done
  # Nothing listens behind /api, so a 502 proves the proxy process runs and routes.
  [ "$status" = "502" ] || fail "proxy on $host:$port answered '$status' on /api, expected 502"
}

# Starts the project, checks it, stops it, and checks that every process is gone.
lifecycle() {
  rm -f children.pids
  "$portler" up -d "$@" >"$work/up.log" 2>&1 || { cat "$work/up.log"; fail "up -d $* failed"; }
  local proxy_port
  proxy_port="$(grep -o 'proxy: http://[^ ]*' "$work/up.log" | head -n 1 | sed 's/.*://')"
  [ -n "$proxy_port" ] || { cat "$work/up.log"; fail "up -d printed no proxy URL"; }
  proxy_answers 127.0.0.1 "$proxy_port"
  if [ -n "$share_address" ] && [ "$#" -gt 0 ]; then proxy_answers "$share_address" "$proxy_port"; fi

  "$portler" ps | grep -q api || fail "ps does not list api"
  "$portler" env api | grep -q '^PORT=' || fail "env api has no PORT"
  local pids
  pids="$(service_pids)"
  [ "$(echo "$pids" | wc -l | tr -d ' ')" -ge 7 ] || fail "expected pids for api, worker, web, proxy and the three shells, got: $pids"

  "$portler" down >/dev/null || fail "down $* failed"
  sleep 1
  for pid in $pids; do pid_alive "$pid" && fail "pid $pid still runs after down"; done
  return 0
}

cat >portler.yml <<'YAML'
services:
  api:
    command: echo $$ >> children.pids; exec sleep 300
    port: 4000
    port_env: PORT
    healthcheck: none
  # An http check runs fetch, whose HTTP parser is WebAssembly.
  web:
    command: |
      echo $$ >> children.pids
      exec "$PORTLER_BIN" __proxy '{"host":"127.0.0.1","port":'"$PORT"',"allowedHosts":[],"trustedProxies":[],"routes":[{"prefix":"/x","service":"x","host":"127.0.0.1","port":9}]}'
    port: 4100
    port_env: PORT
    healthcheck:
      url: http://127.0.0.1:${self.port}/
      accept: [404]
  worker:
    command: echo $$ >> children.pids; exec sleep 300
proxy:
  routes:
    /api: api
YAML
export PORTLER_BIN="$portler"
step "up -d, proxy, http readiness, ps, env, down"
lifecycle
if [ -n "$share_address" ]; then
  step "the same with --share $share_address"
  lifecycle --share "$share_address"
fi

step "k8s port-forward supervisor"
mkdir -p "$work/fakebin"
cat >"$work/fakebin/kubectl" <<SH
#!/bin/sh
echo "\$@" >>"$work/kubectl.calls"
exec sleep 300
SH
chmod +x "$work/fakebin/kubectl"
spec='{"serviceName":"api","k8sName":"api","namespace":"smoke","localPort":55999,"targetPort":80,"address":"127.0.0.1","context":"smoke"}'
PATH="$work/fakebin:$PATH" "$portler" __k8s-forward "$spec" >/dev/null 2>&1 &
supervisor=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ -s "$work/kubectl.calls" ] && break
  sleep 0.5
done
kill "$supervisor" 2>/dev/null || true
wait "$supervisor" 2>/dev/null || true
grep -q 'port-forward' "$work/kubectl.calls" || fail "the forward supervisor never ran kubectl port-forward"

if [ -n "$app" ]; then
  step "the interactive app"
  if "$portler" -i </dev/null >/dev/null 2>"$work/app.log"; then fail "-i ran without a terminal"; fi
  grep -q 'run "portler interactive install"' "$work/app.log" || { cat "$work/app.log"; fail "-i does not say how to install the app"; }
  # Portler refuses an app file or folder the group or others can write.
  (umask 077 && mkdir -p "$PORTLER_GLOBAL_DIR/interactive/$expected_version" && cp "$app" "$PORTLER_GLOBAL_DIR/interactive/$expected_version/app.js")
  [ "$("$portler" __interactive --version)" = "$expected_version" ] || fail "the app does not name version $expected_version"
  export TERM=xterm-256color
  status=0
  if [ "$(uname -s)" = Darwin ]; then
    # macOS `script` needs a terminal of its own; macOS has `expect`.
    PORTLER_BIN="$portler" expect -c 'set timeout 60; spawn -noecho $env(PORTLER_BIN) -i
      expect {
        "R reload" {}
        timeout { exit 98 }
        eof { exit 99 }
      }
      send q
      expect {
        timeout { exit 97 }
        eof {}
      }
      exit [lindex [wait] 3]' >"$work/app.log" 2>&1 || status=$?
  else
    mkfifo "$work/keys"
    timeout 90 script -qec "'$portler' -i" /dev/null <"$work/keys" >"$work/app.log" 2>&1 &
    terminal=$!
    exec 4>"$work/keys"
    for _ in $(seq 120); do
      grep -q 'R reload' "$work/app.log" && break
      kill -0 "$terminal" 2>/dev/null || break
      sleep 0.5
    done
    # An app that already ended reads no keys: its exit code and log say why.
    (trap '' PIPE; printf q >&4) 2>/dev/null || true
    wait "$terminal" || status=$?
    exec 4>&-
  fi
  grep -q 'R reload' "$work/app.log" || { cat "$work/app.log"; fail "the app never showed its screen"; }
  [ "$status" = 0 ] || { cat "$work/app.log"; fail "the app exited $status after q"; }
  "$portler" interactive remove >/dev/null || fail "interactive remove failed"
  [ ! -e "$PORTLER_GLOBAL_DIR/interactive" ] || fail "interactive remove left files"
fi

step "ok"
