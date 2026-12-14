#!/usr/bin/env bash
# Run from sites/docs. The optional bucket must already exist.
set -euo pipefail
umask 077
keys=$(mktemp)
config=$(mktemp ./wrangler.fleet.XXXXXX.json)
trap 'rm -f "$keys" "$config"' EXIT
args=(--config "$config")
if [[ -n ${FLEET_SIGNING_KEY:-} || -n ${SPONSORS_WEBHOOK_SECRET:-} ]]; then
  if [[ -n ${FLEET_SIGNING_KEY:-} ]] && (( ${#FLEET_SIGNING_KEY} < 32 )); then echo "FLEET_SIGNING_KEY is too short" >&2; exit 1; fi
  jq -n '{FLEET_SIGNING_KEY:env.FLEET_SIGNING_KEY,SPONSORS_WEBHOOK_SECRET:env.SPONSORS_WEBHOOK_SECRET} | with_entries(select(.value != null and .value != ""))' > "$keys"
  unset FLEET_SIGNING_KEY SPONSORS_WEBHOOK_SECRET
  args+=(--secrets-file "$keys")
fi
jq '.vars.SPONSORS_LOGIN=(env.SPONSORS_LOGIN // "") | if (env.FLEET_ARCHIVE_BUCKET // "") != "" then
  .r2_buckets=[{binding:"FLEET_ARCHIVE",bucket_name:env.FLEET_ARCHIVE_BUCKET}] |
  .vars.ARCHIVE_MIN_BYTES=(if (env.ARCHIVE_MIN_BYTES // "")=="" then "524288" else env.ARCHIVE_MIN_BYTES end)
  else . end' wrangler.jsonc > "$config"
if [[ ${1:-} == --dry-run ]]; then
  node node_modules/.bin/wrangler deploy "${args[@]}" --dry-run
else
  verifier=$(bun ../fleet/pressure.ts verifier)
  bun run deploy "${args[@]}" --var "BUDGET_VERIFIER:$verifier" --var "HOSTED_REVISION:$GITHUB_SHA" --var "TCP_ENABLED:$1"
fi
