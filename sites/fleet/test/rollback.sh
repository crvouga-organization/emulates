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
MOCKINGBIRD_LEGACY_READER="$legacy" bun test ./sites/fleet/test/local.test.ts -t "all public runtimes"
