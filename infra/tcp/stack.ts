import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const source = (name: string) =>
  readFileSync(
    join(import.meta.dir, name === "routes.json" ? "../../sites/fleet/src/tcp-routes.json" : name),
    "utf8",
  )
export const { host, listeners } = JSON.parse(source("routes.json")) as {
  host: string
  listeners: { service: string; port: number; starttls?: string }[]
}
export function listenerPorts(listeners: { service: string; port: number }[]) {
  const ports = new Set([80])
  const services = new Set<string>()
  for (const { service, port } of listeners) {
    if (
      !/^[a-z][a-z0-9-]*$/.test(service) ||
      service === "listeners" ||
      service.length > 48 ||
      services.has(service) ||
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      ports.has(port)
    )
      throw Error("Invalid TCP listener")
    services.add(service)
    ports.add(port)
  }
  if (!listeners.length || listeners.length > 32) throw Error("Invalid listener count")
  return [...ports].map(String)
}
const ports = listenerPorts(listeners)
if (!/^[a-z0-9-]+[.]emulates[.]dev$/.test(host)) throw Error("Invalid TCP host")
const owner = "emulates-tcp"
// Retain the previous managed gateway until the replacement has passed the
// same DNS and TLS checks as a normal update.
const legacy = "emulates-postgres"
const tag = `managed-by-${owner}`
const oldTag = `managed-by-${legacy}`
const managed = (comment: string) => comment === tag || comment === oldTag
const zone = "emulates.dev"
// The smallest Droplet is the whole budget here, so a sold-out region means another region at the
// same price, never a larger size. US East first; the rest only when nothing nearer has stock.
export const regions = ["nyc3", "nyc1", "nyc2", "atl1", "tor1", "sfo3"]
const soldOut = (error: unknown) =>
  error instanceof Error && /HTTP 422: .*\b(region|available)\b/i.test(error.message)
export function release(sha: string) {
  if (!/^[a-f0-9]{64}$/.test(sha)) throw Error("Invalid binary digest")
  const user_data = source("cloud-init.sh").replaceAll("@SHA@", sha).replaceAll("@HOST@", host)
  const machine = {
    size: "s-1vcpu-512mb-10gb",
    image: "ubuntu-24-04-x64",
    user_data,
  }
  // The region stays out of the revision: a release running anywhere is that release.
  const revision = createHash("sha256").update(JSON.stringify(machine)).digest("hex").slice(0, 16)
  const desired = {
    ...machine,
    name: `${owner}-${revision}`,
    tags: [tag],
    backups: false,
    ipv6: false,
  }
  return { desired, revision }
}
const addresses = ["0.0.0.0/0"]
export const firewall = {
  name: owner,
  tags: [tag],
  droplet_ids: [],
  inbound_rules: ports.map((ports) => ({
    protocol: "tcp",
    ports,
    sources: { addresses },
  })),
  outbound_rules: [
    // DNS, package updates, certificate renewal, WSS and clock sync.
    ...["53", "80", "443"].map((ports) => ({
      protocol: "tcp",
      ports,
      destinations: { addresses },
    })),
    ...["53", "123"].map((ports) => ({ protocol: "udp", ports, destinations: { addresses } })),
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
  sha: string
  ocean: Api
  cloudflare: Api
  ready: (ip: string) => Promise<void>
  sleep: (ms: number) => Promise<void>
  apply: boolean
  lifecycle?: "present" | "absent"
}
/** The provider's own explanation, from a DigitalOcean or Cloudflare error body. */
export function reason(body: string) {
  try {
    const { message, errors } = JSON.parse(body)
    const text = message ?? errors?.[0]?.message
    return typeof text === "string" ? `: ${text.replace(/\s+/g, " ").slice(0, 300)}` : ""
  } catch {
    return ""
  }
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
  sha,
  ocean,
  cloudflare,
  ready,
  sleep,
  apply,
  lifecycle = "present",
}: Step) {
  const changes: string[] = []
  const { desired, revision } = release(sha)
  if (Buffer.byteLength(desired.user_data) > 64000) throw Error("cloud-init exceeds metadata limit")
  const zones = await cloudflare<{ id: string }[]>(`/zones?name=${zone}`)
  const id = unique(zones, "zone")?.id
  if (!id) throw Error("Cloudflare zone unavailable")
  const dns = `/zones/${id}/dns_records`
  const record = unique(await cloudflare<RecordA[]>(`${dns}?name=${host}`), "DNS")
  if (record && (record.name !== host || record.type !== "A" || !managed(record.comment)))
    throw Error("Unmanaged DNS conflict")
  async function inventoryFor(prefix: string, label: string) {
    const result = await ocean<{ droplets: Machine[]; links?: { pages?: { next?: string } } }>(
      `/droplets?tag_name=${label}&per_page=200`,
    )
    if (
      result.links?.pages?.next ||
      result.droplets.some(
        (m) => !m.tags.includes(label) || !new RegExp(`^${prefix}-[a-f0-9]{16}$`).test(m.name),
      )
    )
      throw Error("Unrecognized gateway inventory")
    return result.droplets
  }
  const machines = (
    await Promise.all([inventoryFor(owner, tag), inventoryFor(legacy, oldTag)])
  ).flat()
  if (machines.length > 2) throw Error("Unrecognized gateway inventory")
  let server = unique(
    machines.filter((m) => m.name === desired.name),
    "release",
  )
  if (machines.length && record && !machines.some((m) => ip(m) === record.content))
    throw Error("Unexpected DNS target")
  const name = `_owner.${host}`
  const proof = unique(await cloudflare<RecordA[]>(`${dns}?name=${name}`), "ownership record")
  if (proof && (proof.type !== "TXT" || proof.name !== name || !managed(proof.comment)))
    throw Error("Unmanaged ownership record")
  const inventory = await ocean<{
    firewalls: (typeof firewall & { id: string })[]
    links?: { pages?: { next?: string } }
  }>("/firewalls?per_page=200")
  if (inventory.links?.pages?.next) throw Error("Incomplete firewall inventory")
  function ownedFirewall(prefix: string, label: string) {
    const found = unique(
      inventory.firewalls.filter((f) => f.name === prefix),
      "firewall",
    )
    if (found && (found.droplet_ids.length || found.tags.length !== 1 || found.tags[0] !== label))
      throw Error("Unmanaged firewall conflict")
    return found
  }
  const existing = ownedFirewall(owner, tag)
  const oldFirewall = ownedFirewall(legacy, oldTag)
  async function retireLegacyFirewall() {
    if (!oldFirewall) return
    changes.push("remove legacy firewall")
    if (apply) await ocean(`/firewalls/${oldFirewall.id}`, "DELETE")
  }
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
    await retireLegacyFirewall()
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
      for (const region of regions) {
        try {
          const created = await ocean<{ droplet: Machine }>("/droplets", "POST", {
            ...desired,
            region,
          })
          server = created.droplet
          changes.push(`use ${region}`)
          break
        } catch (error) {
          if (!soldOut(error) || region === regions.at(-1)) throw error
        }
      }
    }
  }
  if (!apply) {
    if (
      !record ||
      !server ||
      record.content !== ip(server) ||
      record.comment !== tag ||
      record.proxied ||
      record.ttl !== 60
    )
      changes.push("reconcile DNS")
    if (previous) changes.push("retire previous release after verification")
    await retireLegacyFirewall()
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
  const setDNS = async (content: string, comment = tag) =>
    cloudflare(record ? `${dns}/${record.id}` : dns, record ? "PUT" : "POST", {
      ...target,
      comment,
      content,
    })
  async function verifyTarget(content: string, comment: string) {
    const live = unique(await cloudflare<RecordA[]>(`${dns}?name=${host}`), "DNS")
    if (
      !live ||
      live.name !== host ||
      live.type !== "A" ||
      live.proxied ||
      live.content !== content ||
      live.comment !== comment
    )
      throw Error("DNS changed during rollout")
  }
  if (
    !record ||
    record.content !== address ||
    record.comment !== tag ||
    record.proxied ||
    record.ttl !== 60
  ) {
    changes.push("reconcile DNS")
    await setDNS(address)
  }
  try {
    await ready(address)
  } catch (error) {
    if (previous && record && ip(previous) === record.content && record.content !== address) {
      await verifyTarget(address, tag)
      await setDNS(record.content, record.comment)
      // Avoid paying for a failed candidate after the previous endpoint is
      // demonstrably serving again. Leave both intact if recovery is uncertain.
      await sleep(90000)
      await verifyTarget(record.content, record.comment)
      await ready(record.content)
      await ocean(`/droplets/${server.id}`, "DELETE")
    }
    throw error
  }
  if (previous) {
    if (previous.id === server.id) throw Error("Invalid retirement")
    await sleep(90000)
    await verifyTarget(address, tag)
    await ready(address)
    changes.push("retire previous release")
    await ocean(`/droplets/${previous.id}`, "DELETE")
  }
  await retireLegacyFirewall()
  return changes
}
