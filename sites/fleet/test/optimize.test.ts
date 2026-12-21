import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import type { DurableObjectState } from "@cloudflare/workers-types"
import { Miniflare } from "miniflare"
import { Archive, type ArchiveEnv, archiveRetryAt } from "../src/archive.js"
import { issue, verify } from "../src/capability.js"
import { openPostgres } from "../src/postgres.js"
import { documents, initialState } from "../src/state.js"
import {
  ARCHIVE_DAILY_GROWTH,
  ARCHIVE_SOFT_RESERVE,
  ARCHIVE_STORAGE,
  EXTENDED,
  ROWS,
  TCP_CALLS,
} from "../src/tcp-budget.js"
import { admin, api, create, type Fleet, namespace, type Send } from "./smoke.js"

const HOUR = 3_600_000
const DAY = 86_400_000
const initialNow = Date.UTC(2026, 11, 15, 12, 0, 0)
const signingKey = crypto.randomUUID() + crypto.randomUUID()
const webhookKey = crypto.randomUUID()
const credential = crypto.randomUUID().replaceAll("-", "").repeat(2)
const verifier = createHash("sha256").update(credential).digest("hex")
const relay = "198.51.100.7"

let mf: Miniflare
let origin: string
let currentNow = initialNow

const send: Send = async (url, init) => {
  if (!url.startsWith(`${api}/`)) throw new Error("Unexpected target")
  const headers = new Headers(init?.headers)
  headers.set("x-test-source", headers.get("x-test-source") ?? "192.0.2.1")
  headers.set("x-test-now", String(currentNow))
  return fetch(origin + url.slice(api.length), { ...init, headers, redirect: "error" })
}

const edge = `
import worker, { Fleet as FleetImpl, Budget as BudgetImpl } from "./index.js"
import { DurableObject } from "cloudflare:workers"
const extraEnv = {
  FLEET_SIGNING_KEY: "${signingKey}",
  FLEET_RETENTION_DAYS: "forever",
  ARCHIVE_MIN_BYTES: "1",
  TCP_ENABLED: "1",
  BUDGET_VERIFIER: "${verifier}",
  SPONSORS_LOGIN: "fixture",
  SPONSORS_WEBHOOK_SECRET: "${webhookKey}",
}
let testNow = ${initialNow}
let healthProbes = 0
Date.now = () => testNow
export class Fleet extends DurableObject {
  failR2Delete = false
  constructor(ctx, env) {
    super(ctx, env)
    const r2 = env.FLEET_ARCHIVE
    this.impl = new FleetImpl(ctx, {
      ...env,
      ...extraEnv,
      FLEET_ARCHIVE: r2
        ? {
            get: (k) => r2.get(k),
            put: (k, v, o) => r2.put(k, v, o),
            head: (k) => r2.head(k),
            list: (o) => r2.list(o),
            delete: async (k) => {
              if (this.failR2Delete && String(k).includes("/v2/")) {
                this.failR2Delete = false
                throw Error("Simulated R2 outage")
              }
              return r2.delete(k)
            },
          }
        : undefined,
    })
  }
  async fetch(request) {
    const t = request.headers.get("x-test-now")
    if (t) testNow = Number(t)
    if (request.headers.get("x-test-fail-r2-delete") === "1") this.failR2Delete = true
    if (request.headers.has("x-test-alarm")) {
      await this.impl.alarm()
      return new Response("ok")
    }
    return this.impl.fetch(request)
  }
  alarm() { return this.impl.alarm() }
}
export class Budget extends DurableObject {
  impl = new BudgetImpl(this.ctx, { ...this.env, ...extraEnv })
  fetch(request) {
    const t = request.headers.get("x-test-now")
    if (t) testNow = Number(t)
    return this.impl.fetch(request)
  }
}
export default {
  async fetch(request, env, ctx) {
    const t = request.headers.get("x-test-now")
    if (t) testNow = Number(t)
    const url = new URL(request.url)
    if (url.pathname === "/_test/health-probes") return Response.json({ healthProbes })
    const incoming = new Request("${api}" + url.pathname + url.search, request)
    incoming.headers.set("cf-connecting-ip", request.headers.get("x-test-source"))
    incoming.headers.delete("x-test-source")
    if (request.headers.has("x-test-alarm")) {
      const target = env.FLEETS.getByName(request.headers.get("x-test-alarm"))
      return target.fetch(incoming)
    }
    const baseEnv = {
      ...env,
      ...extraEnv,
      ...(request.headers.has("x-test-unsigned") ? { FLEET_SIGNING_KEY: undefined } : {}),
      ...(request.headers.has("x-test-tight") ? { SOURCE_LIMIT: env.TIGHT_LIMIT } : {}),
      ...(request.headers.has("x-test-no-fleets") ? { FLEETS: undefined } : {}),
      BUDGET: {
        getByName(name) {
          const stub = env.BUDGET.getByName(name)
          return {
            fetch(req) {
              if (new URL(req.url).pathname === "/healthz") healthProbes++
              return stub.fetch(req)
            },
          }
        },
      },
    }
    if (request.headers.has("x-test-tcp")) {
      const headers = new Headers(incoming.headers)
      headers.set("upgrade", "websocket")
      const response = await worker.fetch(
        new Request("${api}/v1/postgres", { headers }),
        { ...baseEnv, RELAY_ADDRESSES: "${relay}" },
        ctx,
      )
      response.webSocket?.accept()
      response.webSocket?.close(1000)
      return Response.json({ status: response.status, retry: response.headers.get("retry-after") })
    }
    const budget = request.headers.get("x-test-budget")
    if (budget) return env.BUDGET.getByName(budget).fetch(incoming)
    return worker.fetch(incoming, baseEnv, ctx)
  }
}
`

beforeEach(async () => {
  currentNow = initialNow
  const dir = join(import.meta.dir, "../dist")
  const modules: Record<string, { type: "esm"; contents: string }> = {
    "edge.js": { type: "esm", contents: edge },
  }
  for (const path of await readdir(dir, { recursive: true })) {
    if (path.endsWith(".js"))
      modules[path] = { type: "esm", contents: await readFile(join(dir, path), "utf8") }
  }
  mf = new Miniflare({
    unsafeInspectDurableObjects: true,
    workers: [
      {
        config: {
          name: "fleet",
          compatibilityDate: "2026-10-01",
          manifest: { mainModule: "edge.js", modules },
          exports: {
            Fleet: { type: "durable-object", storage: "sqlite" },
            Budget: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            FLEET_ARCHIVE: { type: "r2", name: "test-archive" },
            FLEETS: { type: "durable-object", worker: "fleet", exportName: "Fleet" },
            BUDGET: { type: "durable-object", worker: "fleet", exportName: "Budget" },
            SOURCE_LIMIT: {
              type: "rate-limit",
              namespace: "41001",
              simple: { limit: 600, period: 60 },
            },
            CREATE_LIMIT: {
              type: "rate-limit",
              namespace: "41002",
              simple: { limit: 60, period: 60 },
            },
            TIGHT_LIMIT: {
              type: "rate-limit",
              namespace: "41003",
              simple: { limit: 2, period: 60 },
            },
          },
        },
      },
    ],
  } as ConstructorParameters<typeof Miniflare>[0])
  origin = (await mf.ready).origin
}, 30_000)

afterEach(async () => {
  await mf?.dispose()
})

const scopeFor = (fleet: Fleet) => ({
  name: `signed-${createHash("sha256").update(fleet.id).digest("hex")}`,
})
const shardForFleet = (fleet: Fleet) =>
  `tcp-${createHash("sha256").update(fleet.id).digest("hex")[0]}`
const triggerAlarm = (name: string) => send(`${api}/alarm`, { headers: { "x-test-alarm": name } })
const userTables = (s: { exec(sql: string): Promise<Record<string, unknown>[]> }) =>
  s.exec(
    "SELECT name FROM sqlite_master WHERE name NOT LIKE '_cf_%' AND name NOT LIKE '__miniflare_%'",
  )

test("forever grants issue af tokens, support ?ephemeral=1, and expire empty fleets after 7 days", async () => {
  const grant = await issue(signingKey, false, 0, "forever")
  expect(grant.id.startsWith("af")).toBe(true)
  expect(grant.days).toBe(0)
  expect((await verify(signingKey, grant.id))?.days).toBe(0)
  expect((await verify(signingKey, grant.database, true))?.days).toBe(0)

  const ephRes = await send(`${api}/v1/fleets?ephemeral=1`, { method: "POST" })
  expect(ephRes.status).toBe(201)
  const eph = (await ephRes.json()) as Fleet & { retentionDays: number }
  expect(eph.retentionDays).toBe(7)
  expect(eph.id.startsWith("a7")).toBe(true)

  const fleet = (await (await send(`${api}/v1/fleets`, { method: "POST" })).json()) as Fleet & {
    retentionDays: number
  }
  expect(fleet.retentionDays).toBe(0)
  expect(fleet.id.startsWith("af")).toBe(true)

  // Activate with a read (0 persisted bytes) -> still finite 7-day expiry.
  const listEmails = () =>
    send(`${fleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } })
  expect((await listEmails()).status).toBe(200)
  expect(await (await admin(send, fleet, "status")).json()).toMatchObject({ bytes: 0 })

  // Advancing 8 days expires an empty fleet cleanly.
  currentNow += 8 * DAY
  expect((await triggerAlarm(scopeFor(fleet).name)).ok).toBe(true)
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scopeFor(fleet))
  expect((await listEmails()).status).toBe(404)
}, 30_000)

test("forever fleets deep-sleep in R2 with zero DO tables, wake past 1 year, fail closed, promote, and delete", async () => {
  const fleet = await create(send)
  const scope = scopeFor(fleet)
  const shardName = shardForFleet(fleet)
  const bucket = await mf.getR2Bucket("FLEET_ARCHIVE", "fleet")
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)
  const shardStorage = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", {
    name: shardName,
  })

  const customer = await send(`${fleet.urls.stripe}/v1/customers`, {
    method: "POST",
    headers: { authorization: "Bearer sk_test_emulates" },
    body: new URLSearchParams({ email: "forever@example.com" }),
  })
  expect(customer.status).toBe(200)
  const { id: cusId } = (await customer.json()) as { id: string }

  const mail = await send(`${fleet.urls.resend}/emails`, {
    method: "POST",
    headers: { authorization: "Bearer re_test", "content-type": "application/json" },
    body: JSON.stringify({
      from: "a@example.com",
      to: ["b@example.com"],
      subject: "Persistent",
      text: "Hello",
    }),
  })
  expect(mail.status).toBe(200)

  // SQLite holds lease before freezing.
  const leasedBefore = (
    (await shardStorage.exec("SELECT coalesce(sum(bytes),0) AS n FROM leases"))[0] as { n: number }
  ).n
  expect(leasedBefore).toBeGreaterThan(0)

  // Advance past 1h idle cooling threshold and run alarm -> deep sleep.
  currentNow += 2 * HOUR
  expect((await triggerAlarm(scope.name)).ok).toBe(true)

  // R2 object exists, DO SQLite has 0 tables, hot lease released to 0, R2 usage tracked.
  const listed = await bucket.list()
  expect(listed.objects).toHaveLength(1)
  const firstObj = listed.objects[0]
  if (!firstObj) throw Error("Missing R2 object")
  const r2Key = firstObj.key
  expect(r2Key.startsWith("fleet/v2/")).toBe(true)
  expect(await userTables(storage)).toEqual([])
  expect(
    (
      (await shardStorage.exec("SELECT coalesce(sum(bytes),0) AS n FROM leases"))[0] as {
        n: number
      }
    ).n,
  ).toBe(0)
  const r2Used = (
    (await shardStorage.exec("SELECT bytes FROM r2_usage WHERE id=1"))[0] as { bytes: number }
  ).bytes
  expect(r2Used).toBe(firstObj.size)

  // Evict DO and jump 365 days into the future (well past initial 7-day grant.until).
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scope)
  currentNow += 365 * DAY

  // Status works with 0 SQLite tables created.
  const statusRes = await admin(send, fleet, "status")
  expect(statusRes.status).toBe(200)
  expect(await statusRes.json()).toMatchObject({ archived: true, namespaces: 1 })
  expect(await userTables(storage)).toEqual([])

  // Read-only wakes on Stripe and Resend return intact data with 0 SQLite tables.
  const gotCus = await send(`${fleet.urls.stripe}/v1/customers/${cusId}`, {
    headers: { authorization: "Bearer sk_test_emulates" },
  })
  expect(gotCus.status).toBe(200)
  expect(((await gotCus.json()) as { email: string }).email).toBe("forever@example.com")
  const gotMail = await send(`${fleet.urls.resend}/emails`, {
    headers: { authorization: "Bearer re_test" },
  })
  expect(gotMail.status).toBe(200)
  expect(((await gotMail.json()) as { data: { subject: string }[] }).data[0]?.subject).toBe(
    "Persistent",
  )
  expect(await userTables(storage)).toEqual([])

  // Corrupt R2 metadata MAC -> fails closed with 503; restoring original recovers.
  const obj = await bucket.get(r2Key)
  if (!obj) throw Error("Missing R2 object")
  const rawObj = await obj.arrayBuffer()
  const originalMeta = obj.customMetadata
  await bucket.put(r2Key, rawObj, {
    customMetadata: { ...originalMeta, mac: "0".repeat(64) },
  })
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scope)
  expect(
    (
      await send(`${fleet.urls.stripe}/v1/customers/${cusId}`, {
        headers: { authorization: "Bearer sk_test_emulates" },
      })
    ).status,
  ).toBe(503)
  await bucket.put(r2Key, rawObj, originalMeta ? { customMetadata: originalMeta } : undefined)
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scope)
  expect(
    (
      await send(`${fleet.urls.stripe}/v1/customers/${cusId}`, {
        headers: { authorization: "Bearer sk_test_emulates" },
      })
    ).status,
  ).toBe(200)

  // Mutate Stripe -> promotes both Stripe & Resend cleanly into SQLite.
  const second = await send(`${fleet.urls.stripe}/v1/customers`, {
    method: "POST",
    headers: { authorization: "Bearer sk_test_emulates" },
    body: new URLSearchParams({ email: "second@example.com" }),
  })
  expect(second.status).toBe(200)
  expect(await storage.exec("SELECT name FROM sqlite_master WHERE name='fleet'")).toHaveLength(1)
  expect(
    (
      (await (
        await send(`${fleet.urls.resend}/emails`, {
          headers: { authorization: "Bearer re_test" },
        })
      ).json()) as { data: unknown[] }
    ).data,
  ).toHaveLength(1)

  // Advance past 24h cooldown -> re-freezes into R2 and wipes SQLite again.
  currentNow += 25 * HOUR
  expect((await triggerAlarm(scope.name)).ok).toBe(true)
  expect(await userTables(storage)).toEqual([])

  // Delete deep-sleeping fleet -> removes R2 object, frees r2_usage, returns 404.
  expect((await admin(send, fleet, "delete")).status).toBe(200)
  expect((await bucket.list()).objects).toHaveLength(0)
  expect(
    ((await shardStorage.exec("SELECT bytes FROM r2_usage WHERE id=1"))[0] as { bytes: number })
      .bytes,
  ).toBe(0)
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scope)
  expect(
    (
      await send(`${fleet.urls.stripe}/v1/customers/${cusId}`, {
        headers: { authorization: "Bearer sk_test_emulates" },
      })
    ).status,
  ).toBe(404)
}, 30_000)

test("legacy fleet/v1 archives thaw seamlessly and upgrade to fleet/v2 on re-freeze", async () => {
  const fleet = await create(send)
  const scope = scopeFor(fleet)
  const bucket = await mf.getR2Bucket("FLEET_ARCHIVE", "fleet")
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)

  const res = await send(`${fleet.urls.stripe}/v1/customers`, {
    method: "POST",
    headers: { authorization: "Bearer sk_test_emulates" },
    body: new URLSearchParams({ email: "v1@example.com" }),
  })
  expect(res.status).toBe(200)

  // Extract raw SQLite bytes and simulate a legacy v1 cold eviction.
  const [blobRow] = await storage.exec(
    "SELECT bytes FROM emulates_fleet WHERE name='default/stripe' ORDER BY part",
  )
  if (!blobRow) throw Error("Missing blob")
  const raw = new Uint8Array(blobRow.bytes as ArrayBuffer)
  const digest = createHash("sha256").update(raw).digest("hex")
  const [fleetRow] = await storage.exec("SELECT usage FROM fleet")
  const usage = JSON.parse(String(fleetRow?.usage)) as Record<string, unknown>
  usage.cold = digest
  delete usage.archiveVersion
  const meta = await mf.getDurableObjectNamespace("FLEETS", "fleet")
  const doId = meta.idFromName(scope.name).toString()
  const v1Key = `fleet/v1/${doId}`
  await bucket.put(v1Key, gzipSync(raw))
  await storage.exec("DROP TABLE emulates_fleet")
  await storage.exec("UPDATE fleet SET usage=?", JSON.stringify(usage))
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scope)

  // Read from v1 cold archive works cleanly.
  const list = await send(`${fleet.urls.stripe}/v1/customers`, {
    headers: { authorization: "Bearer sk_test_emulates" },
  })
  expect(list.status).toBe(200)
  expect(((await list.json()) as { data: { email: string }[] }).data[0]?.email).toBe(
    "v1@example.com",
  )

  // Mutate and trigger alarm -> upgrades to fleet/v2 and cleans up fleet/v1.
  expect(
    (
      await send(`${fleet.urls.stripe}/v1/customers`, {
        method: "POST",
        headers: { authorization: "Bearer sk_test_emulates" },
        body: new URLSearchParams({ email: "upgraded@example.com" }),
      })
    ).status,
  ).toBe(200)
  currentNow += 2 * HOUR
  expect((await triggerAlarm(scope.name)).ok).toBe(true)
  const keys = (await bucket.list()).objects.map((o) => o.key)
  expect(keys).toEqual([`fleet/v2/${doId}`])
  expect((await admin(send, fleet, "delete")).status).toBe(200)
}, 30_000)

test("warm HTTP reads defer SQLite writes, while /healthz caches and unsigned misses throttle at edge", async () => {
  const fleet = await create(send)
  const scope = scopeFor(fleet)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)

  // Materialize fleet with a write.
  expect(
    (
      await send(`${fleet.urls.resend}/emails`, {
        method: "POST",
        headers: { authorization: "Bearer re_test", "content-type": "application/json" },
        body: JSON.stringify({
          from: "a@example.com",
          to: ["b@example.com"],
          subject: "Read test",
          text: "body",
        }),
      })
    ).status,
  ).toBe(200)

  const before = (await storage.exec("SELECT usage FROM fleet"))[0]?.usage as string
  const beforeDaily = JSON.parse(before).daily as number

  // Run 10 warm GETs -> zero SQLite UPDATE fleet writes.
  for (let i = 0; i < 10; i++) {
    expect(
      (await send(`${fleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } }))
        .status,
    ).toBe(200)
  }
  const after = (await storage.exec("SELECT usage FROM fleet"))[0]?.usage as string
  expect(JSON.parse(after).daily).toBe(beforeDaily)
  // Status still reflects accurate in-memory daily calls.
  const st = (await (await admin(send, fleet, "status")).json()) as { callsToday: number }
  expect(st.callsToday).toBe(beforeDaily + 10)

  // /healthz returns 200 repeatedly without error; dropping FLEETS isn't cached here in same env,
  // verify /block/<n> adaptive admission boundaries on Budget DO directly.
  const blockRes = await send(`${api}/block/4`, {
    headers: { "x-test-budget": "global", share: "share-block-test" },
  })
  expect(blockRes.status).toBe(204)
  expect(blockRes.headers.get("x-granted")).toBe("4")

  // Unsigned TCP keys sent directly, not through the relay, are refused before any object.
  const direct = await send(`${api}/v1/postgres`, {
    headers: {
      "x-test-tcp": "1",
      "x-test-source": "198.51.100.99",
      "x-emulates-fleet": createHash("sha256").update("bad-tcp-direct").digest("hex"),
    },
  })
  expect(((await direct.json()) as { status: number }).status).toBe(404)
  // Through the relay, unsigned 404 guessing throttles at 8 per client without hitting R2/DO past 8.
  for (let i = 0; i < 8; i++) {
    const guess = createHash("sha256").update(`bad-tcp-${i}`).digest("hex")
    const r = await send(`${api}/v1/postgres`, {
      headers: {
        "x-test-tcp": "1",
        "x-test-source": relay,
        "x-emulates-client": "198.51.100.99",
        "x-emulates-fleet": guess,
      },
    })
    expect(((await r.json()) as { status: number }).status).toBe(404)
  }
  const throttled = await send(`${api}/v1/postgres`, {
    headers: {
      "x-test-tcp": "1",
      "x-test-source": relay,
      "x-emulates-client": "198.51.100.99",
      "x-emulates-fleet": createHash("sha256").update("bad-tcp-9").digest("hex"),
    },
  })
  expect(((await throttled.json()) as { status: number }).status).toBe(429)

  // Cleanup
  expect((await admin(send, fleet, "delete")).status).toBe(200)
}, 30_000)

test("existing 45-day grants upgrade to deep sleep in forever mode, and vendor 404s do not poison fleets", async () => {
  const adGrant = await issue(signingKey, false, 0, true)
  expect(adGrant.id.startsWith("ad")).toBe(true)
  const adUrls = {
    stripe: `${api}/f/${adGrant.id}/stripe`,
  }
  const adScope = {
    name: `signed-${createHash("sha256").update(adGrant.id).digest("hex")}`,
  }
  const adStorage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", adScope)

  // Materialize existing 45-day fleet with data.
  const cusRes = await send(`${adUrls.stripe}/v1/customers`, {
    method: "POST",
    headers: { authorization: "Bearer sk_test_emulates" },
    body: new URLSearchParams({ email: "ad-upgrade@example.com" }),
  })
  expect(cusRes.status).toBe(200)

  // Cool past 1h -> upgrades to deep sleep (0 SQLite tables) and survives past 60 days.
  currentNow += 2 * HOUR
  expect((await triggerAlarm(adScope.name)).ok).toBe(true)
  expect(await userTables(adStorage)).toEqual([])
  await mf.unsafeEvictDurableObject("fleet", "Fleet", adScope)
  currentNow += 60 * DAY
  const listAd = await send(`${adUrls.stripe}/v1/customers`, {
    headers: { authorization: "Bearer sk_test_emulates" },
  })
  expect(listAd.status).toBe(200)
  expect(((await listAd.json()) as { data: { email: string }[] }).data[0]?.email).toBe(
    "ad-upgrade@example.com",
  )
  expect(
    (
      await send(`${api}/v1/fleets/${adGrant.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${adGrant.admin}` },
      })
    ).status,
  ).toBe(200)

  // Vendor 404 on a real unsigned 32-hex legacy fleet must NOT poison the fleet or trigger miss throttling.
  const unsignedSend: Send = (url, init) => {
    const headers = new Headers(init?.headers)
    headers.set("x-test-unsigned", "1")
    return send(url, { ...init, headers })
  }
  const leg = await create(unsignedSend)
  expect(leg.id).toMatch(/^[a-f0-9]{32}$/)
  for (let i = 0; i < 20; i++) {
    const missingCus = await unsignedSend(`${leg.urls.stripe}/v1/customers/cus_does_not_exist`, {
      headers: { authorization: "Bearer sk_test_emulates", "x-test-source": "198.51.100.77" },
    })
    expect(missingCus.status).toBe(404)
  }
  expect(
    (
      await unsignedSend(`${leg.urls.stripe}/v1/customers`, {
        headers: { authorization: "Bearer sk_test_emulates", "x-test-source": "198.51.100.77" },
      })
    ).status,
  ).toBe(200)
  expect((await admin(unsignedSend, leg, "delete")).status).toBe(200)

  // 16 missing legacy 32-hex IDs from one source return 404, 17th throttles with 429.
  const missSource = "198.51.100.88"
  for (let i = 0; i < 16; i++) {
    const fakeId = createHash("md5").update(`missing-http-${i}`).digest("hex")
    const r = await send(`${api}/f/${fakeId}/stripe/v1/customers`, {
      headers: { authorization: "Bearer sk_test_emulates", "x-test-source": missSource },
    })
    expect(r.status).toBe(404)
  }
  const fake17 = createHash("md5").update("missing-http-16").digest("hex")
  expect(
    (
      await send(`${api}/f/${fake17}/stripe/v1/customers`, {
        headers: { authorization: "Bearer sk_test_emulates", "x-test-source": missSource },
      })
    ).status,
  ).toBe(429)
}, 30_000)

test("parallel guesses cannot wake more objects than the miss cap, and a live fleet still answers", async () => {
  const unsignedSend: Send = (url, init) => {
    const headers = new Headers(init?.headers)
    headers.set("x-test-unsigned", "1")
    return send(url, { ...init, headers })
  }
  const fleet = await create(unsignedSend)
  const live = "198.51.100.123"
  const reads = await Promise.all(
    Array.from({ length: 24 }, () =>
      unsignedSend(`${fleet.urls.stripe}/v1/customers`, {
        headers: { authorization: "Bearer sk_test_emulates", "x-test-source": live },
      }).then((response) => response.status),
    ),
  )
  expect(reads.every((status) => status === 200)).toBe(true)

  const guessSource = "198.51.100.124"
  const guessed = await Promise.all(
    Array.from({ length: 40 }, (_, i) => {
      const fakeId = createHash("md5").update(`parallel-miss-${i}`).digest("hex")
      return send(`${api}/f/${fakeId}/stripe/v1/customers`, {
        headers: { authorization: "Bearer sk_test_emulates", "x-test-source": guessSource },
      }).then((response) => response.status)
    }),
  )
  const httpMisses = guessed.filter((status) => status === 404).length
  expect(httpMisses).toBeLessThanOrEqual(16)
  expect(httpMisses + guessed.filter((status) => status === 429).length).toBe(40)

  const client = "203.0.113.77"
  const tcp = await Promise.all(
    Array.from({ length: 20 }, async (_, i) => {
      const key = createHash("sha256").update(`parallel-tcp-${i}`).digest("hex")
      const response = await send(`${api}/v1/postgres`, {
        headers: {
          "x-test-tcp": "1",
          "x-test-source": relay,
          "x-emulates-client": client,
          "x-emulates-fleet": key,
        },
      })
      return ((await response.json()) as { status: number }).status
    }),
  )
  const tcpMisses = tcp.filter((status) => status === 404).length
  expect(tcpMisses).toBeLessThanOrEqual(8)
  expect(tcpMisses + tcp.filter((status) => status === 429).length).toBe(20)
  expect((await admin(unsignedSend, fleet, "delete")).status).toBe(200)
}, 30_000)

test("shard /charge, /r2-archive, and /tcp with x-include-second fail atomically without leaking partial quota", async () => {
  const shard = "tcp-a"
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: shard })
  // Initialize tables via /healthz.
  expect((await send(`${api}/healthz`, { headers: { "x-test-budget": shard } })).status).toBe(204)

  // /tcp with x-include-second fails atomically if seconds are exhausted (does not burn TCP calls).
  const day = Math.floor(currentNow / DAY)
  await storage.exec("INSERT INTO tcp VALUES(1,?,?,?)", day, 0, EXTENDED.seconds)
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name: shard })
  const deniedTcp = await send(`${api}/tcp`, {
    headers: { "x-test-budget": shard, "x-include-second": "1" },
  })
  expect(deniedTcp.status).toBe(429)
  expect((await storage.exec("SELECT calls FROM tcp WHERE id=1"))[0]?.calls).toBe(0)

  // Reset tcp and test /charge rollback when rows are exhausted.
  await storage.exec("DELETE FROM tcp")
  await storage.exec("INSERT INTO meters VALUES('rows',?,?)", day, ROWS)
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name: shard })
  const failedCharge = await send(`${api}/charge`, {
    method: "POST",
    headers: { "x-test-budget": shard, "content-type": "application/json" },
    body: JSON.stringify({
      activate: true,
      lease: { bytes: 32768, until: day + 14, prev: 0, prevUntil: 0 },
      rows: 64,
    }),
  })
  expect(failedCharge.status).toBe(429)
  expect(failedCharge.headers.get("x-charge-reason")).toBe("rows")
  // Neither leases nor activations were mutated!
  expect(await storage.exec("SELECT * FROM leases")).toEqual([])
  expect(await storage.exec("SELECT name FROM sqlite_master WHERE name='activations'")).toEqual([])

  // Test /r2-archive storage ceiling (ARCHIVE_STORAGE).
  await storage.exec("INSERT INTO r2_usage VALUES(1,?)", ARCHIVE_STORAGE)
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name: shard })
  const fullR2 = await send(`${api}/r2-archive`, {
    method: "POST",
    headers: { "x-test-budget": shard, "content-type": "application/json" },
    body: JSON.stringify({ bytes: 1024, prev: 0, permit: true }),
  })
  expect(fullR2.status).toBe(507)
}, 30_000)

// A random fleet can land on the same shard the quota test exhausted.
test("a full R2 archive preserves hot SQLite data during freeze", async () => {
  const fleet = await create(send)
  const fScope = scopeFor(fleet)
  const fShard = shardForFleet(fleet)
  const fShardStorage = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: fShard })
  expect(
    (
      await send(`${fleet.urls.stripe}/v1/customers`, {
        method: "POST",
        headers: { authorization: "Bearer sk_test_emulates" },
        body: new URLSearchParams({ email: "kept-hot@example.com" }),
      })
    ).status,
  ).toBe(200)
  await fShardStorage.exec(
    "INSERT INTO r2_usage VALUES(1,?) ON CONFLICT(id) DO UPDATE SET bytes=excluded.bytes",
    ARCHIVE_STORAGE,
  )
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name: fShard })
  currentNow += 2 * HOUR
  expect((await triggerAlarm(fScope.name)).ok).toBe(true)
  // SQLite kept intact and data readable!
  const fStorage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", fScope)
  expect(await fStorage.exec("SELECT name FROM sqlite_master WHERE name='fleet'")).toHaveLength(1)
  const kept = await send(`${fleet.urls.stripe}/v1/customers`, {
    headers: { authorization: "Bearer sk_test_emulates" },
  })
  expect(((await kept.json()) as { data: { email: string }[] }).data[0]?.email).toBe(
    "kept-hot@example.com",
  )
  await fShardStorage.exec("UPDATE r2_usage SET bytes=0 WHERE id=1")
  expect((await admin(send, fleet, "delete")).status).toBe(200)
}, 30_000)

test("deep-sleep partial and full reset, crash-safe DELETE, warm 32-read/120-min persistence, and edge /healthz + webhook limits", async () => {
  // 1. Deep-sleep partial and full reset across namespaces.
  const fleet = await create(send)
  const scope = scopeFor(fleet)
  const shardName = shardForFleet(fleet)
  const bucket = await mf.getR2Bucket("FLEET_ARCHIVE", "fleet")
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)
  const shardStorage = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", {
    name: shardName,
  })
  expect(
    (
      await send(`${fleet.urls.stripe}/v1/customers`, {
        method: "POST",
        headers: { authorization: "Bearer sk_test_emulates", [namespace]: "one" },
        body: new URLSearchParams({ email: "one@example.com" }),
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await send(`${fleet.urls.resend}/emails`, {
        method: "POST",
        headers: {
          authorization: "Bearer re_test",
          "content-type": "application/json",
          [namespace]: "two",
        },
        body: JSON.stringify({
          from: "a@example.com",
          to: ["b@example.com"],
          subject: "Sibling",
          text: "Body",
        }),
      })
    ).status,
  ).toBe(200)
  currentNow += 2 * HOUR
  expect((await triggerAlarm(scope.name)).ok).toBe(true)
  expect((await bucket.list()).objects).toHaveLength(1)
  expect(await userTables(storage)).toEqual([])

  // Resetting namespace "one" promotes "two", deletes old R2 object, and frees r2_usage.
  expect((await admin(send, fleet, "reset", "one")).status).toBe(200)
  expect((await bucket.list()).objects).toHaveLength(0)
  expect(
    ((await shardStorage.exec("SELECT bytes FROM r2_usage WHERE id=1"))[0] as { bytes: number })
      .bytes,
  ).toBe(0)
  expect(
    (
      (
        await (
          await send(`${fleet.urls.stripe}/v1/customers`, {
            headers: { authorization: "Bearer sk_test_emulates", [namespace]: "one" },
          })
        ).json()
      ).data as unknown[]
    ).length,
  ).toBe(0)
  expect(
    (
      (
        await (
          await send(`${fleet.urls.resend}/emails`, {
            headers: { authorization: "Bearer re_test", [namespace]: "two" },
          })
        ).json()
      ).data as { subject: string }[]
    )[0]?.subject,
  ).toBe("Sibling")

  // Re-freeze past 24h cooldown, then full-reset remaining namespace "two" -> returns to finite 7d expiry.
  currentNow += 25 * HOUR
  expect((await triggerAlarm(scope.name)).ok).toBe(true)
  expect((await bucket.list()).objects).toHaveLength(1)
  expect((await admin(send, fleet, "reset", "two")).status).toBe(200)
  currentNow += 8 * DAY
  expect((await triggerAlarm(scope.name)).ok).toBe(true)
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scope)
  expect((await admin(send, fleet, "status")).status).toBe(404)

  // 2. Crash-safe DELETE on deep-sleeping fleet when R2 delete fails transiently.
  const crashFleet = await create(send)
  const crashScope = scopeFor(crashFleet)
  const crashStorage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", crashScope)
  expect(
    (
      await send(`${crashFleet.urls.stripe}/v1/customers`, {
        method: "POST",
        headers: { authorization: "Bearer sk_test_emulates" },
        body: new URLSearchParams({ email: "crash@example.com" }),
      })
    ).status,
  ).toBe(200)
  currentNow += 2 * HOUR
  expect((await triggerAlarm(crashScope.name)).ok).toBe(true)
  expect((await bucket.list()).objects).toHaveLength(1)

  const failedDelete = await send(`${api}/v1/fleets/${crashFleet.id}`, {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${crashFleet.adminToken}`,
      "x-test-fail-r2-delete": "1",
    },
  })
  expect(failedDelete.status).toBe(503)
  // Fleet is retired locally even though R2 object still exists -> cannot resurrect (unhandled throw also evicts DO).
  await mf.unsafeEvictDurableObject("fleet", "Fleet", crashScope).catch(() => {})
  expect(
    (
      await send(`${crashFleet.urls.stripe}/v1/customers`, {
        headers: { authorization: "Bearer sk_test_emulates" },
      })
    ).status,
  ).toBe(404)
  expect((await admin(send, crashFleet, "status")).status).toBe(404)
  expect((await bucket.list()).objects).toHaveLength(1)
  // Scheduled retry alarm finishes erasing R2 object, releases r2_usage, and clears retired table.
  currentNow += 2 * HOUR
  await mf.unsafeEvictDurableObject("fleet", "Fleet", crashScope)
  expect((await triggerAlarm(crashScope.name)).ok).toBe(true)
  expect((await bucket.list()).objects).toHaveLength(0)
  const crashShard = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", {
    name: shardForFleet(crashFleet),
  })
  expect(
    ((await crashShard.exec("SELECT bytes FROM r2_usage WHERE id=1"))[0] as { bytes: number })
      .bytes,
  ).toBe(0)
  currentNow += 8 * DAY
  expect((await triggerAlarm(crashScope.name)).ok).toBe(true)
  expect(await userTables(crashStorage)).toEqual([])

  // 3. Warm HTTP read 32-read batch flush and 120/min persistence across eviction.
  const limitFleet = await create(send)
  const limitScope = scopeFor(limitFleet)
  const limitStorage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", limitScope)
  expect(
    (
      await send(`${limitFleet.urls.resend}/emails`, {
        method: "POST",
        headers: { authorization: "Bearer re_test", "content-type": "application/json" },
        body: JSON.stringify({
          from: "a@example.com",
          to: ["b@example.com"],
          subject: "Flush32",
          text: "body",
        }),
      })
    ).status,
  ).toBe(200)
  const readMail = () =>
    send(`${limitFleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } })
  for (let i = 0; i < 31; i++) expect((await readMail()).status).toBe(200)
  expect(
    JSON.parse((await limitStorage.exec("SELECT usage FROM fleet"))[0]?.usage as string).daily,
  ).toBe(1)
  // 32nd unflushed read flushes daily counter to SQLite.
  expect((await readMail()).status).toBe(200)
  expect(
    JSON.parse((await limitStorage.exec("SELECT usage FROM fleet"))[0]?.usage as string).daily,
  ).toBe(33)

  // Advance to fresh minute and hit 120/min ceiling -> 121st fails even after eviction.
  currentNow += 61_000
  for (let i = 0; i < 120; i++) expect((await readMail()).status).toBe(200)
  await mf.unsafeEvictDurableObject("fleet", "Fleet", limitScope)
  expect((await readMail()).status).toBe(429)
  expect((await admin(send, limitFleet, "delete")).status).toBe(200)

  // 4. /healthz 10s coalesced cache & SOURCE_LIMIT on /v1/sponsors and /v1/allowance.
  const probesBefore = (
    (await (await send(`${api}/_test/health-probes`)).json()) as {
      healthProbes: number
    }
  ).healthProbes
  for (let i = 0; i < 5; i++) expect((await send(`${api}/healthz`)).status).toBe(200)
  const probesCached = (
    (await (await send(`${api}/_test/health-probes`)).json()) as {
      healthProbes: number
    }
  ).healthProbes
  expect(probesCached - probesBefore).toBe(1)
  expect((await send(`${api}/healthz`, { headers: { "x-test-no-fleets": "1" } })).status).toBe(503)
  currentNow += 11_000
  expect((await send(`${api}/healthz`)).status).toBe(200)
  const probesAfter = (
    (await (await send(`${api}/_test/health-probes`)).json()) as {
      healthProbes: number
    }
  ).healthProbes
  expect(probesAfter - probesCached).toBe(1)

  for (let i = 0; i < 2; i++)
    expect(
      (
        await send(`${api}/v1/sponsors`, {
          method: "POST",
          headers: { "x-test-tight": "1", "x-test-source": "198.51.100.201" },
        })
      ).status,
    ).toBe(403)
  expect(
    (
      await send(`${api}/v1/sponsors`, {
        method: "POST",
        headers: { "x-test-tight": "1", "x-test-source": "198.51.100.201" },
      })
    ).status,
  ).toBe(429)

  for (let i = 0; i < 2; i++)
    expect(
      (
        await send(`${api}/v1/allowance`, {
          method: "POST",
          headers: { "x-test-tight": "1", "x-test-source": "198.51.100.202" },
        })
      ).status,
    ).toBe(403)
  expect(
    (
      await send(`${api}/v1/allowance`, {
        method: "POST",
        headers: { "x-test-tight": "1", "x-test-source": "198.51.100.202" },
      })
    ).status,
  ).toBe(429)
}, 30_000)

test("Postgres commits are durable before acknowledgement, peers park idle, and deep-sleep read + sibling promotion", async () => {
  const db = new Database(":memory:")
  const adminBytes = Buffer.from(createHash("sha256").update("pg-admin").digest())
  db.run("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
  db.run("INSERT INTO fleet VALUES (?, ?, ?)", [
    adminBytes,
    Date.now(),
    JSON.stringify({ ...initialState(), namespaces: ["default"], retentionDays: 0 }),
  ])
  const r2Store = new Map<string, { data: ArrayBuffer; customMetadata?: Record<string, string> }>()
  let sqlWrites = 0
  const storage = {
    async sync() {},
    async setAlarm() {},
    async deleteAll() {
      db.run("DROP TABLE IF EXISTS emulates_fleet")
      db.run("DROP TABLE IF EXISTS fleet")
    },
    async deleteAlarm() {},
    transactionSync<T>(fn: () => T) {
      return db.transaction(fn)()
    },
    sql: {
      exec(sql: string, ...args: (string | number | ArrayBuffer)[]) {
        const rows = db
          .query(sql)
          .all(...args.map((v) => (typeof v === "object" ? new Uint8Array(v) : v))) as Record<
          string,
          unknown
        >[]
        if (/^(INSERT|UPDATE|DELETE)/.test(sql))
          sqlWrites += Number((db.query("select changes() n").get() as { n: number }).n)
        return Object.assign(rows, { one: () => rows[0], toArray: () => rows })
      },
    },
  }
  const ctx = {
    id: { toString: () => "pg-optimize-do-id" },
    waitUntil() {},
    storage,
  } as unknown as DurableObjectState
  const archiveEnv = {
    ARCHIVE_MIN_BYTES: "1",
    FLEET_RETENTION_DAYS: "forever",
    FLEET_SIGNING_KEY: signingKey,
    BUDGET: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
    FLEET_ARCHIVE: {
      async put(k: string, v: ArrayBuffer, o?: { customMetadata?: Record<string, string> }) {
        r2Store.set(k, {
          data: v,
          ...(o?.customMetadata ? { customMetadata: o.customMetadata } : {}),
        })
      },
      async get(k: string) {
        const entry = r2Store.get(k)
        return entry
          ? {
              size: entry.data.byteLength,
              ...(entry.customMetadata ? { customMetadata: entry.customMetadata } : {}),
              arrayBuffer: async () => entry.data,
            }
          : null
      },
      async delete(k: string) {
        r2Store.delete(k)
      },
    },
  } as unknown as ArchiveEnv

  function pgPacket(sql?: string) {
    const body = Buffer.from(
      sql === undefined ? "\0\x03\0\0user\0postgres\0database\0postgres\0\0" : `${sql}\0`,
    )
    const frame = Buffer.alloc(body.length + (sql === undefined ? 4 : 5))
    if (sql !== undefined) frame[0] = 81
    frame.writeInt32BE(body.length + 4, sql === undefined ? 0 : 1)
    body.copy(frame, frame.length - body.length)
    return frame
  }

  async function dial(server: Awaited<ReturnType<typeof openPostgres>>) {
    let done: ((b: Buffer) => void) | undefined
    let buf = Buffer.alloc(0)
    let pos = 0
    let idleCount = 0
    const finish = () => {
      if (!done || !buf.length) return
      const out = buf
      buf = Buffer.alloc(0)
      pos = 0
      const cb = done
      done = undefined
      cb(out)
    }
    const peer = server.connect({
      write(b) {
        buf = Buffer.concat([buf, Buffer.from(b)])
        while (pos + 5 <= buf.length) {
          const type = buf[pos]
          const len = buf.readInt32BE(pos + 1)
          if (pos + 1 + len > buf.length) break
          pos += 1 + len
          if (type === 90) {
            finish()
            break
          }
        }
      },
      idle() {
        idleCount++
        finish()
      },
      end() {
        finish()
      },
    })
    const query = async (sql?: string) => {
      buf = Buffer.alloc(0)
      pos = 0
      const data = await new Promise<Buffer>((resolve) => {
        done = resolve
        peer.input(pgPacket(sql))
      })
      for (let i = 0; i < data.length; i += 1 + data.readInt32BE(i + 1))
        if (data[i] === 69) throw Error(data.toString())
      return data
    }
    await query()
    return {
      query,
      idleCount: () => idleCount,
      close() {
        peer.close()
      },
    }
  }

  const server = await openPostgres(ctx)
  const c1 = await dial(server)
  const c2 = await dial(server)
  await c1.query("create table items (id int primary key, name text)")
  // Grow snapshot past 32 KiB and prime MBDJ journal mode before measuring append coalescing.
  await c1.query(
    "insert into items select i, repeat('x',128) || i from generate_series(1,300) as g(i)",
  )
  await c1.query("update items set name='prime' where id=1")
  // Every acknowledged commit is already in SQLite when the client sees it: one
  // bounded journal chunk row plus the fleet row, never a buffer a crash could drop.
  const idleBefore1 = c1.idleCount()
  const idleBefore2 = c2.idleCount()
  for (let i = 0; i < 18; i++) {
    sqlWrites = 0
    await c1.query(`update items set name='v-${i - 8}' where id=1`)
    expect(sqlWrites).toBe(2)
  }
  await c2.query("select 1")
  // Idle follows ReadyForQuery on the next turn; nothing waits on a journal timer.
  await Bun.sleep(20)
  expect(c1.idleCount()).toBeGreaterThan(idleBefore1)
  expect(c2.idleCount()).toBeGreaterThan(idleBefore2)

  // Simulate a crash: no close, no timers, no flush. A fresh engine on the same
  // storage must see the last acknowledged commit.
  const recovered = await openPostgres(ctx)
  const after = await dial(recovered)
  expect((await after.query("select name from items where id=1")).includes("v-9")).toBe(true)
  after.close()
  recovered.close()
  expect((await c2.query("select name from items where id=1")).includes("v-9")).toBe(true)
  c1.close()
  c2.close()
  server.close()

  // Add a sibling HTTP partition alongside Postgres, deep-sleep into R2, verify cold read + promotion.
  const siblingBytes = new TextEncoder().encode('{"sibling":true}')
  documents(storage as never).write("default/stripe", siblingBytes)
  const rawRow = db.query("SELECT usage FROM fleet").get() as { usage: string }
  const usage = JSON.parse(rawRow.usage)
  usage.sizes["default/stripe"] = siblingBytes.length
  usage.hashes["default/stripe"] = createHash("sha256").update(siblingBytes).digest("hex")
  db.run("UPDATE fleet SET usage=?", [JSON.stringify(usage)])

  const freezer = new Archive(storage as never, archiveEnv, "pg-optimize-do-id")
  const res = await freezer.freeze(usage, adminBytes, Date.now(), true)
  expect(res?.deepSlept).toBe(true)
  await storage.deleteAll()
  expect(r2Store.size).toBe(1)

  // Deep-sleep Postgres read-only wake leaves SQLite empty (0 tables).
  sqlWrites = 0
  const coldServer = await openPostgres(
    ctx,
    new Archive(storage as never, archiveEnv, "pg-optimize-do-id"),
  )
  const reader = await dial(coldServer)
  expect((await reader.query("select name from items where id=1")).includes("v-9")).toBe(true)
  expect(sqlWrites).toBe(0)
  expect(db.query("SELECT name FROM sqlite_master").all()).toEqual([])

  // Mutating cold Postgres promotes Postgres AND preserves sibling "default/stripe" in SQLite.
  await reader.query("update items set name='promoted-pg' where id=1")
  reader.close()
  coldServer.close()
  expect(
    db.query("SELECT name FROM sqlite_master WHERE name IN ('fleet','emulates_fleet')").all(),
  ).toHaveLength(2)
  expect(documents(storage as never).read("default/stripe")).toEqual(siblingBytes)

  const check = await openPostgres(
    ctx,
    new Archive(storage as never, archiveEnv, "pg-optimize-do-id"),
  )
  const verifierClient = await dial(check)
  expect(
    (await verifierClient.query("select name from items where id=1")).includes("promoted-pg"),
  ).toBe(true)
  verifierClient.close()
  check.close()
  db.close()
})

test("legacy 2-column retired table cleans up cleanly without leaking", async () => {
  const fleet = await create(send)
  const scope = scopeFor(fleet)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)
  expect(
    (await send(`${fleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } }))
      .status,
  ).toBe(200)
  await storage.exec("DROP TABLE fleet")
  await storage.exec("DROP TABLE IF EXISTS retired")
  await storage.exec("CREATE TABLE retired(until INTEGER, pending INTEGER)")
  await storage.exec("INSERT INTO retired VALUES(?, 0)", currentNow - 1000)
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scope)
  expect((await triggerAlarm(scope.name)).ok).toBe(true)
  expect(await userTables(storage)).toEqual([])
})

test("85% R2 soft reserve protects existing forever fleets while guiding new work to ?ephemeral=1", async () => {
  const existing = await create(send)
  const scope = scopeFor(existing)
  const shard = shardForFleet(existing)
  const bucket = await mf.getR2Bucket("FLEET_ARCHIVE", "fleet")
  const shardStorage = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: shard })
  expect(
    (
      await send(`${existing.urls.stripe}/v1/customers`, {
        method: "POST",
        headers: { authorization: "Bearer sk_test_emulates" },
        body: new URLSearchParams({ email: "existing-side-project@example.com" }),
      })
    ).status,
  ).toBe(200)
  currentNow += 2 * HOUR
  expect((await triggerAlarm(scope.name)).ok).toBe(true)
  expect((await bucket.list()).objects).toHaveLength(1)

  // Fill all 16 shards past 85% ARCHIVE_SOFT_RESERVE (leaving headroom below ARCHIVE_STORAGE).
  for (const digit of "0123456789abcdef") {
    const name = `tcp-${digit}`
    expect((await send(`${api}/healthz`, { headers: { "x-test-budget": name } })).status).toBe(204)
    const s = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name })
    await s.exec(
      "INSERT INTO r2_usage VALUES(1,?) ON CONFLICT(id) DO UPDATE SET bytes=excluded.bytes",
      ARCHIVE_SOFT_RESERVE,
    )
    await mf.unsafeEvictDurableObject("fleet", "Budget", { name })
  }

  // Brand-new permanent R2 upload is refused with 507, while existing archive growth inside reserved 15% succeeds.
  const newUploadDenied = await send(`${api}/r2-archive`, {
    method: "POST",
    headers: { "x-test-budget": shard, "content-type": "application/json" },
    body: JSON.stringify({ bytes: 2048, prev: 0, permit: true }),
  })
  expect(newUploadDenied.status).toBe(507)
  expect(newUploadDenied.headers.get("x-charge-reason")).toBe("r2-storage")

  const growthAllowed = await send(`${api}/r2-archive`, {
    method: "POST",
    headers: { "x-test-budget": shard, "content-type": "application/json" },
    body: JSON.stringify({ bytes: 4096, prev: 2048, permit: true }),
  })
  expect(growthAllowed.status).toBe(204)

  // Brand-new forever fleet activation fails closed with helpful ?ephemeral=1 guidance.
  const blocked = await create(send)
  const attempt = await send(`${blocked.urls.stripe}/v1/customers`, {
    method: "POST",
    headers: { authorization: "Bearer sk_test_emulates" },
  })
  expect(attempt.status).toBe(507)
  expect(await attempt.text()).toContain("?ephemeral=1")

  // Ephemeral ?ephemeral=1 creation + writes continue unimpeded, and existing forever fleet still wakes, mutates, and re-freezes!
  const eph = (await (
    await send(`${api}/v1/fleets?ephemeral=1`, { method: "POST" })
  ).json()) as Fleet
  expect(
    (
      await send(`${eph.urls.stripe}/v1/customers`, {
        method: "POST",
        headers: { authorization: "Bearer sk_test_emulates" },
        body: new URLSearchParams({ email: "eph@example.com" }),
      })
    ).status,
  ).toBe(200)

  expect(
    (
      await send(`${existing.urls.stripe}/v1/customers`, {
        method: "POST",
        headers: { authorization: "Bearer sk_test_emulates" },
        body: new URLSearchParams({ email: "kept-growing@example.com" }),
      })
    ).status,
  ).toBe(200)
  currentNow += 25 * HOUR
  expect((await triggerAlarm(scope.name)).ok).toBe(true)
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scope)
  const woke = await send(`${existing.urls.stripe}/v1/customers`, {
    headers: { authorization: "Bearer sk_test_emulates" },
  })
  expect(woke.status).toBe(200)
  expect(((await woke.json()) as { data: unknown[] }).data).toHaveLength(2)
  expect(
    ((await shardStorage.exec("SELECT bytes FROM r2_usage WHERE id=1"))[0] as { bytes: number })
      .bytes,
  ).toBeGreaterThan(ARCHIVE_SOFT_RESERVE)
}, 30_000)

test("daily R2 growth cap bounds net growth without blocking shrinks, and archive backoff scales 1d->3d->7d", async () => {
  const shard = "tcp-b"
  expect((await send(`${api}/healthz`, { headers: { "x-test-budget": shard } })).status).toBe(204)
  const s = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: shard })
  await s.exec("INSERT INTO r2_usage VALUES(1, 0) ON CONFLICT(id) DO UPDATE SET bytes=0")

  expect(4_500_000 + 4_000_000).toBeGreaterThan(ARCHIVE_DAILY_GROWTH)
  const first = await send(`${api}/r2-archive`, {
    method: "POST",
    headers: { "x-test-budget": shard, "content-type": "application/json" },
    body: JSON.stringify({ bytes: 4_500_000, prev: 0, permit: true }),
  })
  expect(first.status).toBe(204)

  const capped = await send(`${api}/r2-archive`, {
    method: "POST",
    headers: { "x-test-budget": shard, "content-type": "application/json" },
    body: JSON.stringify({ bytes: 4_000_000, prev: 0, permit: true }),
  })
  expect(capped.status).toBe(429)
  expect(capped.headers.get("x-charge-reason")).toBe("r2-growth")

  // Re-freeze without growth (<= prev) is not blocked by daily net growth limit.
  const shrink = await send(`${api}/r2-archive`, {
    method: "POST",
    headers: { "x-test-budget": shard, "content-type": "application/json" },
    body: JSON.stringify({ bytes: 500, prev: 600, permit: true }),
  })
  expect(shrink.status).toBe(204)

  // Exponential backoff bounds retries for persistently un-archivable hot objects.
  const now = Date.UTC(2026, 11, 15, 12, 0, 0)
  const dayStart = Math.floor(now / DAY)
  const r1 = archiveRetryAt(now - 6 * HOUR, now, "fleet0000")
  const r3 = archiveRetryAt(now - 5 * DAY, now, "fleet0000")
  const r7 = archiveRetryAt(now - 14 * DAY, now, "fleet0000")
  expect(Math.floor(r1 / DAY) - dayStart).toBe(1)
  expect(Math.floor(r3 / DAY) - dayStart).toBe(3)
  expect(Math.floor(r7 / DAY) - dayStart).toBe(7)
  // TCP constant tightened and proportional share check aligns cleanly.
  expect(TCP_CALLS).toBe(2_048)
})

test("cross-UTC-month Budget auto-recovery resets budget>0 pauses cleanly while keeping budget=0 closed", async () => {
  const push = (percent: number, budget: number, spent: number, offset: number) =>
    send(`${api}/v1/allowance`, {
      method: "POST",
      headers: { "x-allowance": String(percent), authorization: `Bearer ${credential}` },
      body: JSON.stringify({
        updated: currentNow + offset,
        goal: 30000,
        base: budget,
        ceiling: budget,
        fixed: budget > 0 ? 900 : 0,
        lag: 0,
        product: percent === 0 ? 10000 : 0,
        metered: 0,
        verified: { spent, asOf: currentNow, gbSeconds: percent === 0 ? 400000 : 0 },
      }),
    })

  // Same-month spending pause (percent = 0, budget = 2500) blocks new fleets.
  expect((await push(0, 2500, 2500, 0)).status).toBe(204)
  expect(
    (await (await send(`${api}/v1/transparency`)).json()) as { percent: number },
  ).toMatchObject({
    percent: 0,
  })
  expect((await send(`${api}/v1/fleets`, { method: "POST" })).status).toBe(429)

  // Backdate public_report row 1 on global + tcp shards to previous UTC month (2026-11), evict DOs -> self-heals to 100%!
  const prevMonthTs = Date.UTC(2026, 10, 15, 12, 0, 0)
  for (const name of ["global", "tcp-0"]) {
    const s = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name })
    await s.exec("UPDATE public_report SET updated=? WHERE id=1", prevMonthTs)
    await mf.unsafeEvictDurableObject("fleet", "Budget", { name })
  }
  currentNow += 61_000
  expect(
    (await (await send(`${api}/v1/transparency`)).json()) as { percent: number },
  ).toMatchObject({ percent: 100 })
  expect((await send(`${api}/v1/fleets`, { method: "POST" })).status).toBe(201)

  // Intentional zero-budget pause (budget = 0) MUST stay 0 even across UTC month boundary.
  expect((await push(0, 0, 0, 10)).status).toBe(204)
  const g = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: "global" })
  await g.exec("UPDATE public_report SET updated=? WHERE id=1", prevMonthTs)
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name: "global" })
  currentNow += 61_000
  expect(
    (await (await send(`${api}/v1/transparency`)).json()) as { percent: number },
  ).toMatchObject({ percent: 0 })
  expect((await send(`${api}/v1/fleets`, { method: "POST" })).status).toBe(429)
}, 30_000)

test("cloud-init VM hardening bounds disk/kernel growth and stays well under 64 KB metadata limit", async () => {
  const script = await readFile(join(import.meta.dir, "../../../infra/tcp/cloud-init.sh"), "utf8")
  expect(Buffer.byteLength(script)).toBeLessThan(64_000)
  for (const directive of [
    "SystemMaxUse=64M",
    "RuntimeMaxUse=32M",
    "MaxRetentionSec=14day",
    'Unattended-Upgrade::Remove-Unused-Kernel-Packages "true"',
    'Unattended-Upgrade::Automatic-Reboot "true"',
    "apt-get clean",
    "kernel.panic = 10",
    "MemoryMax=320M",
  ])
    expect(script).toContain(directive)
})

test("deep-sleep Postgres promotion preserves state.namespaces and handles key rotation", async () => {
  const { MAX_HEADER } = await import("../src/archive.js")
  const db = new Database(":memory:")
  const adminBytes = Buffer.from(createHash("sha256").update("pg-ns-admin").digest())
  const r2Store = new Map<string, { data: ArrayBuffer; customMetadata?: Record<string, string> }>()
  const storage = {
    async sync() {},
    async setAlarm() {},
    async deleteAll() {
      db.run("DROP TABLE IF EXISTS emulates_fleet")
      db.run("DROP TABLE IF EXISTS fleet")
    },
    async deleteAlarm() {},
    transactionSync<T>(fn: () => T) {
      return db.transaction(fn)()
    },
    sql: {
      exec(sql: string, ...args: (string | number | ArrayBuffer)[]) {
        const rows = db
          .query(sql)
          .all(...args.map((v) => (typeof v === "object" ? new Uint8Array(v) : v))) as Record<
          string,
          unknown
        >[]
        return Object.assign(rows, { one: () => rows[0], toArray: () => rows })
      },
    },
  }
  const ctx = {
    id: { toString: () => "pg-ns-do-id" },
    waitUntil() {},
    storage,
  } as unknown as DurableObjectState
  const oldKey = "old-archive-signing-key-at-least-32-chars-aa"
  const newKey = "new-archive-signing-key-at-least-32-chars-bb"
  const makeEnv = (primary: string, previous?: string) =>
    ({
      ARCHIVE_MIN_BYTES: "1",
      FLEET_RETENTION_DAYS: "forever",
      FLEET_SIGNING_KEY: primary,
      ...(previous ? { FLEET_PREVIOUS_SIGNING_KEYS: previous } : {}),
      BUDGET: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
      FLEET_ARCHIVE: {
        async put(k: string, v: ArrayBuffer, o?: { customMetadata?: Record<string, string> }) {
          r2Store.set(k, {
            data: v,
            ...(o?.customMetadata ? { customMetadata: o.customMetadata } : {}),
          })
        },
        async get(k: string) {
          const entry = r2Store.get(k)
          return entry
            ? {
                size: entry.data.byteLength,
                ...(entry.customMetadata ? { customMetadata: entry.customMetadata } : {}),
                arrayBuffer: async () => entry.data,
              }
            : null
        },
        async delete(k: string) {
          r2Store.delete(k)
        },
      },
    }) as unknown as ArchiveEnv

  // Fleet deep-sleeps with ONLY non-default namespace ("app/stripe").
  db.run("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
  const appBytes = new TextEncoder().encode('{"ok":true}')
  documents(storage as never).write("app/stripe", appBytes)
  const usage = {
    ...initialState(),
    retentionDays: 0,
    namespaces: ["app"],
    sizes: { "app/stripe": appBytes.length },
    hashes: { "app/stripe": createHash("sha256").update(appBytes).digest("hex") },
  }
  db.run("INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)", [
    adminBytes,
    Date.now(),
    JSON.stringify(usage),
  ])
  const oldArchive = new Archive(storage as never, makeEnv(oldKey), "pg-ns-do-id")
  expect((await oldArchive.freeze(usage, adminBytes, Date.now(), true))?.deepSlept).toBe(true)
  await storage.deleteAll()
  // Key rotation: new primary key + old key in FLEET_PREVIOUS_SIGNING_KEYS reads archive cleanly.
  const rotatedArchive = new Archive(storage as never, makeEnv(newKey, oldKey), "pg-ns-do-id")
  const loaded = await rotatedArchive.loadDeep()
  expect(loaded?.usage.namespaces).toEqual(["app"])
  // Archive without matching key fails closed.
  const wrongArchive = new Archive(storage as never, makeEnv(newKey), "pg-ns-do-id")
  await expect(wrongArchive.loadDeep()).rejects.toThrow("Archive authenticity mismatch")
  // Writing via Postgres must add "default" to state.namespaces so readState() stays valid.
  const pgServer = await openPostgres(ctx, rotatedArchive)
  let buf = Buffer.alloc(0)
  let finish: (() => void) | undefined
  const peer = pgServer.connect({
    write(b) {
      buf = Buffer.concat([buf, Buffer.from(b)])
      if (buf.includes(90)) finish?.()
    },
    idle() {},
    end() {
      finish?.()
    },
  })
  const sendPg = async (sql?: string, dbName = "postgres") => {
    buf = Buffer.alloc(0)
    const body = Buffer.from(
      sql === undefined ? `\0\x03\0\0user\0postgres\0database\0${dbName}\0\0` : `${sql}\0`,
    )
    const frame = Buffer.alloc(body.length + (sql === undefined ? 4 : 5))
    if (sql !== undefined) frame[0] = 81
    frame.writeInt32BE(body.length + 4, sql === undefined ? 0 : 1)
    body.copy(frame, frame.length - body.length)
    await new Promise<void>((resolve) => {
      finish = resolve
      peer.input(frame)
    })
    return buf
  }
  await sendPg()
  await sendPg("CREATE TABLE notes (id int)")
  await sendPg("CREATE DATABASE shadow")
  peer.close()
  pgServer.close()
  const row = db.query("SELECT usage FROM fleet").get() as { usage: string }
  const after = JSON.parse(row.usage)
  expect(after.namespaces).toContain("default")
  expect(after.namespaces).toContain("app")
  expect(MAX_HEADER).toBe(262_144)

  // Reopen and connect directly to the created shadow database.
  const reopened = await openPostgres(
    ctx,
    new Archive(storage as never, makeEnv(newKey, oldKey), "pg-ns-do-id"),
  )
  let shadowBuf = Buffer.alloc(0)
  let shadowFinish: (() => void) | undefined
  const shadowPeer = reopened.connect({
    write(b) {
      shadowBuf = Buffer.concat([shadowBuf, Buffer.from(b)])
      if (shadowBuf.includes(90)) shadowFinish?.()
    },
    idle() {},
    end() {
      shadowFinish?.()
    },
  })
  const runShadow = async (sql?: string) => {
    shadowBuf = Buffer.alloc(0)
    const body = Buffer.from(
      sql === undefined ? "\0\x03\0\0user\0postgres\0database\0shadow\0\0" : `${sql}\0`,
    )
    const frame = Buffer.alloc(body.length + (sql === undefined ? 4 : 5))
    if (sql !== undefined) frame[0] = 81
    frame.writeInt32BE(body.length + 4, sql === undefined ? 0 : 1)
    body.copy(frame, frame.length - body.length)
    await new Promise<void>((resolve) => {
      shadowFinish = resolve
      shadowPeer.input(frame)
    })
    return shadowBuf
  }
  expect((await runShadow()).toString()).not.toContain("does not exist")
  expect((await runShadow("SELECT current_database()")).toString()).toContain("shadow")
  shadowPeer.close()
  reopened.close()
  db.close()
})

test("Fleet.alarm returns cleanly on corrupt/future FleetState without throwing", async () => {
  const fleet = await create(send)
  const scope = scopeFor(fleet)
  // Materialize the lazy signed fleet row first.
  expect(
    (await send(`${fleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } }))
      .status,
  ).toBe(200)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)
  await storage.exec("UPDATE fleet SET usage=?", JSON.stringify({ format: "future/v99" }))
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scope)
  expect((await triggerAlarm(scope.name)).status).toBe(200)
  // Corrupt state stays intact (not deleted) until the owner decides.
  const rows = await storage.exec("SELECT usage FROM fleet")
  expect(rows).toHaveLength(1)
  expect((await admin(send, fleet, "delete")).status).toBe(200)
})
