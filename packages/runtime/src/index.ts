/**
 * The shared emulates runtime, published once so every emulator service depends on the same
 * copy. Each subpath re-exports one workspace helper (`@crvouga/emulates-runtime/<subpath>` is
 * `@crvouga/emulates-<subpath>`); a service's build imports these instead of inlining its own
 * copy (scripts/bundle-service-runtime.ts).
 */

/** Every subpath this package exports, in `package.json` order. */
export const RUNTIME_SUBPATHS = [
  "authoring",
  "core",
  "openapi",
  "openapi-metadata",
  "http-codec",
  "http-provider",
  "mqtt-broker",
  "mqtt-broker/node",
  "ui",
  "sqlite",
  "service",
  "service/admin",
  "adapter-node",
  "preview/bridge",
  "preview/host",
  "preview/artifacts",
  "preview/harness",
] as const
