#!/usr/bin/env bash
# From the repo root, after rollback.sh and infra/tcp/check.sh. The fixture,
# local Worker state and temporary keys never belong in the upload directory.
set -euo pipefail
out=${1:?Missing fresh artifact directory}
relay=infra/tcp/target/release/emulates-tcp
docs=sites/docs/dist
worker=sites/fleet/dist
[[ -x "$relay" && -s "$worker/index.js" && -f "$docs/_headers" && -f "$docs/_redirects" ]]
# upload-artifact includes hidden files and follows symlinks. Fail before
# staging anything if the public build contains private or special files.
invalid=$(find "$docs" "$worker" "$relay" \( ! -type f ! -type d -o \
  -name '.env*' -o -name '.dev.vars*' -o -name '.git' -o -name '.npmrc' -o \
  -name '*.pem' -o -name '*.key' -o -name 'node_modules' \) -print -quit)
if [[ -n "$invalid" ]]; then
  echo "::error::Unexpected file in the public build: $invalid" >&2
  exit 1
fi

mkdir "$out"
mkdir "$out/modules"
cp "$worker"/*.js "$out/modules/"
cp -R "$docs" "$out/assets"
# A stale relay in the docs build must not be published alongside this one.
mkdir "$out/assets/tcp"
sha=$(sha256sum "$relay" | cut -d' ' -f1)
cp "$relay" "$out/assets/tcp/$sha.bin"
echo "$sha  $out/assets/tcp/$sha.bin" | sha256sum -c -
