#!/usr/bin/env bash
# Run from the repo root in a full checkout. Extract just the original reader
# beside its workspace dependencies. Nothing is installed or fetched here.
set -euo pipefail
base=9be95aaa62c10eaaee003b8a36824320b87a4ae5
legacy=$(mktemp -d "$PWD/packages/service/core/.legacy.XXXXXXXX")
trap 'rm -rf "$legacy"' EXIT
git archive "$base:packages/service/core/src" | tar -x -C "$legacy"
git show "$base:packages/adapters/fleet/src/persistence.ts" > "$legacy/persistence.ts"
git show "$base:packages/adapters/fleet/src/settings.ts" > "$legacy/settings.ts"
# Keep the original fixture and reader pinned to history, including their wire identifiers.
gzip -dc sites/fleet/test/fixtures/hosted-v1.json.gz > "$legacy/fixture.json"
old=$(jq -r 'first(.[]).format | split(".")[0]' "$legacy/fixture.json")
find "$legacy" -name '*.ts' -exec sed -i "s|@crvouga/$old-|@crvouga/emulates-|g;s/${old}_records/emulates_records/g;s/${old}_sequences/emulates_sequences/g" {} +
EMULATES_LEGACY_READER="$legacy" bun test ./sites/fleet/test/local.test.ts -t "all public runtimes"
