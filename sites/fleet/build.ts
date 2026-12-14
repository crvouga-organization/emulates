import { mkdirSync, rmSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { build } from "esbuild"

// The local protocol fixture never shares output with deployable assets.
const fixture = process.argv[2] === "--tcp-fixture"
const outdir = fixture ? process.argv[3] : "dist"
if (!outdir) throw Error("Missing temporary fixture directory")
if (fixture) mkdirSync(outdir)
else rmSync("dist", { recursive: true, force: true })
const result = await build({
  entryPoints: { index: fixture ? "test/fixtures/tcp-worker.ts" : "src/index.ts" },
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  conditions: ["workerd", "worker", "browser"],
  target: "es2022",
  external: ["cloudflare:workers"],
  inject: ["src/offline.ts"],
  logOverride: { "ignored-bare-import": "silent" },
  // The public API has no interactive admin, notification inbox or hosted HTML.
  // Drop those dynamic entry points entirely, including their bundled browser JS.
  plugins: [
    {
      name: "api-only",
      setup(builder) {
        builder.onResolve(
          {
            filter:
              /mockingbird-notifications|\/system-view|\/admin-ui\.js$|\/mockingbird-admin-logo-|\/server-[A-Z0-9]+\.js$/,
          },
          (args) => {
            if (args.kind === "dynamic-import")
              return { path: "unavailable", namespace: "api-only" }
            return undefined
          },
        )
        builder.onLoad({ filter: /.*/, namespace: "api-only" }, () => ({
          contents: 'throw new Error("Interactive pages disabled"); export {}',
        }))
      },
    },
  ],
  drop: ["console", "debugger"],
  minify: true,
  outdir,
  metafile: true,
})
let total = 0
for (const [file, meta] of Object.entries(result.metafile.outputs)) {
  const bytes = gzipSync(await Bun.file(file).bytes()).byteLength
  total += bytes
  console.log(file, meta.bytes, "bytes,", bytes, "gzip")
}
console.log("Worker gzip bytes", total)
// Native PostgreSQL transport loads only on a database connection (~378 KiB gzip).
if (total > (1024 + 416) * 1024) throw new Error("Worker exceeds the hosted bundle budget")
