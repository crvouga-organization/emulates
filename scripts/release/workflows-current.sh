#!/usr/bin/env bash
# GitHub rejects tags from GITHUB_TOKEN when their workflow files have been
# superseded on main. Leave the whole plan to the queued run in that case.
set -euo pipefail
git fetch --no-tags --depth=1 origin refs/heads/main
if git diff --quiet HEAD FETCH_HEAD -- .github/workflows; then
  echo "current=true" >> "$GITHUB_OUTPUT"
else
  status=$?
  if [[ $status != 1 ]]; then exit "$status"; fi
  echo "::notice::Workflows changed on main during checks. Deferring publication to the next release."
  echo "current=false" >> "$GITHUB_OUTPUT"
fi
