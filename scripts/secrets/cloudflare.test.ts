import { expect, test } from "bun:test"
import { generateKeyPairSync, privateDecrypt } from "node:crypto"
import { preflight } from "../../sites/fleet/preflight.ts"
import { sealedIdentity } from "../../sites/fleet/token-identity.ts"
import { checkResult, readCheckLog, receipt, upsert, wizard } from "./cloudflare.ts"

const account = "a".repeat(32)
const values = { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: "fixture" }
const domain = { hostname: "emulates.dev", service: "emulates" }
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
    run: (expected?: string, initial = false) =>
      preflight(
        values.CLOUDFLARE_API_TOKEN,
        expected,
        request as typeof fetch,
        () => {},
        undefined,
        initial,
      ),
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
  expect(await api([]).run(undefined, true)).toBe(account)
  await expect(api([]).run()).rejects.toThrow("existing emulates")
  await expect(
    api([domain, { hostname: "fleet.emulates.dev", service: "other" }]).run(),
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

test("keeps the saved token through permission repair, even with a different local token", async () => {
  let checks = 0
  const prompts: string[] = []
  await wizard({
    localToken: "unused",
    list: async () => values,
    verify: async () => (++checks === 1 ? "billing" : "passed"),
    ask: async (label) => {
      prompts.push(label)
      return ""
    },
    write: async () => {
      throw Error("unexpected write")
    },
  })
  expect(checks).toBe(2)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain("recheck the saved token")
})

test("missing or incorrect account ID keeps the existing token", async () => {
  for (const missing of [true, false]) {
    const saved: Record<string, string> = { ...values }
    if (missing) delete saved.CLOUDFLARE_ACCOUNT_ID
    let repaired = false
    await wizard({
      list: async () => saved,
      verify: async () => (repaired ? "passed" : "account"),
      ask: async (label) => {
        expect(label).toContain("Account ID")
        return account
      },
      write: async (update) => {
        expect(update).toEqual({ CLOUDFLARE_ACCOUNT_ID: account })
        Object.assign(saved, update)
        repaired = true
        return true
      },
    })
    expect(repaired).toBe(true)
  }
})

test("explicit rotation validates before upserting only the token and rechecks GitHub", async () => {
  const steps: string[] = []
  await wizard(
    {
      list: async () => values,
      verify: async () => {
        steps.push("verify")
        return "passed"
      },
      ask: async () => "replacement",
      validate: async (token) => {
        expect(token).toBe("replacement")
        steps.push("preflight")
        return account
      },
      write: async (update) => {
        expect(update).toEqual({ CLOUDFLARE_API_TOKEN: "replacement" })
        steps.push("update")
        return true
      },
    },
    true,
  )
  expect(steps).toEqual(["preflight", "update", "verify"])
})

test("private wizard identifies user and account tokens even without permission to read names", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 })
  const key = publicKey.export({ format: "der", type: "spki" }).toString("base64")
  const id = "b".repeat(32)
  for (const scope of ["user", "account"]) {
    const request = async (url: string) => {
      if (scope === "account" && url.includes("/user/")) return new Response(null, { status: 403 })
      if (url.endsWith("/verify"))
        return Response.json({ success: true, result: { id, status: "active" } })
      if (scope === "account") return new Response(null, { status: 403 })
      return Response.json({
        success: true,
        result: { id, name: "Test deployment", policies: ["private"] },
      })
    }
    const sealed = await sealedIdentity("fixture", account, key, request as typeof fetch)
    const data = JSON.parse(
      privateDecrypt(
        { key: privateKey, oaepHash: "sha256" },
        Buffer.from(sealed ?? "", "base64"),
      ).toString(),
    )
    expect(data).toEqual(scope === "user" ? { scope, id, name: "Test deployment" } : { scope, id })
  }
})

test("a delayed log and inconsistent watch status still show the failed spending check", async () => {
  let attempts = 0
  const logs = await readCheckLog(
    async () =>
      ++attempts === 1
        ? { ok: false, stdout: "", stderr: "log not found" }
        : {
            ok: true,
            stdout:
              "CLOUDFLARE_CHECK=limits\nMissing enabled spending limit for Workers and Durable Objects.",
            stderr: "",
          },
    async () => {},
  )
  expect(attempts).toBe(2)
  expect(checkResult(logs.stdout, true, "url")).toBe("limits")
  expect(() => checkResult("CLOUDFLARE_CHECK=passed", false, "url")).toThrow("Could not confirm")
  expect(() => checkResult("", true, "url")).toThrow("Could not confirm")
  await readCheckLog(
    async () => ({ ok: false, stdout: "", stderr: "HTTP 429 rate limit" }),
    async () => {
      throw Error("unexpected retry")
    },
  )
})

test("limits only prompt for a recheck, never a replacement", async () => {
  let checks = 0
  await wizard({
    list: async () => values,
    verify: async () => (++checks === 1 ? "limits" : "passed"),
    ask: async (label) => {
      expect(label).toContain("same token")
      expect(label).not.toContain("replace")
      return ""
    },
    write: async () => {
      throw Error("unexpected write")
    },
  })
  expect(checks).toBe(2)
})
