# Releasing emulates

Publish the CLI, service entry points, types, and documentation together as one version of the emulates npm package.

The [Release workflow](../.github/workflows/ci.yml) builds one ESM package from private workspaces marked `emulatesEntry: true`.

## Stable releases

Each merge to `main` queues a stable release under npm’s `latest` tag. The workflow reads all non-merge commits since the previous stable tag on the first-parent history of `main`. The largest change wins.

| Conventional Commit | Version change |
| --- | --- |
| A breaking header such as `fix(api)!:` or a `BREAKING CHANGE:` or `BREAKING-CHANGE:` footer | Major |
| `feat:` or `feat(scope):` | Minor |
| Everything else, including fixes, documentation and CI | Patch |

After checks pass, Actions verifies the packaged README, publishes with provenance, creates the `emulates@<version>` GitHub release with generated notes and checks the public npm version and checksum. No version edit, approval or manual dispatch is required. A rerun skips commits already tagged for release.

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
