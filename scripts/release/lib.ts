/** Internal workspace discovery for builds, checks and the single distribution. */
import { readFileSync } from "node:fs"
import { join, relative } from "node:path"
export const root = join(import.meta.dir, "../..")
export const REPO = "crvouga-organization/emulates"
/** Internal workspace prefix, independent of the GitHub owner. */
export const NPM_PROJECT = "crvouga/emulates"
export const WORKFLOW_FILE = "ci.yml"
export type Manifest = {
  name?: string
  version?: string
  private?: boolean
  emulatesEntry?: boolean
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

export type WorkspacePackage = {
  name: string
  dir: string
  relDir: string
  manifestPath: string
  isPublic: boolean
  /** Workspace packages this one needs at runtime (dependencies / peer / optional). */
  runtimeDeps: string[]
  /** Directories whose changes release this package: its own plus the private packages it bundles. */
  sourceDirs: string[]
}

const WORKSPACE_IMPORT = /\bfrom\s+["'](@crvouga\/emulates(?:-[a-z0-9-]+)?)(?:\/[^"']*)?["']/g

/** Workspace packages imported by a package's shipped `src` (tests excluded). */
function srcImports(dir: string): Set<string> {
  const out = new Set<string>()
  for (const rel of new Bun.Glob("src/**/*.ts").scanSync({ cwd: dir })) {
    if (rel.endsWith(".test.ts")) continue
    for (const m of readFileSync(join(dir, rel), "utf8").matchAll(WORKSPACE_IMPORT)) {
      if (m[1]) out.add(m[1])
    }
  }
  return out
}

export function discoverPackages(): WorkspacePackage[] {
  const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    workspaces: string[]
  }
  const found = new Map<string, Omit<WorkspacePackage, "sourceDirs"> & { deps: string[] }>()
  for (const pattern of rootManifest.workspaces) {
    for (const rel of new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root })) {
      const manifestPath = join(root, rel)
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest
      if (!manifest.name) continue
      const dir = join(manifestPath, "..")
      found.set(manifest.name, {
        name: manifest.name,
        dir,
        relDir: relative(root, dir),
        manifestPath,
        isPublic: manifest.emulatesEntry === true,
        runtimeDeps: [],
        deps: Object.keys({
          ...manifest.dependencies,
          ...manifest.peerDependencies,
          ...manifest.optionalDependencies,
        }),
      })
    }
  }
  const isPrivate = (name: string) => found.has(name) && !found.get(name)?.isPublic
  /** Private workspace packages reached from `name`'s src, through their runtime deps. */
  const bundled = (name: string): string[] => {
    const seen = new Set<string>()
    const pkg = found.get(name)
    const queue = pkg ? [...srcImports(pkg.dir)].filter(isPrivate) : []
    for (let next = queue.pop(); next; next = queue.pop()) {
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(...(found.get(next)?.deps ?? []).filter(isPrivate))
    }
    return [...seen].sort()
  }
  return [...found.values()]
    .map(({ deps, ...pkg }) => ({
      ...pkg,
      runtimeDeps: deps.filter((d) => found.has(d)),
      sourceDirs: pkg.isPublic
        ? [pkg.relDir, ...bundled(pkg.name).map((d) => found.get(d)?.relDir as string)]
        : [pkg.relDir],
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}
