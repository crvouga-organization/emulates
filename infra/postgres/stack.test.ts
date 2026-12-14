import { expect, test } from "bun:test"
import { type Api, desired, type firewall, host, reconcile } from "./stack.js"

const tag = desired.tags[0]
const vm = (id: number, name = desired.name) => ({
  id,
  name,
  tags: [tag],
  status: "active",
  networks: { v4: [{ type: "public", ip_address: `192.0.2.${id}` }] },
})
function fixture() {
  const state = {
    machines: [] as ReturnType<typeof vm>[],
    firewall: null as (typeof firewall & { id: string }) | null,
    records: new Map<string, Record<string, unknown>>(),
    changes: [] as string[],
    healthy: true,
    dnsWrite: true,
    checks: 0,
    interrupt: false,
  }
  // Provider responses are JSON. Record mutations to detect unexpected writes.
  const ocean = (async (path: string, method = "GET", body?: typeof firewall) => {
    if (method !== "GET") state.changes.push(`${method} ${path}`)
    if (path.startsWith("/droplets?")) return { droplets: state.machines }
    if (path.startsWith("/firewalls?")) return { firewalls: state.firewall ? [state.firewall] : [] }
    if (path.startsWith("/tags?")) return { tags: [] }
    if (path === "/tags") return {}
    if (path.startsWith("/firewalls") && body) {
      state.firewall = { ...body, id: "fw" }
      return {}
    }
    if (path === "/droplets" && method === "POST") {
      const droplet = vm(42)
      state.machines.push(droplet)
      if (state.interrupt) throw Error("timeout")
      return { droplet }
    }
    if (method === "DELETE" && path.startsWith("/droplets/")) {
      state.machines = state.machines.filter((m) => m.id !== Number(path.split("/")[2]))
      return
    }
    if (method === "DELETE" && path === "/firewalls/fw") {
      state.firewall = null
      return
    }
    throw Error(path)
  }) as Api
  const cloudflare = (async (path: string, method = "GET", body?: Record<string, unknown>) => {
    if (path.startsWith("/zones?")) return [{ id: "zone" }]
    if (method === "GET") {
      const record = state.records.get(path.split("?name=")[1] ?? "")
      return record ? [record] : []
    }
    if (!state.dnsWrite) throw Error("DNS permission")
    state.changes.push(`${method} ${path}`)
    if (method === "DELETE") {
      state.records.delete(path.split("/").at(-1) ?? "")
      return
    }
    state.records.set(String(body?.name), { ...body, id: String(body?.name) })
    return {}
  }) as Api
  const run = (apply = true, lifecycle: "present" | "absent" = "present") =>
    reconcile({
      apply,
      lifecycle,
      ocean,
      cloudflare,
      sleep: async () => {},
      ready: async () => {
        state.checks++
        if (!state.healthy) throw Error("TLS failed")
      },
    })
  return { state, run }
}

test("plan is read only, apply converges and a repeat creates no infrastructure", async () => {
  const { state, run } = fixture()
  expect(await run(false)).toHaveLength(3)
  expect(state.changes).toEqual([])
  await run()
  expect(state.records.get(host)).toMatchObject({ content: "192.0.2.42", proxied: false })
  expect(state.firewall?.inbound_rules.map((r) => r.ports)).toEqual(["80", "5432"])
  expect(desired.user_data).not.toContain("@GATEWAY@")
  state.changes = []
  expect(await run()).toEqual([])
  expect(state.changes).toEqual([])
  expect(state.checks).toBe(2)
})

test("declared teardown removes only managed resources and converges", async () => {
  const { state, run } = fixture()
  await run()
  expect(await run(false, "absent")).toHaveLength(4)
  expect(state.machines).toHaveLength(1)
  await run(true, "absent")
  expect(state.records.size).toBe(0)
  expect(state.firewall).toBeNull()
  expect(state.machines).toHaveLength(0)
  expect(await run(true, "absent")).toEqual([])
})

test("refuse foreign DNS, ambiguous inventory and missing DNS write grants before spending", async () => {
  const { state, run } = fixture()
  state.records.set(host, { name: host, type: "A", comment: "unmanaged" })
  await expect(run()).rejects.toThrow("Unmanaged")
  state.records.clear()
  state.machines = [vm(1), vm(2)]
  await expect(run()).rejects.toThrow("Ambiguous")
  state.machines = []
  state.dnsWrite = false
  await expect(run()).rejects.toThrow("permission")
  expect(state.machines).toEqual([])
})

test("a lost create response is rediscovered without a second paid create", async () => {
  const { state, run } = fixture()
  state.interrupt = true
  await expect(run()).rejects.toThrow("timeout")
  await run()
  expect(state.machines).toHaveLength(1)
  expect(state.changes.filter((c) => c === "POST /droplets")).toHaveLength(1)
})

test("replacement rolls DNS back on TLS failure and retires the old VM only after recovery", async () => {
  const { state, run } = fixture()
  state.machines = [vm(1, "mockingbird-postgres-0123456789abcdef")]
  state.records.set(host, { id: "old", name: host, type: "A", content: "192.0.2.1", comment: tag })
  state.healthy = false
  await expect(run()).rejects.toThrow("TLS failed")
  expect(state.records.get(host)?.content).toBe("192.0.2.1")
  expect(state.machines).toHaveLength(2)
  state.healthy = true
  await run()
  expect(state.machines.map((m) => m.id)).toEqual([42])
  expect(state.checks).toBe(3)
})
