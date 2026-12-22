import { globMatch, latin1 } from "./bytes.ts"
import type { RedisClock } from "./clock.ts"
import { firstIndex } from "./ordered.ts"

export type { RedisClock }
export { globMatch }

// Entries, members and pending items are replaced, never changed in place, and so are the bytes
// they hold: a snapshot shares them with the live database (see `copyValue`).

/** An entry id as written (`ms-seq`) and as compared. */
export interface StreamId {
  readonly id: string
  readonly ms: bigint
  readonly seq: bigint
}

export interface StreamEntry extends StreamId {
  readonly fields: readonly Uint8Array[]
}

export interface PelItem {
  readonly id: string
  readonly consumer: string
  readonly deliveries: number
  readonly deliveredAt: number
}

export interface StreamConsumer {
  readonly seenAt: number
}

export interface ConsumerGroup {
  readonly name: string
  lastId: string
  consumers: Map<string, StreamConsumer>
  /** Delivered and not yet acknowledged. Written by `stream-commands.ts` only, which keeps it in order. */
  pel: ReadonlyMap<string, PelItem>
}

export interface StreamState {
  entries: StreamEntry[]
  groups: Map<string, ConsumerGroup>
  /** The last id given out; `0-0` before the first. */
  lastMs: bigint
  lastSeq: bigint
}

export interface ZMember {
  readonly member: Uint8Array
  readonly score: number
}

export type Value =
  | { readonly kind: "string"; readonly bytes: Uint8Array }
  | { readonly kind: "list"; items: Uint8Array[] }
  | { readonly kind: "set"; members: Map<string, Uint8Array> }
  /** Members are written by `zset.ts` only, which keeps them in order. */
  | { readonly kind: "zset"; readonly members: ReadonlyMap<string, ZMember> }
  | { readonly kind: "hash"; fields: Map<string, Uint8Array>; fieldExpires?: Map<string, number> }
  | { readonly kind: "stream"; stream: StreamState }

export function emptyStream(): StreamState {
  return { entries: [], groups: new Map(), lastMs: 0n, lastSeq: 0n }
}

/** A copy that later writes to either of the two do not reach. */
export function copyValue(value: Value): Value {
  switch (value.kind) {
    case "string":
      return value
    case "list":
      return { kind: "list", items: value.items.slice() }
    case "set":
      return { kind: "set", members: new Map(value.members) }
    case "zset":
      return { kind: "zset", members: new Map(value.members) }
    case "hash":
      return {
        kind: "hash",
        fields: new Map(value.fields),
        ...(value.fieldExpires ? { fieldExpires: new Map(value.fieldExpires) } : {}),
      }
    case "stream": {
      const { entries, groups, lastMs, lastSeq } = value.stream
      const copies = new Map<string, ConsumerGroup>()
      for (const [name, group] of groups)
        copies.set(name, {
          ...group,
          consumers: new Map(group.consumers),
          pel: new Map(group.pel),
        })
      return {
        kind: "stream",
        stream: { entries: entries.slice(), groups: copies, lastMs, lastSeq },
      }
    }
  }
}

/** One key with everything known about it. */
interface Entry {
  readonly key: string
  /** Grows with every new key: the order of `KEYS`, and what a `SCAN` cursor holds. */
  readonly number: number
  value: Value
  /** When the key expires, in clock milliseconds, or null. */
  expires: number | null
  /** Neither the key nor one of its hash fields expires before this moment. */
  due: number
  /** Grows with every use of any key, for LRU eviction. */
  tick: number
  /** When the key was last used, for `OBJECT IDLETIME`. */
  usedAt: number
  /** Size of the value, or -1 when it changed since it was last measured. */
  bytes: number
  removed: boolean
  /** Set once a scan pages through the members (see `scanMembers`). */
  scan?: { slots: Slot[]; last: number; stale: boolean }
}

/** A member of a collection being scanned; numbered like the keys are. */
interface Slot {
  readonly name: string
  readonly number: number
}

/** What a scan returns: the cursor to go on from is 0 at the end. */
export interface Page {
  readonly names: string[]
  readonly next: number
}

/** A key as a snapshot holds it. */
export interface SavedKey {
  readonly key: string
  readonly value: Value
  readonly expires: number | null
  readonly tick: number
  readonly usedAt: number
}

/** A database at one moment. Later writes do not reach it. */
export interface DatabasePoint {
  readonly keys: readonly SavedKey[]
  readonly gens: ReadonlyMap<string, number>
  readonly tick: number
}

export class Database {
  private entries = new Map<string, Entry>()
  /** Every entry by number. Removed ones stay until they outnumber the live ones. */
  private order: Entry[] = []
  private number = 0
  private tick = 0
  /** Nothing in this database expires before this moment. */
  private due = Number.POSITIVE_INFINITY
  /** How often each key was written. Counts on after a key is removed, for `WATCH`. */
  private gens = new Map<string, number>()
  /** Called with each key removed because its TTL passed (keyspace `expired` events). */
  onExpired: ((key: string) => void) | undefined

  constructor(private readonly clock: RedisClock) {}

  now(): number {
    return this.clock.now()
  }

  snapshot(): DatabasePoint {
    const keys: SavedKey[] = []
    for (const { key, value, expires, tick, usedAt } of this.entries.values())
      keys.push({ key, value: copyValue(value), expires, tick, usedAt })
    return { keys, gens: new Map(this.gens), tick: this.tick }
  }

  restore(point: DatabasePoint): void {
    this.empty()
    for (const saved of point.keys) {
      const entry = this.insert(saved.key, copyValue(saved.value))
      entry.expires = saved.expires
      entry.tick = saved.tick
      entry.usedAt = saved.usedAt
      if (saved.expires !== null) this.expiresBy(entry, saved.expires)
    }
    this.gens = new Map(point.gens)
    this.tick = point.tick
  }

  private empty(): void {
    this.entries = new Map()
    this.order = []
    this.number = 0
    this.due = Number.POSITIVE_INFINITY
  }

  private insert(key: string, value: Value): Entry {
    const entry: Entry = {
      key,
      number: ++this.number,
      value,
      expires: null,
      due: Number.POSITIVE_INFINITY,
      tick: 0,
      usedAt: 0,
      bytes: -1,
      removed: false,
    }
    this.entries.set(key, entry)
    this.order.push(entry)
    this.noteFieldExpiries(entry)
    return entry
  }

  private bump(key: string): void {
    this.gens.set(key, (this.gens.get(key) ?? 0) + 1)
  }

  private expiresBy(entry: Entry, at: number): void {
    if (at < entry.due) entry.due = at
    if (at < this.due) this.due = at
  }

  private noteFieldExpiries(entry: Entry): void {
    if (entry.value.kind !== "hash" || !entry.value.fieldExpires) return
    for (const at of entry.value.fieldExpires.values()) this.expiresBy(entry, at)
  }

  /** Remove the key if it has expired, or the fields of a hash that have. True when it is gone. */
  private expire(entry: Entry): boolean {
    const now = this.clock.now()
    if (entry.expires !== null && entry.expires <= now) {
      this.remove(entry)
      this.onExpired?.(entry.key)
      return true
    }
    let due = entry.expires ?? Number.POSITIVE_INFINITY
    const { value } = entry
    if (value.kind === "hash" && value.fieldExpires) {
      let changed = false
      for (const [field, at] of value.fieldExpires) {
        if (value.fields.has(field) && at > now) {
          due = Math.min(due, at)
          continue
        }
        value.fieldExpires.delete(field)
        if (value.fields.delete(field)) changed = true
      }
      if (changed) {
        this.changed(entry)
        // A hash left empty goes away.
        if (value.fields.size === 0) {
          this.remove(entry)
          return true
        }
      }
    }
    entry.due = due
    return false
  }

  /** Remove everything that has expired, oldest key first. */
  expireDue(): void {
    const now = this.clock.now()
    if (this.due > now) return
    let due = Number.POSITIVE_INFINITY
    for (const entry of this.entries.values())
      if (entry.due > now || !this.expire(entry)) due = Math.min(due, entry.due)
    this.due = due
  }

  private live(key: string): Entry | undefined {
    const entry = this.entries.get(key)
    if (entry === undefined || entry.due === Number.POSITIVE_INFINITY) return entry
    return entry.due <= this.clock.now() && this.expire(entry) ? undefined : entry
  }

  private remove(entry: Entry): void {
    this.entries.delete(entry.key)
    entry.removed = true
    this.bump(entry.key)
    // With no key left, no cursor can miss one.
    if (this.entries.size === 0) this.empty()
    else if (this.order.length > 2 * this.entries.size + 32) this.dropRemoved()
  }

  private dropRemoved(): void {
    this.order = this.order.filter((entry) => !entry.removed)
  }

  private touch(entry: Entry): void {
    entry.tick = ++this.tick
    entry.usedAt = this.clock.now()
  }

  private changed(entry: Entry): void {
    this.bump(entry.key)
    entry.bytes = -1
    if (entry.scan) entry.scan.stale = true
  }

  generation(key: string): number {
    this.live(key)
    return this.gens.get(key) ?? 0
  }

  get(key: string): Value | undefined {
    const entry = this.live(key)
    if (entry) this.touch(entry)
    return entry?.value
  }

  /** Read a value without counting as an access (`OBJECT`, `MEMORY USAGE`). */
  peek(key: string): Value | undefined {
    return this.live(key)?.value
  }

  /** Milliseconds since the key was last read or written, or null when it does not exist. */
  idleMs(key: string): number | null {
    const entry = this.live(key)
    return entry ? Math.max(0, this.clock.now() - entry.usedAt) : null
  }

  has(key: string): boolean {
    return this.get(key) !== undefined
  }

  /** Store a value, or say that the one stored was changed. An existing key keeps its TTL. */
  put(key: string, value: Value): void {
    let entry = this.live(key)
    if (entry === undefined) entry = this.insert(key, value)
    else if (entry.value !== value) {
      entry.value = value
      this.noteFieldExpiries(entry)
    }
    this.changed(entry)
    this.touch(entry)
  }

  /** Elements of the collection at `key` were removed. An empty one takes its key with it. */
  shrunk(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    const { value } = entry
    const empty =
      (value.kind === "list" && value.items.length === 0) ||
      (value.kind === "set" && value.members.size === 0) ||
      (value.kind === "zset" && value.members.size === 0) ||
      (value.kind === "hash" && value.fields.size === 0)
    if (empty) this.delete(key)
    else this.put(key, value)
  }

  setExpiry(key: string, at: number | null): void {
    const entry = this.entries.get(key)
    if (!entry) return
    entry.expires = at
    if (at !== null) this.expiresBy(entry, at)
    this.bump(key)
  }

  /** Set when a field of the hash at `key` expires. The caller puts the hash afterwards. */
  setFieldExpiry(key: string, field: string, at: number): void {
    const entry = this.entries.get(key)
    if (entry?.value.kind !== "hash") return
    entry.value.fieldExpires ??= new Map()
    entry.value.fieldExpires.set(field, at)
    this.expiresBy(entry, at)
  }

  expiry(key: string): number | null {
    return this.live(key)?.expires ?? null
  }

  pttl(key: string): number {
    const entry = this.live(key)
    if (!entry) return -2
    return entry.expires === null ? -1 : Math.max(0, entry.expires - this.clock.now())
  }

  delete(key: string): boolean {
    const entry = this.live(key)
    if (entry) this.remove(entry)
    return entry !== undefined
  }

  /** Move a value and its TTL to another key, over what is there. */
  rename(source: string, dest: string): boolean {
    const entry = this.live(source)
    if (!entry) return false
    this.remove(entry)
    this.put(dest, entry.value)
    this.setExpiry(dest, entry.expires)
    return true
  }

  /** How many keys there are (`DBSIZE`). */
  size(): number {
    this.expireDue()
    return this.entries.size
  }

  keys(): string[] {
    this.expireDue()
    return [...this.entries.keys()]
  }

  matching(pattern: string): string[] {
    const keys = this.keys()
    return pattern === "*" ? keys : keys.filter((key) => globMatch(pattern, key))
  }

  /** Every key as it is, without counting as an access and without removing expired ones. */
  all(): Iterable<Readonly<Pick<Entry, "key" | "value" | "expires">>> {
    return this.entries.values()
  }

  /** The key at `index` in the order of `keys()`. */
  keyAt(index: number): string | undefined {
    this.expireDue()
    if (this.order.length > this.entries.size) this.dropRemoved()
    return this.order[index]?.key
  }

  /**
   * Up to `count` keys `accept` takes, from `cursor` on. A cursor is the number of the last key
   * returned, so keys that come and go between two calls never make a scan skip one that stays.
   */
  scan(cursor: number, count: number, accept: (key: string, value: Value) => boolean): Page {
    this.expireDue()
    const names: string[] = []
    let next = cursor
    const start = firstIndex(this.order, (entry) => entry.number > cursor)
    for (let i = start; i < this.order.length; i++) {
      const entry = this.order[i]
      if (!entry || entry.removed || !accept(entry.key, entry.value)) continue
      if (names.length === count) return { names, next }
      names.push(entry.key)
      next = entry.number
    }
    return { names, next: 0 }
  }

  /**
   * Up to `count` members of the hash, set or sorted set at `key`, from `cursor` on, in the order
   * they were added. Cursors work as in `scan`.
   */
  scanMembers(key: string, cursor: number, count: number): Page {
    const entry = this.live(key)
    if (!entry) return { names: [], next: 0 }
    const { value } = entry
    const members =
      value.kind === "hash"
        ? value.fields
        : value.kind === "set" || value.kind === "zset"
          ? value.members
          : new Map<string, unknown>()
    entry.scan ??= { slots: [], last: 0, stale: true }
    const { scan } = entry
    if (scan.stale) {
      // Members that stayed are still in the same order; a new one is not found and comes last.
      const former = scan.slots
      let at = 0
      scan.slots = []
      for (const name of members.keys()) {
        while (at < former.length && former[at]?.name !== name) at++
        scan.slots.push(former[at++] ?? { name, number: ++scan.last })
      }
      scan.stale = false
    }
    const start = firstIndex(scan.slots, (slot) => slot.number > cursor)
    const page = scan.slots.slice(start, start + count)
    const more = start + count < scan.slots.length
    return { names: page.map((slot) => slot.name), next: more ? (page.at(-1)?.number ?? 0) : 0 }
  }

  clear(): void {
    for (const key of this.entries.keys()) this.bump(key)
    this.empty()
  }

  memory(): number {
    let total = 0
    for (const entry of this.entries.values()) {
      if (entry.bytes < 0) entry.bytes = valueBytes(entry.value)
      total += entry.key.length + entry.bytes
    }
    return total
  }

  evictLru(): string | null {
    let oldest: Entry | undefined
    for (const entry of this.entries.values())
      if (oldest === undefined || entry.tick < oldest.tick) oldest = entry
    if (!oldest) return null
    this.remove(oldest)
    return oldest.key
  }
}

function valueBytes(value: Value): number {
  let sum = 0
  switch (value.kind) {
    case "string":
      return value.bytes.length
    case "list":
      for (const item of value.items) sum += item.length
      return sum
    case "set":
      for (const member of value.members.values()) sum += member.length
      return sum
    case "zset":
      for (const { member } of value.members.values()) sum += member.length + 8
      return sum
    case "hash":
      for (const [field, bytes] of value.fields) sum += field.length + bytes.length
      return sum
    case "stream":
      for (const { id, fields } of value.stream.entries) {
        sum += id.length
        for (const field of fields) sum += field.length
      }
      return sum
  }
}

export function memberKey(bytes: Uint8Array): string {
  return latin1(bytes)
}
