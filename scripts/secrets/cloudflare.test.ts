import { expect, test } from "bun:test"
import { preflight } from "../../sites/fleet/preflight.ts"
import { receipt, upsert } from "./cloudflare.ts"

const account = "a".repeat(32)
const values = { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: "fixture" }
const domain = { hostname: "mockingbird.codes", service: "mockingbird" }
function api(domains = [domain], billing = 200) {
  const calls: string[] = []
  const request = async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error")
    expect(init.method ?? "GET").toBe("GET")
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture")
    const path = new URL(url).pathname
    calls.push(path)
    const ok = (result: unknown) => Response.json({ success: true, result })
    if (path === "/client/v4/zones")
      return ok([{ name: domain.hostname, status: "active", account: { id: account } }])
    if (path === `/client/v4/accounts/${account}/workers/domains`) return ok(domains)
    if (path === `/client/v4/accounts/${account}/billing/spend-policies`) {
      if (billing !== 200) return new Response("sensitive detail", { status: billing })
      return ok(
        ["workers", "durable_objects"].map((product_id) => ({
          product_id,
          enabled: true,
          action: "usage_block",
          threshold_cents: 1000,
        })),
      )
    }
    return new Response(null, { status: 404 })
  }
  return {
    calls,
    run: (expected?: string) =>
      preflight(values.CLOUDFLARE_API_TOKEN, expected, request as typeof fetch, () => {}),
  }
}
test("discovers the existing account and accepts a pending fleet domain", async () => {
  const check = api()
  expect(await check.run()).toBe(account)
  expect(check.calls).toHaveLength(3)
})
test("rejects mis-scoped accounts, missing billing permissions and competing Workers", async () => {
  await expect(api().run("wrong")).rejects.toThrow("CLOUDFLARE_ACCOUNT_ID")
  await expect(api([domain], 403).run()).rejects.toThrow(/^Cloudflare HTTP 403.*Billing \/ Read\.$/)
  await expect(api([]).run()).rejects.toThrow("existing mockingbird")
  await expect(
    api([domain, { hostname: "fleet.mockingbird.codes", service: "other" }]).run(),
  ).rejects.toThrow("another Worker")
})

function github() {
  const stamps: Record<string, string> = {}
  let saved: Record<string, string> = {}
  const writes: string[] = []
  const io = {
    async list() {
      return { ...stamps }
    },
    async confirm() {
      return true
    },
    async set(name: string) {
      writes.push(name)
      stamps[name] = String(writes.length)
      return true
    },
    async save(data: Record<string, string>) {
      saved = data
    },
  }
  return { io, stamps, writes, run: () => upsert(values, saved, io) }
}
test("first run upserts both secrets, repeat skips, external change invalidates only one receipt", async () => {
  const gh = github()
  await gh.run()
  expect(gh.writes).toHaveLength(2)
  expect(await gh.run()).toContain("No changes")
  gh.stamps.CLOUDFLARE_API_TOKEN = "rotated"
  await gh.run()
  expect(gh.writes).toEqual([
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
  ])
  const saved = receipt(values, gh.stamps)
  expect(JSON.stringify(saved)).not.toContain(values.CLOUDFLARE_API_TOKEN)
  await upsert({ ...values, CLOUDFLARE_API_TOKEN: "replacement" }, saved, gh.io)
  expect(gh.writes.slice(3)).toEqual(["CLOUDFLARE_API_TOKEN"])
})
test("confirmation, concurrent edits and failed writes fail safely", async () => {
  const gh = github()
  gh.io.confirm = async () => false
  await gh.run()
  gh.io.confirm = async () => {
    gh.stamps.CLOUDFLARE_ACCOUNT_ID = "changed"
    return true
  }
  await expect(gh.run()).rejects.toThrow("changed during")
  expect(gh.writes).toHaveLength(0)
  gh.io.set = async () => false
  await expect(gh.run()).rejects.toThrow("partial changes")
})
