// Only loopback workerd listeners. The browser test uses both origins. The
// relay suite supplies its own CA, temporary storage and optional fixture.
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Miniflare, type MiniflareBinding } from "miniflare"
import hosting from "../../../hosting.json" with { type: "json" }

const { edge } = hosting
const [, , work, fixture] = process.argv
const dir = fixture ?? join(import.meta.dir, "../dist")
const modules = Object.fromEntries(
  readdirSync(dir)
    .filter((file) => file.endsWith(".js"))
    .map((file) => [
      file,
      { type: "esm" as const, contents: readFileSync(join(dir, file), "utf8") },
    ]),
)
const env: Record<string, MiniflareBinding> = {}
for (const [name, exportName] of Object.entries(edge.objects))
  env[name] = { type: "durable-object", worker: "local", exportName }
for (const [name, { namespace, requests, seconds }] of Object.entries(edge.limits)) {
  if (seconds !== 60 && seconds !== 10) throw Error("Invalid rate limit period")
  env[name] = { type: "rate-limit", namespace, simple: { limit: requests, period: seconds } }
}
const local = (name: string) => readFileSync(join(work ?? "", name), "utf8").trim()
if (work) {
  env.FLEET_SIGNING_KEY = { type: "text", value: local("signing") }
  env.RELAY_ADDRESSES = { type: "text", value: "127.0.0.1,::1" }
  env.TCP_ENABLED = { type: "text", value: "1" }
  if (fixture) {
    const value = local("control")
    env.TEST_CONTROL = { type: "text", value }
    env.BUDGET_VERIFIER = { type: "text", value: createHash("sha256").update(value).digest("hex") }
  }
}

function listener(docs: boolean) {
  return new Miniflare({
    host: "127.0.0.1",
    port: docs ? 18781 : 18782,
    upstream: docs ? "https://emulates.dev" : "https://fleet.emulates.dev",
    https: true,
    ...(work && {
      httpsKey: local("privkey.pem"),
      httpsCert: local("fullchain.pem"),
      resourcePersistencePath: join(work, "api"),
    }),
    cf: false,
    logRequests: false,
    workers: [
      {
        config: {
          name: "local",
          compatibilityDate: edge.compatibility_date,
          manifest: { mainModule: "index.js", modules },
          exports: {
            Fleet: { type: "durable-object", storage: "sqlite" },
            Budget: { type: "durable-object", storage: "sqlite" },
          },
          env: docs ? { ...env, [edge.assets.binding]: { type: "assets" } } : env,
          ...(docs && {
            assets: {
              directory: join(import.meta.dir, "../../docs/dist"),
              hasUserWorker: true,
              runWorkerFirst: edge.assets.routes,
              htmlHandling: "auto-trailing-slash",
              notFoundHandling: "404-page",
            },
          }),
        },
      },
    ],
  })
}
const listeners = work ? [listener(false)] : [listener(false), listener(true)]
await Promise.all(listeners.map((mf) => mf.ready))
if (!work) console.log("Local fleet and docs are ready")
const stop = async () => {
  await Promise.all(listeners.map((mf) => mf.dispose()))
  process.exit()
}
process.once("SIGTERM", stop)
process.once("SIGINT", stop)
