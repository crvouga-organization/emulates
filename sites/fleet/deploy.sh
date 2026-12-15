#!/usr/bin/env bash
# Run from sites/docs. Wrangler provisions the dedicated R2 bucket on first publish.
set -euo pipefail
if [[ ${FLEET_RETENTION_DAYS:-7} == 45 || ${FLEET_RETENTION_DAYS:-7} == forever ]]; then
  : "${FLEET_ARCHIVE_BUCKET:?${FLEET_RETENTION_DAYS} retention requires an archive bucket}"
  if [[ ${1:-} != --dry-run ]]; then
    : "${FLEET_SIGNING_KEY:?${FLEET_RETENTION_DAYS} retention requires a stable signing key}"
  fi
elif [[ ${FLEET_RETENTION_DAYS:-7} != 7 ]]; then
  echo "FLEET_RETENTION_DAYS must be 7, 45, or forever" >&2
  exit 1
fi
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
# Wrangler applies the v1 transfer once. Fresh local Workers create their own classes.
jq 'if (env.FLEET_TRANSFER_FROM // "") != "" then
  .migrations[0] |= (.transferred_classes = [.new_sqlite_classes[] | {from:., to:., from_script:env.FLEET_TRANSFER_FROM}] | del(.new_sqlite_classes))
  else . end |
  .vars.SPONSORS_LOGIN=(env.SPONSORS_LOGIN // "") | if (env.FLEET_ARCHIVE_BUCKET // "") != "" then
  .vars.FLEET_RETENTION_DAYS=(if env.FLEET_RETENTION_DAYS=="forever" then "forever" elif env.FLEET_RETENTION_DAYS=="45" then "45" else "7" end) |
  .r2_buckets=[{binding:"FLEET_ARCHIVE",bucket_name:env.FLEET_ARCHIVE_BUCKET}] |
  .vars.ARCHIVE_MIN_BYTES=(if (env.ARCHIVE_MIN_BYTES // "")=="" then (if .vars.FLEET_RETENTION_DAYS=="forever" then "1" elif .vars.FLEET_RETENTION_DAYS=="45" then "16384" else "524288" end) else env.ARCHIVE_MIN_BYTES end)
  else . end' wrangler.jsonc > "$config"
if [[ ${1:-} == --dry-run ]]; then
  node node_modules/.bin/wrangler deploy "${args[@]}" --dry-run
else
  # Per-fleet browser origins ride the *.emulates.dev/* route and a proxied wildcard record.
  bun ../fleet/dns.ts
  verifier=$(bun ../fleet/pressure.ts verifier)
  bun run deploy "${args[@]}" --var "BUDGET_VERIFIER:$verifier" --var "HOSTED_REVISION:$GITHUB_SHA" --var "TCP_ENABLED:$1"
fi
