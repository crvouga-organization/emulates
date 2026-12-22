import { Database as SqliteDb } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash, createHmac } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import type { DurableObjectState } from "@cloudflare/workers-types"
import { durableObjectStorage } from "@crvouga/emulates-fleet/cloudflare"
import { createRuntime as createOAuthRuntime } from "@crvouga/emulates-service-oauth"
import { Miniflare } from "miniflare"
import { Archive, type ArchiveEnv, keyId } from "../src/archive.js"
import { browserOrigins, browserServices, browserTarget } from "../src/browser.js"
import {
  authorize,
  isFleetId,
  isSignedId,
  issuableTemplates,
  issue,
  isUnsignedId,
  templates,
  verify,
} from "../src/capability.js"
import { decodeImage, openPostgres } from "../src/postgres.js"
import { documents, initialState, readState } from "../src/state.js"
import { RELAY_MAX_FRAME_BYTES, TcpSessions } from "../src/tcp.js"
import templatesV1 from "../src/templates-v1.json" with { type: "json" }
import { evictObject } from "./evict.js"
import { admin, api, create, type Fleet, namespace, type Send } from "./smoke.js"

const HOUR = 3_600_000
const initialNow = Date.UTC(2026, 11, 20, 12, 0, 0)
const signingKey = "primary-signing-key-0123456789abcdef0123456789abcdef"
const previousSigningKey = "previous-signing-key-abcdef0123456789abcdef0123456789"
const credential = crypto.randomUUID().replaceAll("-", "").repeat(2)
const verifier = createHash("sha256").update(credential).digest("hex")
const relay = "198.51.100.7"

const HOSTED_V1_SHA = "e394aec1eac01657171a33f2f3ad5d099aec3e6cebdc16f46e398ddaff22971a"
const HOSTED_V1_EXT_SHA = "eb4838673d961218b6f770b484ce7d1fe6538e7c40dc68405615bdd3206998f6"
const TEMPLATE_SHAS: Record<string, string> = {
  empty: "06b8872063318bed4cc9f61f60764f9e0f0e4a03c245680ade9ec8fea585f095",
  extensions: "6c078c1738c2b6cab07be59664ab33867ee51ff553a1005b43155b424619f54b",
  notes: "ba137f4e38cf525ed5403737e6ebeb28d2328fe5b397cb297360d3bd8ccdd12e",
  demo: "023e041091e2bb7cca8646f057818a8118892283b5b28beb68249959354742cf",
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")

const edge = `
import worker, { Fleet as FleetImpl, Budget as BudgetImpl } from "./index.js"
import { DurableObject } from "cloudflare:workers"
const extraEnv = {
  FLEET_SIGNING_KEY: "${signingKey}",
  FLEET_PREVIOUS_SIGNING_KEYS: "${previousSigningKey}",
  FLEET_RETENTION_DAYS: "forever",
  ARCHIVE_MIN_BYTES: "1",
  TCP_ENABLED: "1",
  BUDGET_VERIFIER: "${verifier}",
}
let testNow = ${initialNow}
Date.now = () => testNow
export class Fleet extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.impl = new FleetImpl(ctx, { ...env, ...extraEnv })
  }
  fetch(request) {
    const now = request.headers.get("x-test-now")
    if (now) testNow = Number(now)
    return this.impl.fetch(request)
  }
  alarm() { return this.impl.alarm() }
  runAlarm() { return this.impl.alarm() }
  webSocketMessage(s, d) { return this.impl.webSocketMessage(s, d) }
  webSocketClose(s) { return this.impl.webSocketClose(s) }
  webSocketError(s) { return this.impl.webSocketError(s) }
  exec(query, ...params) { return this.ctx.storage.sql.exec(query, ...params).toArray() }
  setNow(value) { testNow = value }
}
export class Budget extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.impl = new BudgetImpl(ctx, { ...env, ...extraEnv })
  }
  fetch(request) {
    const now = request.headers.get("x-test-now")
    if (now) testNow = Number(now)
    return this.impl.fetch(request)
  }
  exec(query, ...params) { return this.ctx.storage.sql.exec(query, ...params).toArray() }
}
export default {
  async fetch(request, env) {
    const now = request.headers.get("x-test-now")
    if (now) testNow = Number(now)
    if (request.headers.has("x-test-alarm")) {
      const target = request.headers.get("x-test-alarm")
      await env.FLEETS.getByName(target).runAlarm()
      return new Response(null, { status: 204 })
    }
    const headers = new Headers(request.headers)
    if (headers.get("x-test-source")) headers.set("cf-connecting-ip", headers.get("x-test-source"))
    headers.delete("x-test-source")
    headers.delete("x-test-now")
    const url = new URL(request.url)
    const host = headers.get("x-test-host")
    headers.delete("x-test-host")
    const target = host
      ? \`https://\${host}\${url.pathname}\${url.search}\`
      : \`https://fleet.emulates.dev\${url.pathname}\${url.search}\`
    return worker.fetch(
      new Request(target, {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        redirect: "manual",
      }),
      { ...env, ...extraEnv, RELAY_ADDRESSES: "${relay}" },
    )
  },
}
`

let mf: Miniflare
let origin: string
let currentNow = initialNow

const send: Send = async (url, init) => {
  if (!url.startsWith(`${api}/`)) throw new Error(`Unexpected target ${url}`)
  const headers = new Headers(init?.headers)
  headers.set("x-test-source", headers.get("x-test-source") ?? "192.0.2.1")
  headers.set("x-test-now", String(currentNow))
  return fetch(origin + url.slice(api.length), { ...init, headers, redirect: "error" })
}

const sendHost = async (host: string, path: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers)
  headers.set("x-test-host", host)
  headers.set("x-test-source", headers.get("x-test-source") ?? "192.0.2.1")
  headers.set("x-test-now", String(currentNow))
  return fetch(origin + path, { ...init, headers, redirect: "manual" })
}

const scopeFor = async (fleet: Fleet) => ({
  name: `signed-${sha256(fleet.id)}`,
})

const triggerAlarm = (name: string) =>
  fetch(`${origin}/__alarm`, {
    headers: { "x-test-alarm": name, "x-test-now": String(currentNow) },
  })

function sqliteFake(db = new SqliteDb(":memory:")) {
  const exec = (sql: string, ...params: unknown[]) => {
    const stmt = db.query(sql)
    // The Bun version CI pins binds typed arrays only; Durable Objects take an ArrayBuffer.
    const bindings = params.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v))
    const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[]
    return {
      one: () => {
        if (!rows[0]) throw new Error("Expected one row")
        return rows[0]
      },
      toArray: () => rows,
      [Symbol.iterator]: () => rows[Symbol.iterator](),
    }
  }
  return {
    db,
    storage: {
      sql: { exec },
      transactionSync: <T>(fn: () => T) => db.transaction(fn)(),
      sync: async () => {},
      setAlarm: async () => {},
      deleteAll: async () => {},
      deleteAlarm: async () => {},
    } as unknown as DurableObjectState["storage"],
  }
}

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
          },
        },
      },
    ],
  })
  origin = (await mf.ready).origin
})

afterEach(async () => {
  if (mf) await mf.dispose()
})

test("golden fixtures and templates stay byte-pinned with full decode coverage", async () => {
  const v1 = await readFile(join(import.meta.dir, "fixtures/hosted-v1.json.gz"))
  expect(sha256(v1)).toBe(HOSTED_V1_SHA)

  const ext = await readFile(join(import.meta.dir, "fixtures/hosted-v1-extended.json.gz"))
  expect(sha256(ext)).toBe(HOSTED_V1_EXT_SHA)

  expect(templates.length).toBeLessThanOrEqual(256)
  expect(issuableTemplates.length).toBeGreaterThanOrEqual(1)
  expect(Object.keys(templatesV1).sort()).toEqual([...templates].sort())
  for (const [name, blob] of Object.entries(templatesV1)) {
    const expected = TEMPLATE_SHAS[name]
    expect(expected).toBeDefined()
    expect(sha256(blob)).toBe(expected as string)
  }
})

test("hosted-v1-extended reopens all 7 newer HTTP services with full API behavior", async () => {
  const raw = JSON.parse(
    gunzipSync(
      await readFile(join(import.meta.dir, "fixtures/hosted-v1-extended.json.gz")),
    ).toString(),
  ) as Record<string, unknown>
  const fleet = await create(send)
  const scope = await scopeFor(fleet)
  // Activate once so the fleet table exists, then seed all 7 historical blobs.
  expect(
    (
      await send(`${fleet.urls.tmdb}/3/movie/popular`, {
        headers: { authorization: "Bearer mock_tmdb_token" },
      })
    ).status,
  ).toBe(200)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)
  const usageRow = (await storage.exec("SELECT usage FROM fleet"))[0] as { usage: string }
  const usage = readState(usageRow.usage)
  await storage.exec(
    "CREATE TABLE IF NOT EXISTS emulates_fleet (name TEXT, part INTEGER, bytes BLOB, PRIMARY KEY (name, part))",
  )
  for (const [svc, doc] of Object.entries(raw)) {
    const encoded = new TextEncoder().encode(JSON.stringify(doc))
    const key = `default/${svc}`
    await storage.exec("DELETE FROM emulates_fleet WHERE name=?", key)
    await storage.exec(
      "INSERT INTO emulates_fleet (name, part, bytes) VALUES (?, 0, ?)",
      key,
      encoded,
    )
    usage.sizes[key] = encoded.byteLength
    usage.hashes[key] = sha256(encoded)
    if (!usage.namespaces.includes("default")) usage.namespaces.push("default")
  }
  await storage.exec("UPDATE fleet SET usage=?", JSON.stringify(usage))
  await evictObject(mf, "Fleet", scope)

  const s3Obj = await send(`${fleet.urls.s3}/golden-bucket/hello.txt`)
  expect(s3Obj.status).toBe(200)
  expect(await s3Obj.text()).toBe("hello golden s3")
  expect(s3Obj.headers.get("x-amz-meta-owner")).toBe("fixture")

  const sms = await send(`${api}/v1/fleets/${fleet.id}/admin/twilio/outbox`, {
    headers: { authorization: `Bearer ${fleet.adminToken}` },
  })
  expect(sms.status).toBe(200)
  expect(((await sms.json()) as { messages: { body: string }[] }).messages[0]?.body).toBe(
    "golden sms",
  )

  const gClients = await send(`${api}/v1/fleets/${fleet.id}/admin/google/clients`, {
    headers: { authorization: `Bearer ${fleet.adminToken}` },
  })
  expect(gClients.status).toBe(200)
  expect(JSON.stringify(await gClients.json())).toContain("golden-app")

  const oClients = await send(`${api}/v1/fleets/${fleet.id}/admin/oidc/clients`, {
    headers: { authorization: `Bearer ${fleet.adminToken}` },
  })
  expect(oClients.status).toBe(200)
  expect(JSON.stringify(await oClients.json())).toContain("golden-oidc")

  const ghHost = new URL(fleet.origins.github).host
  const ghRepo = await sendHost(ghHost, "/repos/octo/golden")
  expect(ghRepo.status).toBe(200)

  expect(
    (
      await send(`${fleet.urls.tmdb}/3/movie/popular`, {
        headers: { authorization: "Bearer mock_tmdb_token" },
      })
    ).status,
  ).toBe(200)
  expect(
    (await send(`${fleet.urls.youtube}/youtube/v3/search?part=snippet&q=test&key=mock_youtube_key`))
      .status,
  ).toBe(200)
})

test("capability token helpers, browser origin DNS bounds, and template rollback safety", async () => {
  const g3 = await issue(signingKey, true, 0, false)
  const g7 = await issue(signingKey, false, 1, false)
  const gd = await issue(signingKey, false, 2, true)
  const gf = await issue(signingKey, false, 3, "forever")
  expect([g3.days, g7.days, gd.days, gf.days]).toEqual([3, 7, 45, 0])
  for (const g of [g3, g7, gd, gf]) {
    expect(isSignedId(g.id)).toBe(true)
    expect(isUnsignedId(g.id)).toBe(false)
    expect(isFleetId(g.id)).toBe(true)
    expect((await verify([signingKey, previousSigningKey], g.id))?.id).toBe(g.id)
    expect((await verify([signingKey, previousSigningKey], g.database, true))?.database).toBe(
      g.database,
    )
    const origins = await browserOrigins(g.id)
    for (const alias of Object.keys(browserServices)) {
      const url = new URL(origins[alias as keyof typeof browserServices])
      const label = url.hostname.slice(0, url.hostname.indexOf("."))
      expect(label.length).toBeLessThanOrEqual(63)
      expect(browserTarget(url.hostname)?.service).toBe(
        browserServices[alias as keyof typeof browserServices],
      )
    }
  }
  const legacyId = "0123456789abcdef0123456789abcdef"
  expect(isUnsignedId(legacyId)).toBe(true)
  expect(isFleetId(legacyId)).toBe(true)
  expect(RELAY_MAX_FRAME_BYTES).toBe(8192)

  // Rollback past a future template index keeps authorize() non-throwing for non-Postgres services.
  const headers = new Headers()
  authorize(headers, { ...gf, id: `${gf.id.slice(0, 10)}fe${gf.id.slice(12)}` })
  expect(headers.get("x-emulates-template")).toBe("unknown:254")
})

test("FleetState v0, legacy prefix, and N+1 unknown fields survive write-back round-trip", () => {
  const v0 = readState(
    JSON.stringify({
      day: 1,
      daily: 2,
      minute: 3,
      calls: 4,
      writes: 5,
      namespaces: ["default"],
      sizes: { "default/stripe": 100 },
    }),
  )
  expect(v0.format).toBe("emulates.hosted-fleet/v1")
  expect(v0.hashes["default/stripe"]).toBeNull()

  const legacy = readState(
    JSON.stringify({
      format: "mockingbird.hosted-fleet/v1",
      day: 1,
      daily: 0,
      minute: 0,
      calls: 0,
      writes: 0,
      namespaces: ["default"],
      sizes: {},
      hashes: {},
      futureTop: { keep: true },
      lease: { bytes: 1024, until: 10, extraLease: "keep-me" },
    }),
  ) as Record<string, unknown>
  expect(legacy.format).toBe("emulates.hosted-fleet/v1")
  expect(legacy.futureTop).toEqual({ keep: true })
  expect((legacy.lease as Record<string, unknown>).extraLease).toBe("keep-me")
  // Round-trip through JSON serialization + readState preserves both top-level and nested lease fields.
  const roundTripped = readState(JSON.stringify(legacy)) as Record<string, unknown>
  expect(roundTripped.futureTop).toEqual({ keep: true })
  expect((roundTripped.lease as Record<string, unknown>).extraLease).toBe("keep-me")
})

test("R2 v2 archive verifies key rotation, rejects unknown v/enc, and thaws pre-signing-key pinned v2", async () => {
  const store = new Map<string, { body: Uint8Array; customMetadata?: Record<string, string> }>()
  const r2 = {
    get: async (k: string) => {
      const entry = store.get(k)
      if (!entry) return null
      return {
        size: entry.body.byteLength,
        customMetadata: entry.customMetadata,
        arrayBuffer: async () => entry.body.slice().buffer,
      }
    },
    put: async (
      k: string,
      data: ArrayBuffer,
      opts?: { customMetadata?: Record<string, string> },
    ) => {
      store.set(k, {
        body: new Uint8Array(data),
        ...(opts?.customMetadata ? { customMetadata: opts.customMetadata } : {}),
      })
    },
    delete: async (k: string) => void store.delete(k),
  }
  const { storage } = sqliteFake()
  storage.sql.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
  const payload = new TextEncoder().encode('{"ok":true}')
  const payloadHash = sha256(payload)
  const usage = {
    ...initialState(),
    retentionDays: 0,
    namespaces: ["default"],
    sizes: { "default/stripe": payload.byteLength },
    hashes: { "default/stripe": payloadHash },
  }
  storage.sql.exec(
    "INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)",
    new Uint8Array(32).fill(1),
    initialNow,
    JSON.stringify(usage),
  )

  const header = Buffer.from(
    JSON.stringify({
      format: "emulates.fleet-archive/v2",
      admin: "01".repeat(32),
      usedAt: initialNow,
      usage,
      payloadSha256: payloadHash,
      futureHeader: "tolerated",
    }),
  )
  const envBuf = new Uint8Array(8 + header.length + payload.length)
  envBuf.set([0x4d, 0x42, 0x46, 0x32], 0)
  new DataView(envBuf.buffer).setUint32(4, header.length)
  envBuf.set(header, 8)
  envBuf.set(payload, 8 + header.length)
  const compressed = new Uint8Array(gzipSync(envBuf))
  const envSha = sha256(compressed)
  const prevMac = createHmac("sha256", previousSigningKey)
    .update(`fleet-archive-v2/id-1/${envSha}`)
    .digest("hex")
  const prevKid = await keyId(previousSigningKey)
  const env: ArchiveEnv = {
    FLEET_ARCHIVE: r2 as never,
    FLEET_SIGNING_KEY: signingKey,
    FLEET_PREVIOUS_SIGNING_KEYS: previousSigningKey,
    BUDGET: {
      getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
    } as never,
  }
  const archive = new Archive(storage, env, "id-1")

  // Valid MAC signed by previous key + unknown V2Header field succeeds.
  store.set("fleet/v2/id-1", {
    body: compressed,
    customMetadata: { v: "2", enc: "gzip", sha256: envSha, mac: prevMac, kid: prevKid },
  })
  const loaded = await archive.loadDeep()
  expect(loaded?.digest).toBe(payloadHash)

  // Unknown meta.v or meta.enc fail closed.
  archive.clearDeep()
  store.set("fleet/v2/id-1", {
    body: compressed,
    customMetadata: { v: "3", enc: "gzip", sha256: envSha, mac: prevMac, kid: prevKid },
  })
  await expect(archive.loadDeep()).rejects.toThrow("Unsupported archive version")

  archive.clearDeep()
  store.set("fleet/v2/id-1", {
    body: compressed,
    customMetadata: { v: "2", enc: "zstd", sha256: envSha, mac: prevMac, kid: prevKid },
  })
  await expect(archive.loadDeep()).rejects.toThrow("Unsupported archive compression")

  // Unsigned v2 archive fails loadDeep() (no SQLite pin), but succeeds thaw() with matching state.cold.
  archive.clearDeep()
  store.set("fleet/v2/id-1", {
    body: compressed,
    customMetadata: { v: "2", enc: "gzip", sha256: envSha },
  })
  await expect(archive.loadDeep()).rejects.toThrow("Archive authenticity mismatch")
  const thawed = await archive.thaw({ ...usage, cold: payloadHash, archiveVersion: 2 })
  expect(new TextDecoder().decode(thawed?.get("default/stripe"))).toBe('{"ok":true}')
})

test("legacy 2-column retired table with pending=1, cloudflare dual-table coexistence, and Budget ON CONFLICT", async () => {
  const fleet = await create(send)
  const scope = await scopeFor(fleet)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)
  expect(
    (await send(`${fleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } }))
      .status,
  ).toBe(200)
  await storage.exec("DROP TABLE fleet")
  await storage.exec("DROP TABLE IF EXISTS retired")
  await storage.exec("CREATE TABLE retired(until INTEGER, pending INTEGER)")
  await storage.exec("INSERT INTO retired VALUES (?, 1)", currentNow - 1000)
  await evictObject(mf, "Fleet", scope)
  expect((await triggerAlarm(scope.name)).status).toBe(204)
  const tables = await storage.exec(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='retired'",
  )
  expect(tables).toHaveLength(0)

  // cloudflare.ts skips rename if emulates_fleet already exists alongside a legacy table.
  const { storage: dualStorage } = sqliteFake()
  dualStorage.sql.exec(
    "CREATE TABLE mockingbird_fleet (name TEXT, part INTEGER, bytes BLOB, PRIMARY KEY (name, part))",
  )
  dualStorage.sql.exec(
    "CREATE TABLE emulates_fleet (name TEXT, part INTEGER, bytes BLOB, PRIMARY KEY (name, part))",
  )
  const blobs = durableObjectStorage(dualStorage)
  blobs.write("default/s3", new Uint8Array([1, 2, 3]))
  expect(blobs.read("default/s3")).toEqual(new Uint8Array([1, 2, 3]))

  // Budget DO preserves additive columns across /allowance and /usage updates (no INSERT OR REPLACE).
  const budgetStorage = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", {
    name: "global",
  })
  await budgetStorage.exec("ALTER TABLE usage_cap ADD COLUMN note TEXT")
  await budgetStorage.exec(
    "INSERT INTO usage_cap (id, percent, note) VALUES (1, 100, 'keep-note') ON CONFLICT(id) DO UPDATE SET percent=excluded.percent, note=excluded.note",
  )
  const capRes = await send(`${api}/v1/allowance`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${credential}`,
      "x-allowance": "50",
      "content-type": "application/json",
    },
    body: JSON.stringify({ usage: 50 }),
  })
  expect(capRes.status).toBe(204)
  const row = (await budgetStorage.exec("SELECT percent, note FROM usage_cap WHERE id=1"))[0] as {
    percent: number
    note: string
  }
  expect(row).toEqual({ percent: 50, note: "keep-note" })
})

test("read-purity across expanded services, Expo receipts, Slack fields, and deep-sleep reset", async () => {
  const fleet = await create(send)
  const scope = await scopeFor(fleet)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)

  // Activate & seed minimal data.
  expect(
    (await send(`${fleet.urls.resend}/domains`, { headers: { authorization: "Bearer re_test" } }))
      .status,
  ).toBe(200)
  expect(
    (
      await send(`${fleet.urls.twilio}/verify/v2/Services`, {
        headers: {
          authorization: `Basic ${btoa("AC00000000000000000000000000000000:fixture-token")}`,
        },
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await send(`${fleet.urls["expo-push"]}/--/api/v2/push/getReceipts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: [] }),
      })
    ).status,
  ).toBe(200)
  const ghHost = new URL(fleet.origins.github).host
  expect((await sendHost(ghHost, "/meta")).status).toBe(200)
  const slackList = await send(`${fleet.urls.slack}/api/conversations.list`, {
    method: "POST",
    headers: {
      authorization: "Bearer xoxb-mock",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({}),
  })
  expect(slackList.status).toBe(200)
  expect(((await slackList.json()) as { ok: boolean }).ok).toBe(true)

  const beforeWrites = readState(
    ((await storage.exec("SELECT usage FROM fleet"))[0] as { usage: string }).usage,
  ).writes
  // Repeated read-only calls must do zero SQLite writes.
  expect(
    (await send(`${fleet.urls.resend}/domains`, { headers: { authorization: "Bearer re_test" } }))
      .status,
  ).toBe(200)
  expect(
    (
      await send(`${fleet.urls.twilio}/verify/v2/Services`, {
        headers: {
          authorization: `Basic ${btoa("AC00000000000000000000000000000000:fixture-token")}`,
        },
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await send(`${fleet.urls["expo-push"]}/--/api/v2/push/getReceipts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: [] }),
      })
    ).status,
  ).toBe(200)
  expect((await sendHost(ghHost, "/meta")).status).toBe(200)
  const afterWrites = readState(
    ((await storage.exec("SELECT usage FROM fleet"))[0] as { usage: string }).usage,
  ).writes
  expect(afterWrites).toBe(beforeWrites)

  // Deep-sleep the fleet, then reset an unused namespace -> stays archived (0 wake, 0 R2 delete).
  currentNow += 2 * HOUR
  await evictObject(mf, "Fleet", scope)
  expect((await triggerAlarm(scope.name)).status).toBe(204)
  const bucket = await mf.getR2Bucket("FLEET_ARCHIVE", "fleet")
  expect((await bucket.list()).objects.length).toBeGreaterThanOrEqual(1)
  expect((await admin(send, fleet, "reset", "unused-ns")).status).toBe(200)
  const statusAfter = (await (await admin(send, fleet, "status")).json()) as { state: string }
  expect(statusAfter.state).toBe("archived")
  expect((await bucket.list()).objects.length).toBeGreaterThanOrEqual(1)
})

test("hosted Postgres decodeImage fail-closed checks and TcpSessions malformed attachment isolation", async () => {
  const { storage } = sqliteFake()
  storage.sql.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
  const invalidDoc = new TextEncoder().encode(
    JSON.stringify({
      format: "emulates.service-state/v1",
      version: "0.0.0-development",
      settings: [],
      snapshots: {},
      namespaces: {
        default: {
          format: "emulates.postgres/v1",
          databases: [{ name: "postgres", bytes: "AA==" }],
          clock: { frozen: false, wallOffsetMs: 0 },
          faults: { drop: true },
        },
      },
    }),
  )
  const blobs = documents(storage)
  blobs.write("default/postgres", invalidDoc)
  const usage = {
    ...initialState(),
    namespaces: ["default"],
    sizes: { "default/postgres": invalidDoc.byteLength },
    hashes: { "default/postgres": sha256(invalidDoc) },
  }
  storage.sql.exec(
    "INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)",
    new Uint8Array(32),
    initialNow,
    JSON.stringify(usage),
  )
  const ctx = {
    storage,
    id: { toString: () => "test-pg-id" },
    waitUntil: () => {},
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
  } as unknown as DurableObjectState
  await expect(openPostgres(ctx)).rejects.toThrow("Unsupported Postgres image")

  // Two databases whose document sits just under the storage limit must still reopen.
  const large = new Uint8Array(3_700_000).fill(7)
  const nearLimit = (encoded: string) =>
    new TextEncoder().encode(
      JSON.stringify({
        format: "emulates.service-state/v1",
        version: "0.0.0-development",
        settings: [],
        snapshots: {},
        namespaces: {
          default: {
            format: "emulates.postgres/v1",
            databases: [
              { name: "postgres", bytes: encoded },
              { name: "app", bytes: "AA==" },
            ],
            clock: { frozen: false, wallOffsetMs: 0 },
            faults: {},
          },
        },
      }),
    )
  const encoded = Buffer.from(large).toString("base64")
  expect(decodeImage(nearLimit(encoded)).get("postgres")).toEqual(large)
  for (const bad of ["AAA", "A=A=", "A===", "AA=A", "AA\n="])
    expect(() => decodeImage(nearLimit(bad))).toThrow("Invalid database")

  // Verify hosted openPostgres() uses real wall clock (year >= 2026, not fixed 2000-01-01).
  const clockStore = sqliteFake()
  clockStore.storage.sql.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
  clockStore.storage.sql.exec(
    "INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)",
    new Uint8Array(32),
    initialNow,
    JSON.stringify(initialState()),
  )
  const clockCtx = {
    storage: clockStore.storage,
    id: { toString: () => "test-pg-clock" },
    waitUntil: () => {},
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
  } as unknown as DurableObjectState
  const pgSrv = await openPostgres(clockCtx)
  const output: Uint8Array[] = []
  let ended = false
  const peer = pgSrv.connect({
    idle() {},
    write(chunk) {
      output.push(new Uint8Array(chunk))
    },
    end() {
      ended = true
    },
  })
  const enc = new TextEncoder()
  const startupBody = enc.encode("user\0postgres\0database\0postgres\0\0")
  const startup = new Uint8Array(8 + startupBody.length)
  new DataView(startup.buffer).setUint32(0, startup.length)
  new DataView(startup.buffer).setUint32(4, 196_608)
  startup.set(startupBody, 8)
  const sqlBytes = enc.encode("SELECT EXTRACT(YEAR FROM now())::int AS y\0")
  const query = new Uint8Array(5 + sqlBytes.length)
  query[0] = 0x51 // 'Q'
  new DataView(query.buffer).setUint32(1, 4 + sqlBytes.length)
  query.set(sqlBytes, 5)
  peer.input(startup)
  await new Promise((r) => setTimeout(r, 80))
  peer.input(query)
  for (let i = 0; i < 40 && !ended; i++) {
    const joined = Buffer.concat(output).toString("latin1")
    if (/202[6-9]|20[3-9]\d/.test(joined)) break
    await new Promise((r) => setTimeout(r, 25))
  }
  const wireText = Buffer.concat(output).toString("latin1")
  expect(wireText).toMatch(/202[6-9]|20[3-9]\d/)
  expect(wireText).not.toContain("2000")
  peer.close()
  pgSrv.close()

  // Malformed WebSocket attachment is isolated instead of failing connect() for healthy clients.
  const badSocket = {
    readyState: 1,
    deserializeAttachment: () => ({ v: 99, bad: true }),
    serializeAttachment: () => {},
    close: () => {},
  }
  const origPair = (globalThis as Record<string, unknown>).WebSocketPair
  ;(globalThis as Record<string, unknown>).WebSocketPair = class {
    0 = {}
    1 = {
      readyState: 1,
      serializeAttachment() {},
      deserializeAttachment() {
        return null
      },
      close() {},
    }
  }
  try {
    const sessions = new TcpSessions(
      {
        getWebSockets: () => [badSocket],
        acceptWebSocket: () => {},
      } as unknown as DurableObjectState,
      {} as never,
    )
    const res = sessions.connect("postgres", "tcp-0", 100)
    expect(res.status).toBe(101)
  } finally {
    if (origPair === undefined) delete (globalThis as Record<string, unknown>).WebSocketPair
    else (globalThis as Record<string, unknown>).WebSocketPair = origPair
  }
})

test("control-plane API contracts: query validation, header routing, HEAD, status, error JSON, and httpMisses invalidation", async () => {
  // HEAD /healthz & HEAD /v1/transparency
  const h = await send(`${api}/healthz`, { method: "HEAD" })
  expect(h.status).toBe(200)
  expect(h.headers.get("x-emulates-tcp")).toBe("enabled")
  expect((await send(`${api}/v1/transparency`, { method: "HEAD" })).status).toBe(200)

  // Non-POST /v1/fleets -> 405 with JSON { error, code }
  const badMethod = await send(`${api}/v1/fleets`, { method: "GET" })
  expect(badMethod.status).toBe(405)
  expect((await badMethod.json()) as { error: string; code: string }).toMatchObject({
    code: "method_not_allowed",
  })

  // ?ephemeral=true creates ephemeral (retentionDays: 7); unknown/duplicate params -> 400; {} body accepted.
  const ephTrue = await send(`${api}/v1/fleets?ephemeral=true`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  expect(ephTrue.status).toBe(201)
  const ephFleet = (await ephTrue.json()) as Fleet & { retentionDays: number }
  expect(ephFleet.retentionDays).toBe(7)
  const ephPendingStatus = (await (await admin(send, ephFleet, "status")).json()) as {
    state: string
    retentionDays: number
  }
  expect(ephPendingStatus.state).toBe("pending")
  expect(ephPendingStatus.retentionDays).toBe(7)
  expect((await send(`${api}/v1/fleets?unknown=1`, { method: "POST" })).status).toBe(400)
  expect((await send(`${api}/v1/fleets?ephemeral=1&ephemeral=0`, { method: "POST" })).status).toBe(
    400,
  )

  const fleet = await create(send)
  // Query param on /reset rejected (prevents silently wiping default).
  expect(
    (
      await send(`${api}/v1/fleets/${fleet.id}/reset?namespace=worker-1`, {
        method: "POST",
        headers: { authorization: `Bearer ${fleet.adminToken}` },
      })
    ).status,
  ).toBe(400)
  // Non-default namespace rejected on browser-origin admin routes.
  expect(
    (
      await send(`${api}/v1/fleets/${fleet.id}/admin/google/clients`, {
        headers: { authorization: `Bearer ${fleet.adminToken}`, [namespace]: "worker-1" },
      })
    ).status,
  ).toBe(400)

  // Hit browser origin BEFORE activation -> 404 (populates httpMisses), then activate on API host, retry -> immediate 200.
  const ghHost = new URL(fleet.origins.github).host
  expect((await sendHost(ghHost, "/user")).status).toBe(404)
  const statusPending = (await (await admin(send, fleet, "status")).json()) as {
    state: string
    retentionDays: number
    limits: { maxBytes: number }
  }
  expect(statusPending.state).toBe("pending")
  expect(statusPending.retentionDays).toBe(0)
  expect(statusPending.limits.maxBytes).toBe(5_000_000)

  // Header routing bypasses /healthz and /v1/fleets and routes directly to S3.
  const putV1 = await send(`${api}/v1`, {
    method: "PUT",
    headers: { "x-emulates-fleet": fleet.id, "x-emulates-service": "s3" },
  })
  expect(putV1.status).toBe(400)
  expect(putV1.headers.get("content-type")).toContain("application/xml")
  expect(await putV1.text()).toContain("InvalidBucketName")
  const putBucket = await send(`${api}/v1-bucket`, {
    method: "PUT",
    headers: { "x-emulates-fleet": fleet.id, "x-emulates-service": "s3" },
  })
  expect(putBucket.status).toBe(200)
  const putObj = await send(`${api}/v1-bucket/hello.txt`, {
    method: "PUT",
    headers: { "x-emulates-fleet": fleet.id, "x-emulates-service": "s3" },
    body: "bucket-v1",
  })
  expect(putObj.status).toBe(200)
  expect(putObj.headers.get("etag")).toBeTruthy()
  const putHealthz = await send(`${api}/healthz`, {
    method: "PUT",
    headers: { "x-emulates-fleet": fleet.id, "x-emulates-service": "s3" },
  })
  expect(putHealthz.status).toBe(200)

  // httpMisses was immediately cleared when the fleet activated on the API host.
  expect((await sendHost(ghHost, "/meta")).status).toBe(200)

  // Vendor 404 (without x-emulates-missing) that activates a signed fleet also clears httpMisses.
  const fleet404 = await create(send)
  const ghHost404 = new URL(fleet404.origins.github).host
  expect((await sendHost(ghHost404, "/user")).status).toBe(404)
  const s3Miss = await send(`${fleet404.urls.s3}/missing-bucket/missing-key`)
  expect(s3Miss.status).toBe(404)
  expect(s3Miss.headers.get("x-emulates-missing")).toBeNull()
  expect((await sendHost(ghHost404, "/meta")).status).toBe(200)

  // Budget 429 returns consistent JSON + Retry-After.
  const cap0 = await send(`${api}/v1/allowance`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${credential}`,
      "x-allowance": "0",
      "content-type": "application/json",
    },
    body: JSON.stringify({ usage: 0 }),
  })
  expect(cap0.status).toBe(204)
  const blocked = await send(`${api}/v1/fleets`, { method: "POST" })
  expect(blocked.status).toBe(429)
  expect(blocked.headers.get("retry-after")).toBeTruthy()
  expect(((await blocked.json()) as { code: string }).code).toBe("creation_paused")

  // OAuth POST /keys/rotate awaits SQLite persistence & warm restore reconciles previousSigners.
  const rt = createOAuthRuntime({
    provider: "oidc",
    accounts: [{ id: "u1", name: "U1", email: "u1@example.test" }],
  })
  const jwks1 = (await (await rt.fetch(new Request("https://oidc.test/jwks"))).json()) as {
    keys: { kid: string }[]
  }
  const snap1 = rt.fleetExport(rt.fleetSnapshot("default", { live: true }))
  const rotRes = await rt.fetch(
    new Request("https://oidc.test/__admin/keys/rotate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ retainPrevious: true }),
    }),
  )
  expect(rotRes.status).toBe(200)
  const { kid: newKid } = (await rotRes.json()) as { kid: string }
  // Immediate snapshot already carries the rotated key.
  const snap2 = rt.fleetExport(rt.fleetSnapshot("default", { live: true }))
  const rt2 = createOAuthRuntime({ provider: "oidc" })
  rt2.fleetRestore(rt2.fleetImport("default", snap2), "default")
  const jwks2 = (await (await rt2.fetch(new Request("https://oidc.test/jwks"))).json()) as {
    keys: { kid: string }[]
  }
  expect(jwks2.keys.some((k) => k.kid === newKid)).toBe(true)
  expect(jwks2.keys.length).toBe(2)
  // Restore snap1 (same original kid, empty previousSigners) on a warm instance with previousSigners populated.
  const rt3 = createOAuthRuntime({ provider: "oidc" })
  rt3.fleetRestore(rt3.fleetImport("default", snap2), "default")
  await rt3.fetch(new Request("https://oidc.test/jwks"))
  rt3.fleetRestore(rt3.fleetImport("default", snap1), "default")
  const jwks3 = (await (await rt3.fetch(new Request("https://oidc.test/jwks"))).json()) as {
    keys: { kid: string }[]
  }
  expect(jwks3.keys.map((k) => k.kid)).toEqual(jwks1.keys.map((k) => k.kid))
})
