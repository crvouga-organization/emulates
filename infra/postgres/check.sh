#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
bun install --frozen-lockfile --ignore-scripts
bunx tsc --noEmit --strict --types bun --module ESNext --moduleResolution Bundler --target ES2022 --skipLibCheck stack.ts deploy.ts stack.test.ts
bash -n cloud-init.sh
node --check gateway.mjs
bun test ./stack.test.ts
cd ../..
bash infra/postgres/local.sh
