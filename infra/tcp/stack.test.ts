import { expect, test } from "bun:test"
import {
  type Api,
  firewall,
  host,
  listenerPorts,
  reason,
  reconcile,
  regions,
  release,
} from "./stack.js"

const sha = "a".repeat(64)
const { desired } = release(sha)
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
    legacy: null as (typeof firewall & { id: string }) | null,
    records: new Map<string, Record<string, unknown>>(),
    changes: [] as string[],
    healthy: true,
    failedAddress: "",
    dnsWrite: true,
    checks: 0,
    interrupt: false,
    rejections: {} as Record<string, string>,
    tried: [] as { region: string; size: string }[],
  }
  // Provider responses are JSON. Record mutations to detect unexpected writes.
  const ocean = (async (
    path: string,
    method = "GET",
    body?: typeof firewall & { region: string; size: string },
  ) => {
    if (method !== "GET") state.changes.push(`${method} ${path}`)
    if (path.startsWith("/droplets?"))
      return {
        droplets: state.machines.filter((m) => m.tags.some((t) => path.includes(`tag_name=${t}&`))),
      }
    if (path.startsWith("/firewalls?"))
      return { firewalls: [state.firewall, state.legacy].filter(Boolean) }
    if (method === "DELETE" && path === "/firewalls/legacy") {
      state.legacy = null
      return
    }
    if (path.startsWith("/tags?")) return { tags: [] }
    if (path === "/tags") return {}
    if (path.startsWith("/firewalls") && body) {
      state.firewall = { ...body, id: "fw" }
      return {}
    }
    if (path === "/droplets" && method === "POST") {
      if (!body) throw Error("missing droplet")
      state.tried.push({ region: body.region, size: body.size })
      const rejection = state.rejections[body.region]
      if (rejection) throw Error(`POST /droplets returned HTTP 422: ${rejection}`)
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
      sha,
      apply,
      lifecycle,
      ocean,
      cloudflare,
      sleep: async () => {},
      ready: async (address) => {
        state.checks++
        if (!state.healthy || address === state.failedAddress) throw Error("TLS failed")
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
  expect(desired.user_data).not.toContain("@SHA@")
  expect(desired.user_data).not.toContain("@HOST@")
  expect(desired.user_data).toMatch(/emulates\.dev\/tcp\/[a-f0-9]{64}\.bin/)
  expect(desired.user_data).toContain("sha256sum -c -")
  expect(desired.user_data).not.toContain("nodejs")
  expect(desired.name).toMatch(/^emulates-tcp-[a-f0-9]{16}$/)
  expect(firewall.outbound_rules.some((rule) => rule.ports === "all")).toBe(false)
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
  const legacy = "managed-by-emulates-postgres"
  state.legacy = { ...firewall, id: "legacy", name: "emulates-postgres", tags: [legacy] }
  state.machines = [{ ...vm(1, "emulates-postgres-0123456789abcdef"), tags: [legacy] }]
  state.records.set(host, {
    id: "old",
    name: host,
    type: "A",
    content: "192.0.2.1",
    comment: legacy,
  })
  state.healthy = false
  await expect(run()).rejects.toThrow("TLS failed")
  expect(state.records.get(host)).toMatchObject({ content: "192.0.2.1", comment: legacy })
  expect(state.machines).toHaveLength(2)
  expect(state.legacy).not.toBeNull()
  state.healthy = true
  await run()
  expect(state.legacy).toBeNull()
  expect(state.changes.slice(-2)).toEqual(["DELETE /droplets/1", "DELETE /firewalls/legacy"])
  expect(state.records.get(host)?.comment).toBe(tag)
  expect(state.machines.map((m) => m.id)).toEqual([42])
  expect(state.checks).toBe(4)
})

test("a verified rollback releases the failed paid candidate", async () => {
  const { state, run } = fixture()
  state.machines = [vm(1, "emulates-tcp-0123456789abcdef")]
  state.records.set(host, { id: "old", name: host, type: "A", content: "192.0.2.1", comment: tag })
  state.failedAddress = "192.0.2.42"
  await expect(run()).rejects.toThrow("TLS failed")
  expect(state.machines.map((m) => m.id)).toEqual([1])
  expect(state.records.get(host)?.content).toBe("192.0.2.1")
})

test("only a verified binary digest may select an artifact", () => {
  expect(() => release("../foreign")).toThrow("Invalid binary digest")
  expect(release("b".repeat(64)).desired.name).not.toBe(desired.name)
  expect(desired.user_data).toContain(`${sha}  /opt/emulates/tcp.new`)
})

test("changing the port list only reconciles the firewall on the same release", async () => {
  const { state, run } = fixture()
  await run()
  const before = state.machines[0]
  state.firewall = { ...firewall, id: "fw", inbound_rules: firewall.inbound_rules.slice(0, 1) }
  state.changes = []
  await run()
  expect(state.changes).toEqual(["PUT /firewalls/fw"])
  expect(state.machines[0]).toEqual(before)
  const a = { service: "echo", port: 6380 }
  expect(listenerPorts([a])).toEqual(["80", "6380"])
  for (const b of [
    { ...a, service: "other" },
    { ...a, port: 6381 },
    { service: "bad/name", port: 1234 },
    { service: "bad", port: 22 },
  ]) {
    expect(() => listenerPorts([a, b])).toThrow()
  }
})

test("a rejected provider request keeps the provider's explanation", () => {
  expect(reason('{"id":"unprocessable_entity","message":"droplet limit\\nreached"}')).toBe(
    ": droplet limit reached",
  )
  expect(reason('{"success":false,"errors":[{"code":9109,"message":"Invalid token"}]}')).toBe(
    ": Invalid token",
  )
  for (const body of ["", "<html>", "null", "{}", '{"message":1}']) expect(reason(body)).toBe("")
})

test("a sold-out region moves to the next one and never to a larger Droplet", async () => {
  const soldOut = "Size is not available in this region."
  const { state, run } = fixture()
  state.rejections = { nyc3: soldOut, nyc1: soldOut }
  expect(await run()).toContain("use nyc2")
  expect(state.tried.map((t) => t.region)).toEqual(["nyc3", "nyc1", "nyc2"])
  expect(state.machines).toHaveLength(1)
  // Stock returning to an earlier region does not buy a second machine.
  state.rejections = {}
  expect(await run()).toEqual([])
  expect(state.tried).toHaveLength(3)

  const empty = fixture()
  empty.state.rejections = Object.fromEntries(regions.map((region) => [region, soldOut]))
  await expect(empty.run()).rejects.toThrow(soldOut)
  expect(empty.state.tried.map((t) => t.region)).toEqual(regions)
  expect(empty.state.machines).toEqual([])

  const limited = fixture()
  limited.state.rejections = { nyc3: "creating this droplet will exceed your droplet limit" }
  await expect(limited.run()).rejects.toThrow("droplet limit")
  expect(limited.state.tried).toHaveLength(1)

  const sizes = [state, empty.state, limited.state].flatMap((s) => s.tried.map((t) => t.size))
  expect(new Set(sizes)).toEqual(new Set(["s-1vcpu-512mb-10gb"]))
})
