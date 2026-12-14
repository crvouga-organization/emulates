#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
cargo fmt --check
if [[ "${RELAY_CACHE_HIT:-}" != true || ! -x target/release/mockingbird-tcp ]]; then
  cargo test --locked
  cargo build --release --locked
fi
bun install --frozen-lockfile --ignore-scripts
bunx tsc --noEmit --strict --types bun --module ESNext --moduleResolution Bundler --target ES2022 --skipLibCheck stack.ts deploy.ts stack.test.ts
bash -n cloud-init.sh
bun test ./stack.test.ts
cd ../..
bash infra/tcp/local.sh
