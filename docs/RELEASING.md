# Releasing emulates

The [Release workflow](../.github/workflows/ci.yml) publishes one ESM package, `emulates`. All workspaces are private. Each workspace with `emulatesEntry: true` contributes its exports, commands, types and documentation to the same version.

## Channels

A merge to `main` publishes a prerelease under `canary` after the release checks pass. On Mondays at 05:17 UTC the workflow publishes a stable minor release when distribution inputs change. A manual run on main can ship a stable release earlier. The stable Git tag is `emulates@<version>`.

## Verify locally

```sh
bun run build
bun run release:smoke
```

The smoke test packs the distribution in `dist/`, installs it in a temporary project, imports the entry points, checks examples and declarations, exercises the CLI and starts a fleet. To inspect a specific candidate, run `bun scripts/release/distribution.ts 1.0.0` followed by `bun scripts/release/consumer-smoke.ts --built`.

## Publishing identity

The first release requires an npm maintainer. Configure the trusted publisher for `emulates` with repository `crvouga-organization/emulates`, workflow `ci.yml`, no environment and permission to publish. Subsequent releases use GitHub OIDC and provenance.

## Moving an application

Install `emulates` as a development dependency. Replace service package imports with `emulates/<service>` and keep any additional subpath, such as `emulates/stripe/server`. Use `emulates/fleet` for the fleet API. Update the config filename to `emulates.json`, environment prefixes to `EMULATES_` and control headers to `x-emulates-`. Keep existing vendor keys when reopening saved accounts. Verify the new setup before removing old dependencies.
