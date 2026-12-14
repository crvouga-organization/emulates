import { expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "..")

type Manifest = {
  name?: string
  bin?: Record<string, string>
  private?: boolean
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  repository?: { url?: string }
  emulates?: { layer?: string }
}

const manifests = (): Array<{ path: string; manifest: Manifest }> => {
  const out: Array<{ path: string; manifest: Manifest }> = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist" || entry === ".git") continue
      const path = join(dir, entry)
      if (statSync(path).isDirectory()) {
        walk(path)
        continue
      }
      if (entry !== "package.json") continue
      out.push({ path, manifest: JSON.parse(readFileSync(path, "utf8")) as Manifest })
    }
  }
  walk(root)
  return out
}

test("workspace packages use Emulates names, bins, and repository URLs", () => {
  const packages = manifests()
  const rootManifest = packages.find((pkg) => pkg.path === join(root, "package.json"))
  expect(rootManifest?.manifest.name).toBe("emulates-monorepo")

  const names = packages.flatMap((pkg) => (pkg.manifest.name ? [pkg.manifest.name] : []))
  expect(names).toContain("@crvouga/emulates-docs")
  expect(names).toContain("@crvouga/emulates-sqlite")
  expect(names).toContain("@crvouga/emulates-service")
  expect(names).toContain("@crvouga/emulates-service-stripe")

  for (const { path, manifest } of packages) {
    if (path === join(root, "package.json")) continue
    expect(manifest.name ?? "").toMatch(/^@crvouga\/emulates(?:-[a-z0-9]+)*$/)
    const deps = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    }
    const bannedScopes = ["emulates", "emulators"].map((scope) => `@${scope}/`)
    for (const dep of Object.keys(deps)) {
      for (const scope of bannedScopes) expect(dep.startsWith(scope)).toBe(false)
    }
    for (const bin of Object.keys(manifest.bin ?? {})) {
      if (bin === "emulates") {
        expect(manifest.name).toBe("@crvouga/emulates-fleet")
        expect(manifest.bin?.emulates).toBe(manifest.bin?.["emulates-fleet"])
        continue
      }
      expect(bin.startsWith("emulates-")).toBe(true)
    }
    const repo = manifest.repository?.url
    if (repo) expect(repo).toContain("github.com/crvouga-organization/emulates")
  }

  for (const entry of readdirSync(join(root, "packages/service"))) {
    const manifestPath = join(root, "packages/service", entry, "package.json")
    try {
      if (!statSync(manifestPath).isFile()) continue
    } catch {
      continue
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest
    const expected =
      entry === "core" ? "@crvouga/emulates-service" : `@crvouga/emulates-service-${entry}`
    expect(manifest.name).toBe(expected)
  }
})

const source = (path: string) => readFileSync(join(root, path), "utf8")

test("shipped headers, admin errors, config, env, and docker names are Emulates", () => {
  // Every control header is named once, in CONTROL_HEADERS; the constants point at it.
  const headers = source("packages/service/core/src/controls.ts")
  expect(headers).toContain('namespace: "x-emulates-namespace"')
  expect(headers).toContain('adminKey: "x-emulates-admin-key"')
  expect(
    [...headers.matchAll(/: "(x-[a-z-]+)",/g)].every(([, name]) =>
      name?.startsWith("x-emulates-"),
    ),
  ).toBe(true)
  const control = source("packages/service/core/src/control.ts")
  expect(control).toContain("export const NAMESPACE_HEADER = CONTROL_HEADERS.namespace")
  expect(control).toContain("export const ADMIN_KEY_HEADER = CONTROL_HEADERS.adminKey")
  expect(control).toContain('type: "emulates_admin"')
  expect(control).toContain("expected a JSON object")

  const runtime = source("packages/service/core/src/runtime.ts")
  expect(runtime).toContain('export const EMULATES_HEADER = "x-emulates"')

  const cli = source("packages/adapters/node/src/cli.ts")
  expect(cli).toContain("emulates.json")
  expect(cli).toContain("EMULATES_ADMIN_PREFIX")
  expect(cli).toContain("EMULATES_ADMIN_KEY")
  const fleet =
    source("packages/adapters/node/src/fleet.ts") +
    source("packages/adapters/node/src/fleet-management.ts")
  expect(fleet).toContain("process.env.EMULATES_ADMIN_KEY")
  expect(fleet).toContain("x-emulates-admin-key")
  const stateDir = source("packages/service/github/oracle/run.mjs")
  expect(stateDir).toContain(".emulates/github-oracle")

  const creation = source("packages/service/docker/src/creation.ts")
  expect(creation).toContain(["`emulates_", "{id.slice(0, 12)}`"].join("$"))
})

test("core sqlite tables are emulates_* and legacy names rename back", () => {
  const schema = source("packages/sqlite/src/schema.ts")
  expect(schema).toContain("CREATE TABLE IF NOT EXISTS emulates_records")
  expect(schema).toContain("CREATE TABLE IF NOT EXISTS emulates_sequences")
  for (const prefix of ["emulates", "emulators"] as const) {
    expect(schema).toContain(`["${prefix}_records", "emulates_records"]`)
    expect(schema).toContain(`["${prefix}_sequences", "emulates_sequences"]`)
  }
})
