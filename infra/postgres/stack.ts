import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"

const source = (name: string) => readFileSync(join(import.meta.dir, name), "utf8")
const program = gzipSync(source("gateway.mjs")).toString("base64")
const user_data = source("cloud-init.sh").replace("@GATEWAY@", program)
export const host = "db.mockingbird.codes"
const owner = "mockingbird-postgres"
const tag = `managed-by-${owner}`
const zone = "mockingbird.codes"
const machine = { region: "nyc3", size: "s-1vcpu-512mb-10gb", image: "ubuntu-24-04-x64", user_data }
const revision = createHash("sha256").update(JSON.stringify(machine)).digest("hex").slice(0, 16)
export const desired = {
  ...machine,
  name: `${owner}-${revision}`,
  tags: [tag],
  backups: false,
  ipv6: false,
}
const addresses = ["0.0.0.0/0"]
export const firewall = {
  name: owner,
  tags: [tag],
  droplet_ids: [],
  inbound_rules: ["80", "5432"].map((ports) => ({
    protocol: "tcp",
    ports,
    sources: { addresses },
  })),
  outbound_rules: [
    { protocol: "tcp", ports: "all", destinations: { addresses } },
    { protocol: "udp", ports: "all", destinations: { addresses } },
  ],
}
type Machine = {
  id: number
  name: string
  tags: string[]
  status: string
  networks: { v4: { type: string; ip_address: string }[] }
}
type RecordA = {
  id: string
  name: string
  type: string
  comment: string
  content: string
  proxied: boolean
  ttl: number
}
export type Api = <T>(path: string, method?: string, body?: unknown) => Promise<T>
type Step = {
  ocean: Api
  cloudflare: Api
  ready: (ip: string) => Promise<void>
  sleep: (ms: number) => Promise<void>
  apply: boolean
  lifecycle?: "present" | "absent"
}
const ip = (m: Machine) => m.networks.v4.find((n) => n.type === "public")?.ip_address
function unique<T>(items: T[], label: string) {
  if (items.length > 1) throw Error(`Ambiguous ${label}`)
  return items[0]
}
function sameRules(actual: typeof firewall) {
  const normalize = (rules: unknown[]) =>
    rules
      .map((item) => {
        const rule = item as {
          protocol: string
          ports: string
          sources?: object
          destinations?: object
        }
        const scope = rule.sources ?? rule.destinations ?? {}
        const targets = Object.entries(scope)
          .filter(([, v]) => v?.length)
          .sort()
        return JSON.stringify([
          rule.protocol,
          rule.ports === "1-65535" ? "all" : rule.ports,
          targets,
        ])
      })
      .sort()
      .join("|")
  return (
    actual.tags.length === 1 &&
    actual.tags[0] === tag &&
    !actual.droplet_ids.length &&
    normalize(actual.inbound_rules) === normalize(firewall.inbound_rules) &&
    normalize(actual.outbound_rules) === normalize(firewall.outbound_rules)
  )
}

// State lives in provider resource identities. A retry rediscovers a partially
// created release. Never adopt an unrelated DNS record or a shared firewall.
export async function reconcile({
  ocean,
  cloudflare,
  ready,
  sleep,
  apply,
  lifecycle = "present",
}: Step) {
  const changes: string[] = []
  if (Buffer.byteLength(user_data) > 64000) throw Error("cloud-init exceeds metadata limit")
  const zones = await cloudflare<{ id: string }[]>(`/zones?name=${zone}`)
  const id = unique(zones, "zone")?.id
  if (!id) throw Error("Cloudflare zone unavailable")
  const dns = `/zones/${id}/dns_records`
  const record = unique(await cloudflare<RecordA[]>(`${dns}?name=${host}`), "DNS")
  if (record && (record.name !== host || record.type !== "A" || record.comment !== tag))
    throw Error("Unmanaged DNS conflict")
  const machines = (await ocean<{ droplets: Machine[] }>(`/droplets?tag_name=${tag}&per_page=200`))
    .droplets
  if (
    machines.length > 2 ||
    machines.some(
      (m) => !m.tags.includes(tag) || !/^mockingbird-postgres-[a-f0-9]{16}$/.test(m.name),
    )
  )
    throw Error("Unrecognized gateway inventory")
  let server = unique(
    machines.filter((m) => m.name === desired.name),
    "release",
  )
  if (machines.length && record && !machines.some((m) => ip(m) === record.content))
    throw Error("Unexpected DNS target")
  const name = `_owner.${host}`
  const proof = unique(await cloudflare<RecordA[]>(`${dns}?name=${name}`), "ownership record")
  if (proof && (proof.type !== "TXT" || proof.comment !== tag))
    throw Error("Unmanaged ownership record")
  const inventory = await ocean<{
    firewalls: (typeof firewall & { id: string })[]
    links?: { pages?: { next?: string } }
  }>("/firewalls?per_page=200")
  if (inventory.links?.pages?.next) throw Error("Incomplete firewall inventory")
  const existing = unique(
    inventory.firewalls.filter((f) => f.name === owner),
    "firewall",
  )
  if (
    existing &&
    (existing.droplet_ids.length || existing.tags.length !== 1 || existing.tags[0] !== tag)
  )
    throw Error("Unmanaged firewall conflict")
  if (lifecycle === "absent") {
    for (const entry of [record, proof]) {
      if (!entry) continue
      changes.push(`remove ${entry.name}`)
      if (apply) await cloudflare(`${dns}/${entry.id}`, "DELETE")
    }
    if (record && apply) await sleep(90000)
    for (const machine of machines) {
      changes.push(`retire ${machine.name}`)
      if (apply) await ocean(`/droplets/${machine.id}`, "DELETE")
    }
    if (existing) {
      changes.push("remove gateway firewall")
      if (apply) await ocean(`/firewalls/${existing.id}`, "DELETE")
    }
    return changes
  }
  // A superseded failed rollout can leave two older releases. Only remove
  // the inactive one after proving the current DNS target still serves TLS.
  let older = machines.filter((m) => m.name !== desired.name)
  if (older.length === 2 && record) {
    const inactive = older.find((m) => ip(m) !== record.content)
    if (inactive) {
      changes.push("retire superseded candidate")
      if (apply) {
        await ready(record.content)
        await ocean(`/droplets/${inactive.id}`, "DELETE")
      }
      older = older.filter((m) => m.id !== inactive.id)
    }
  }
  const previous = unique(older, "previous release")
  if (!existing || !sameRules(existing)) {
    changes.push("reconcile firewall")
    if (apply) {
      if (!existing) {
        const tags = await ocean<{
          tags: { name: string }[]
          links?: { pages?: { next?: string } }
        }>("/tags?per_page=200")
        if (tags.links?.pages?.next) throw Error("Incomplete tag inventory")
        if (!tags.tags.some((t) => t.name === tag)) await ocean("/tags", "POST", { name: tag })
      }
      await ocean(
        existing ? `/firewalls/${existing.id}` : "/firewalls",
        existing ? "PUT" : "POST",
        firewall,
      )
    }
  }
  if (!server) {
    changes.push(`create ${desired.name}`)
    if (apply) {
      // The paid create must not be the first time we discover a read-only
      // Cloudflare token. A dedicated ownership TXT can survive interrupted runs.
      await cloudflare(proof ? `${dns}/${proof.id}` : dns, proof ? "PUT" : "POST", {
        name,
        type: "TXT",
        content: `"${revision}"`,
        ttl: 60,
        comment: tag,
      })
      server = (await ocean<{ droplet: Machine }>("/droplets", "POST", desired)).droplet
    }
  }
  if (!apply) {
    if (!record || !server || record.content !== ip(server) || record.proxied || record.ttl !== 60)
      changes.push("reconcile DNS")
    if (previous) changes.push("retire previous release after verification")
    return changes
  }
  if (!server) throw Error("Missing gateway")
  for (let attempt = 0; attempt < 60 && (server.status !== "active" || !ip(server)); attempt++) {
    await sleep(5000)
    server = (await ocean<{ droplet: Machine }>(`/droplets/${server.id}`)).droplet
  }
  const address = ip(server)
  if (server.status !== "active" || !address) throw Error("Gateway did not become active")
  const target = { type: "A", name: host, ttl: 60, proxied: false, comment: tag, content: address }
  const setDNS = async (content: string) =>
    cloudflare(record ? `${dns}/${record.id}` : dns, record ? "PUT" : "POST", {
      ...target,
      content,
    })
  if (!record || record.content !== address || record.proxied || record.ttl !== 60) {
    changes.push("reconcile DNS")
    await setDNS(address)
  }
  try {
    await ready(address)
  } catch (error) {
    if (previous && record && ip(previous) === record.content && record.content !== address)
      await setDNS(record.content)
    throw error
  }
  if (previous) {
    if (previous.id === server.id) throw Error("Invalid retirement")
    await sleep(90000)
    const live = await cloudflare<RecordA[]>(`${dns}?name=${host}`)
    if (live.length !== 1 || live[0]?.content !== address || live[0]?.comment !== tag)
      throw Error("DNS changed during rollout")
    await ready(address)
    changes.push("retire previous release")
    await ocean(`/droplets/${previous.id}`, "DELETE")
  }
  return changes
}
