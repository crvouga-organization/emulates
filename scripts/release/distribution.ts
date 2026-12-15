import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { discoverPackages, root } from "./lib.ts"

const version = process.argv[2] ?? "0.0.0-development"
if (!/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(version)) throw Error("Invalid release version")
const out = join(root, "dist")
const dest = join(out, "package")
rmSync(dest, { recursive: true, force: true })
mkdirSync(dest, { recursive: true })
function write(file: string, contents: string | Uint8Array) {
  writeFileSync(join(dest, file), contents)
}
const entries: Record<string, unknown> = { ".": { types: "./index.d.ts", default: "./index.js" } }
const dependencies: Record<string, string> = {}
const peers: Record<string, string> = {}
const bins: Record<string, string> = {}
const services: string[] = []
const workspace = "@crvouga/emulates-"
const publicPath = (name: string) => name.slice(workspace.length).replace(/^service-/, "")
const components = discoverPackages().filter((p) => p.isPublic)
const ids = new Set(components.map((p) => publicPath(p.name)))
if (ids.size !== components.length || !ids.size) throw Error("Missing or duplicate components")
for (const component of components) {
  const id = publicPath(component.name)
  const manifest = JSON.parse(readFileSync(component.manifestPath, "utf8"))
  const folder = join(dest, id)
  mkdirSync(folder, { recursive: true })
  if (component.name.startsWith(workspace + "service-")) services.push(id)
  const graph = manifest.dependencies?.graphql
  const alias = graph && graph !== "17.0.0" ? "graphql-" + graph.replaceAll(".", "-") : undefined
  for (const [name, range] of Object.entries<string>(manifest.dependencies ?? {})) {
    if (name.startsWith(workspace)) {
      if (!ids.has(publicPath(name))) throw Error("Missing component " + name)
      continue
    }
    if (name === "graphql" && alias) {
      dependencies[alias] = "npm:graphql@" + range
      continue
    }
    if (dependencies[name] && dependencies[name] !== range)
      throw Error("Conflicting dependency " + name)
    dependencies[name] = range
  }
  Object.assign(peers, manifest.peerDependencies)
  // Distribution imports and version stamps change generated columns, so build-time
  // source maps are both inaccurate here and nearly half the installed size.
  function copy(path: string) {
    if (path.endsWith(".map")) return
    const src = join(component.dir, path)
    const target = join(folder, path)
    if (statSync(src).isDirectory()) {
      mkdirSync(target, { recursive: true })
      for (const file of readdirSync(src)) {
        if (!file.startsWith(".") && file !== "node_modules" && file !== "package.json")
          copy(join(path, file))
      }
      return
    }
    mkdirSync(dirname(target), { recursive: true })
    if (!/\.(?:[cm]?[jt]sx?|md|json|css)$/.test(path)) {
      copyFileSync(src, target)
      return
    }
    let code = readFileSync(src, "utf8")
      .replace(/^\/\/# sourceMappingURL=.*$/gm, "")
      .replaceAll(
        "https://github.com/crvouga/emulates",
        "https://github.com/crvouga-organization/emulates",
      )
      .replaceAll("@crvouga/emulates-service-", "emulates/")
      .replaceAll("@crvouga/emulates-", "emulates/")
      .replaceAll("0.0.0-development", version)
    if (alias)
      code = code.replace(/((?:from\s*|import\s*\(?|require\()["'])graphql(?=["'/])/g, "$1" + alias)
    writeFileSync(target, code)
  }
  for (const path of manifest.files) if (existsSync(join(component.dir, path))) copy(path)
  const prefix = "./" + id
  function relocate(value: unknown): unknown {
    if (typeof value === "string") {
      if (!value.startsWith("./") || !existsSync(join(folder, value)))
        throw Error(id + ": missing " + value)
      return prefix + value.slice(1)
    }
    if (value === null || typeof value !== "object") throw Error("Invalid export")
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, relocate(v)]))
  }
  for (const [key, value] of Object.entries(manifest.exports)) {
    entries[prefix + key.slice(1)] = relocate(value)
  }
  for (const [key, value] of Object.entries(manifest.bin ?? {})) {
    if (bins[key]) throw Error("Duplicate CLI " + key)
    bins[key] = relocate(value) as string
  }
  // Keep service metadata available to fleet preflight and the parity CLI.
  write(
    id + "/package.json",
    JSON.stringify({
      name: "emulates/" + id,
      private: true,
      type: "module",
      version,
      emulates: manifest.emulates,
    }),
  )
  entries[prefix + "/package.json"] = prefix + "/package.json"
}
entries["./package.json"] = "./package.json"
const loaders = services
  .sort()
  .map(
    (id) =>
      JSON.stringify(id) + ": () => import(" + JSON.stringify("./" + id + "/dist/index.js") + ")",
  )
write(
  "index.js",
  `export const services = Object.freeze([${services.map((id) => JSON.stringify(id)).join(",")}])
const loaders = Object.assign(Object.create(null),{${loaders.join(",")}})
export async function loadService(name) {
  if (!Object.hasOwn(loaders,name)) throw new RangeError("Unknown service: "+name)
  return loaders[name]()
}
`,
)
write(
  "index.d.ts",
  `export declare const services: readonly [${services.map((id) => JSON.stringify(id)).join(",")}]
export type Service = typeof services[number]
interface Modules {
${services.map((id) => JSON.stringify(id) + ': typeof import("./' + id + '/dist/index.js")').join("\n")}
}
export declare function loadService<S extends Service>(name:S): Promise<Modules[S]>
`,
)
write(
  "package.json",
  JSON.stringify(
    {
      name: "emulates",
      services,
      version,
      license: "MIT",
      type: "module",
      sideEffects: ["**/*.css"],
      description: "In-process emulators for APIs, databases and cloud services",
      repository: { type: "git", url: "git+https://github.com/crvouga-organization/emulates.git" },
      homepage: "https://emulates.dev",
      exports: entries,
      types: "./index.d.ts",
      main: "./index.js",
      bin: bins,
      dependencies,
      peerDependencies: peers,
      peerDependenciesMeta: Object.fromEntries(
        Object.keys(peers).map((key) => [key, { optional: true }]),
      ),
    },
    null,
    2,
  ) + "\n",
)
write("README.md", readFileSync(join(root, "README.md")))
console.log(
  `Built emulates@${version} with ${services.length} services and ${Object.keys(entries).length} entry points`,
)
