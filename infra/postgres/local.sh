#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../sites/docs"
work=$(mktemp -d)
trap 'kill "$dev" 2>/dev/null || true; rm -rf "$work"' EXIT
start_worker(){
node node_modules/.bin/wrangler dev --local --local-protocol https --port 18782 --inspector-port 19332 --local-upstream fleet.mockingbird.codes --log-level error --persist-to "$work/api" --show-interactive-dev-session=false --var "POSTGRES_ENABLED:1" >"$work/api.log" 2>&1 &
dev=$!
curl -kfSs --retry 8 --retry-connrefused --retry-delay 1 https://127.0.0.1:18782/healthz
kill -0 "$dev"
}
start_worker
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout "$work/privkey.pem" -out "$work/fullchain.pem" -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" 2>/dev/null
openssl s_client -connect 127.0.0.1:18782 -showcerts </dev/null 2>/dev/null | openssl x509 >"$work/ca.pem"
cat "$work/fullchain.pem" >>"$work/ca.pem"
LOCAL_GATEWAY_DIR="$work" NODE_EXTRA_CA_CERTS="$work/ca.pem" node ../../infra/postgres/smoke.mjs &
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
