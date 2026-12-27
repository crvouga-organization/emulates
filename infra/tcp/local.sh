#!/bin/bash
set -euo pipefail
# The load generator holds both ends of each connection in one process.
if [[ $(ulimit -Sn) != unlimited ]] && (( $(ulimit -Sn) < 32768 )); then
  ulimit -Sn "$(ulimit -Hn)"
fi
cd "$(dirname "$0")/../../sites/fleet"
work=$(mktemp -d)
trap 'kill "${dev:-}" 2>/dev/null || true; rm -rf "$work"' EXIT
# Generate a throwaway test-only signing key, stable across local restarts.
openssl rand -hex 32 > "$work/signing"
start_worker(){
bun test/serve.ts "$work" "$@" >"$work/api.log" 2>&1 &
dev=$!
curl --cacert "$work/fullchain.pem" -fs --retry 8 --retry-connrefused --retry-delay 1 https://127.0.0.1:18782/healthz
kill -0 "$dev"
}
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout "$work/privkey.pem" -out "$work/fullchain.pem" -subj "/CN=localhost" -addext "basicConstraints=critical,CA:FALSE" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" 2>/dev/null
cp "$work/fullchain.pem" "$work/ca.pem"
start_worker
if [[ "${FLEET_LOAD:-}" == 1 ]]; then
  LOCAL_GATEWAY_DIR="$work" NODE_EXTRA_CA_CERTS="$work/ca.pem" node ../../infra/tcp/load.mjs
  exit
fi
LOCAL_GATEWAY_DIR="$work" NODE_EXTRA_CA_CERTS="$work/ca.pem" node ../../infra/tcp/relay-smoke.mjs
LOCAL_GATEWAY_DIR="$work" NODE_EXTRA_CA_CERTS="$work/ca.pem" node ../../infra/tcp/smoke.mjs &
smoke=$!
while kill -0 "$smoke" 2>/dev/null; do
  if [[ -f "$work/restart" ]]; then
    kill "$dev"
    wait "$dev" || true
    start_worker
    touch "$work/ready"
    break
  fi
  sleep 0.2
done
wait "$smoke"

# A separate test-only Worker exercises live listener changes through the
# normal /v1/tcp/listeners channel. Never alter the deployable Worker bundle.
kill "$dev"
wait "$dev" || true
dev=
bun build.ts --tcp-fixture "$work/fixture"
openssl rand -hex 32 >"$work/control"
start_worker "$work/fixture"
LOCAL_GATEWAY_DIR="$work" NODE_EXTRA_CA_CERTS="$work/ca.pem" timeout 60 node ../../infra/tcp/dynamic.mjs
