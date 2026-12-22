import type { DatabasePoint, SavedKey, Value } from "./store.ts"

/** JSON representation preserves binary values, maps and stream bigint IDs across processes. */
export const encodePortable = (value: unknown): unknown => {
  if (typeof value === "bigint") return { $redis: "bigint", value: String(value) }
  if (value instanceof Uint8Array) return { $redis: "bytes", value: Array.from(value) }
  if (value instanceof Map)
    return {
      $redis: "map",
      value: [...value].map(([k, v]) => [encodePortable(k), encodePortable(v)]),
    }
  if (Array.isArray(value)) return value.map(encodePortable)
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodePortable(v)]))
  return value
}
export const decodePortable = (value: unknown, depth = 0): unknown => {
  if (depth > 100) throw new Error("Redis archive is too deeply nested")
  const decode = (v: unknown): unknown => decodePortable(v, depth + 1)
  if (Array.isArray(value)) return value.map(decode)
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    if (
      record.$redis === "bigint" &&
      typeof record.value === "string" &&
      /^-?\d+$/.test(record.value)
    )
      return BigInt(record.value)
    if (
      record.$redis === "bytes" &&
      Array.isArray(record.value) &&
      record.value.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)
    )
      return new Uint8Array(record.value)
    if (
      record.$redis === "map" &&
      Array.isArray(record.value) &&
      record.value.every((p) => Array.isArray(p) && p.length === 2)
    )
      return new Map(record.value.map((p) => [decode(p[0]), decode(p[1])]))
    if (record.$redis !== undefined) throw new Error("invalid Redis archive tag")
    return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, decode(v)]))
  }
  return value
}

/** A database as an `emulates.redis/v1` archive holds it: a map for each property of a key. */
interface PortableDatabase {
  values: Map<string, Value>
  expires: Map<string, number>
  gens: Map<string, number>
  /** When each key was last used: in uses of the database, and in clock milliseconds. */
  lru: Map<string, number>
  touched?: Map<string, number>
  order: string[]
  tick: number
}

export function toPortable({ keys, gens, tick }: DatabasePoint): PortableDatabase {
  const column = <T>(of: (key: SavedKey) => T) => new Map(keys.map((key) => [key.key, of(key)]))
  const expires = new Map<string, number>()
  for (const key of keys) if (key.expires !== null) expires.set(key.key, key.expires)
  return {
    values: column((key) => key.value),
    expires,
    gens: new Map(gens),
    lru: column((key) => key.tick),
    touched: column((key) => key.usedAt),
    order: keys.map((key) => key.key),
    tick,
  }
}

/** Reads what `toPortable` wrote, in this version or an earlier one, or throws. */
export function fromPortable(value: unknown, now: number): DatabasePoint {
  assertPortableDatabase(value)
  const { values, expires, gens, lru, touched, order, tick } = value
  const keys: SavedKey[] = []
  for (const key of new Set([...order, ...values.keys()])) {
    const stored = values.get(key)
    if (!stored) continue
    // Earlier versions wrote -1 for a stream that has not given out an id.
    if (stored.kind === "stream" && stored.stream.lastMs < 0n) stored.stream.lastMs = 0n
    keys.push({
      key,
      value: stored,
      expires: expires.get(key) ?? null,
      tick: lru.get(key) ?? 0,
      usedAt: touched?.get(key) ?? now,
    })
  }
  return { keys, gens, tick }
}

/** Reject malformed tagged state before it can replace a live engine. */
function assertPortableDatabase(value: unknown): asserts value is PortableDatabase {
  const object = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v)
  const stringMap = (v: unknown): v is Map<string, unknown> =>
    v instanceof Map && [...v.keys()].every((k) => typeof k === "string")
  const bytes = (v: unknown) => v instanceof Uint8Array
  const byteList = (v: unknown) => Array.isArray(v) && v.every(bytes)
  const numericMap = (v: unknown) =>
    stringMap(v) && [...v.values()].every((n) => typeof n === "number" && Number.isFinite(n))
  if (
    !object(value) ||
    !stringMap(value.values) ||
    !numericMap(value.expires) ||
    !numericMap(value.gens) ||
    !numericMap(value.lru) ||
    (value.touched !== undefined && !numericMap(value.touched)) ||
    !Array.isArray(value.order) ||
    !value.order.every((k) => typeof k === "string") ||
    !Number.isSafeInteger(value.tick)
  )
    throw new Error("invalid Redis database archive")
  for (const row of value.values.values()) {
    if (!object(row)) throw new Error("invalid Redis archived value")
    if ((row.kind === "string" && bytes(row.bytes)) || (row.kind === "list" && byteList(row.items)))
      continue
    if (row.kind === "set" && stringMap(row.members) && [...row.members.values()].every(bytes))
      continue
    if (
      row.kind === "hash" &&
      stringMap(row.fields) &&
      [...row.fields.values()].every(bytes) &&
      (row.fieldExpires === undefined || numericMap(row.fieldExpires))
    )
      continue
    if (
      row.kind === "zset" &&
      stringMap(row.members) &&
      [...row.members.values()].every(
        (m) =>
          object(m) && bytes(m.member) && typeof m.score === "number" && !Number.isNaN(m.score),
      )
    )
      continue
    if (row.kind === "stream" && object(row.stream)) {
      const stream = row.stream
      if (
        !Array.isArray(stream.entries) ||
        !stream.entries.every(
          (e) =>
            object(e) &&
            typeof e.id === "string" &&
            typeof e.ms === "bigint" &&
            typeof e.seq === "bigint" &&
            byteList(e.fields),
        ) ||
        typeof stream.lastMs !== "bigint" ||
        typeof stream.lastSeq !== "bigint" ||
        !stringMap(stream.groups)
      )
        throw new Error("invalid Redis archived stream")
      for (const group of stream.groups.values()) {
        if (
          !object(group) ||
          typeof group.name !== "string" ||
          typeof group.lastId !== "string" ||
          !stringMap(group.consumers) ||
          !stringMap(group.pel) ||
          ![...group.consumers.values()].every((c) => object(c) && typeof c.seenAt === "number") ||
          ![...group.pel.values()].every(
            (p) =>
              object(p) &&
              typeof p.id === "string" &&
              typeof p.consumer === "string" &&
              Number.isSafeInteger(p.deliveries) &&
              typeof p.deliveredAt === "number",
          )
        )
          throw new Error("invalid Redis archived consumer group")
      }
      continue
    }
    throw new Error("invalid Redis archived value type")
  }
}
