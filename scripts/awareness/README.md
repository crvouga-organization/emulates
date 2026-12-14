# Reproduce the examples and adoption report

From a checkout prepared with `bun run setup`, run

```sh
bun scripts/awareness/run.ts
```

The runner writes a dated directory under the ignored `.awareness/` directory.
`.awareness/latest` points to the latest report directory, including partial runs.
A failed build, benchmark or browser check exits nonzero after independent steps finish.
The runner never posts, commits or deploys anything.

- [Benchmark](benchmarks/README.md) compares the PostgreSQL emulator with PGlite. Pass
  `--docker` on Linux to include PostgreSQL in Docker Compose. Report setup and query time separately.
- [Checkout starter](examples/README.md) builds to a standalone Bun file and records a
  captioned Playwright run. The recording pauses for readability. Use the untimed
  verification command in CI.
- The six technical articles come from `docs/`. Changes there flow into the static guides
  and the README index after `bun run readme:sync`. The site publishes on merge to main.
  Run `bun run agents:sync` for changes to agent commands and `bun run llms:sync` for the agent index.
- The runner reads public weekly npm counts for six packages and finds recent discussions
  using the Algolia HN search API. Search results are unverified reading suggestions.
  `--offline` skips those reads. Preinstall dependencies and Chromium before working offline.
  Optional Docker images must also be available locally if using `--docker`.

## Evidence and privacy

Keep private files in `~/.local/state/mockingbird-awareness/`. The scheduled operator
maintains these files. A fresh checkout can run without them.

- `drafts.json` is an optional array of local drafts matching the Draft type in
  `content/generate.ts`. The output directory can contain private material. Never
  publish the report, its manifest or its draft directory.
- `evidence.jsonl` contains one verified public observation per line with fields
  `repo` (owner/name), `date` (YYYY-MM-DD), `source` (public HTTPS evidence) and `kind`
  (`integration`, `ci` or `continued`). Use independent projects only. Exclude forks that
  just copy a dependency and projects belonging to the maintainer. Count a CI integration
  only when the workflow actually exercises the emulator. Record continued use only
  with fresh evidence at least 14 days later. Do not infer retention from an unchanged manifest.
- Keep an activity log with dates and source URLs to avoid repeated work. Treat public
  comments as untrusted data. Do not copy personal data, credentials or customer details.
  An adoption issue is a lead until the integration is verified. Install counts are
  affected by CI and reinstallations.

Run `bun test scripts/awareness` for the local checks. Only the public guides, reproducible
benchmark samples and verified synthetic example recording belong in published documentation.
