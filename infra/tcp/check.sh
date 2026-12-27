#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
cargo fmt --check
bun check-gate.ts
if [[ "${RELAY_CACHE_HIT:-}" != true || ! -x target/release/emulates-tcp ]]; then
  cargo test --locked
  cargo build --release --locked
fi
bun install --frozen-lockfile --ignore-scripts
bunx tsc --noEmit --strict --types bun --module ESNext --moduleResolution Bundler --target ES2022 --skipLibCheck check-gate.ts package-edge.test.ts
bun test ./package-edge.test.ts
cd ../..
FLEET_LOAD=0 bash infra/tcp/local.sh
