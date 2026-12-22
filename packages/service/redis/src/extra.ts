/**
 * Keyspace, list, sorted-set and hash-field-expiry commands added after the first command table:
 * `HSCAN` `SSCAN` `ZSCAN`, `LMPOP`, `LMOVE` `RPOPLPUSH` `BLMOVE` `BRPOPLPUSH`, `MSETNX`, `COPY`,
 * `EXPIRETIME` `PEXPIRETIME`, and the `HEXPIRE` family. The engine routes unknown command names
 * here; every handler returns `undefined` for a name that is not its own.
 */
import { cmpBytes, globMatch, latin1, parseDouble, parseI64, utf8 } from "./bytes.ts"
import { isCompact } from "./introspect.ts"
import {
  arityError,
  arr,
  bulk,
  err,
  formatScore,
  int,
  nil,
  nilArray,
  notInteger,
  type Reply,
  syntaxError,
  wrongType,
} from "./protocol.ts"
import { copyValue, type Database, memberKey, type Value } from "./store.ts"
import { ordered } from "./zset.ts"

export interface ExtraSession {
  db: number
  inExec: boolean
}

export interface ExtraHost<S extends ExtraSession> {
  now(): number
  databaseCount(): number
  scriptDepth(): number
  consumersPaused(): boolean
  database(index: number): Database
  wake(db: number, key: string): void
  block(spec: {
    session: S
    db: number
    key: string
    side: "left" | "right"
    destKey: string
    destSide: "left" | "right"
    deadline?: number
  }): Promise<Reply>
}

export const EXTRA_WRITES = [
  "lmpop",
  "blmove",
  "brpoplpush",
  "msetnx",
  "hexpire",
  "hpexpire",
  "hexpireat",
  "hpexpireat",
  "hpersist",
] as const

const upper = (bytes: Uint8Array | undefined): string => (bytes ? latin1(bytes).toUpperCase() : "")
const text = (bytes: Uint8Array | undefined): string => (bytes ? latin1(bytes) : "")

export function extraCommand<S extends ExtraSession>(
  host: ExtraHost<S>,
  session: S,
  command: string,
  args: Uint8Array[],
): Reply | Promise<Reply> | undefined {
  switch (command) {
    case "hscan":
    case "sscan":
    case "zscan":
      return cmdCollectionScan(host, session, command, args)
    case "lmpop":
      return cmdLmpop(host, session, args)
    case "lmove":
    case "rpoplpush":
    case "blmove":
    case "brpoplpush":
      return cmdMove(host, session, command, args)
    case "msetnx":
      return cmdMsetnx(host, session, args)
    case "copy":
      return cmdCopy(host, session, args)
    case "expiretime":
    case "pexpiretime":
      return cmdExpireTime(host, session, command, args)
    case "hexpire":
    case "hpexpire":
    case "hexpireat":
    case "hpexpireat":
      return cmdHashExpire(host, session, command, args)
    case "httl":
    case "hpttl":
    case "hexpiretime":
    case "hpexpiretime":
    case "hpersist":
      return cmdHashTtl(host, session, command, args)
    default:
      return undefined
  }
}

// ---------------------------------------------------------------------------------------------
// HSCAN / SSCAN / ZSCAN

const MAX_CURSOR = 18446744073709551615n

/** The cursor of a `SCAN` command, or null when it is none. */
export function parseCursor(arg: Uint8Array | undefined): number | null {
  const raw = text(arg)
  return /^\d+$/.test(raw) && BigInt(raw) <= MAX_CURSOR ? Number(raw) : null
}

/**
 * Best guess, not oracle-verified beyond small collections. Redis returns a compact (listpack or
 * intset) collection whole in one call whatever `COUNT` says, and walks a hash table with an
 * opaque reverse-binary cursor. The emulator returns compact collections whole with cursor `0`,
 * and pages larger ones in the order their members were added, `COUNT` elements per call (default
 * 10). As in Redis, a member that is there from the first call to the last is returned, whatever
 * is added or removed in between. `MATCH` filters the examined page, so a page may be empty while
 * the cursor is not `0`.
 */
function cmdCollectionScan<S extends ExtraSession>(
  host: ExtraHost<S>,
  session: S,
  command: "hscan" | "sscan" | "zscan",
  args: Uint8Array[],
): Reply {
  const cursor = parseCursor(args[1])
  if (cursor === null) return err("ERR invalid cursor")
  const database = host.database(session.db)
  const key = text(args[0])
  const value = database.get(key)
  if (!value) return arr([bulk("0"), arr([])])
  const kind = command === "hscan" ? "hash" : command === "sscan" ? "set" : "zset"
  if (value.kind !== kind) return wrongType()
  let pattern: string | null = null
  let count = 10
  let noValues = false
  for (let i = 2; i < args.length; i++) {
    const option = upper(args[i])
    if (option === "MATCH") {
      const pattern_ = args[++i]
      if (!pattern_) return syntaxError()
      pattern = text(pattern_)
    } else if (option === "COUNT") {
      const raw = args[++i]
      if (!raw) return syntaxError()
      const parsed = parseI64(raw)
      if (parsed === null) return notInteger()
      if (parsed < 1n) return syntaxError()
      count = Number(parsed)
    } else if (option === "NOVALUES" && command === "hscan") noValues = true
    else return syntaxError()
  }
  const page = isCompact(value)
    ? { names: compactNames(value), next: 0 }
    : database.scanMembers(key, cursor, count)
  const items: Reply[] = []
  for (const name of page.names) {
    if (pattern !== null && !globMatch(pattern, name)) continue
    items.push(bulk(name))
    if (value.kind === "hash" && !noValues) items.push(bulk(value.fields.get(name) ?? null))
    if (value.kind === "zset") items.push(bulk(formatScore(value.members.get(name)?.score ?? 0)))
  }
  return arr([bulk(String(page.next)), arr(items)])
}

/** The members of a small collection: a set's by their bytes, a sorted set's by score. */
function compactNames(value: Value): string[] {
  if (value.kind === "hash") return [...value.fields.keys()]
  if (value.kind === "set") return [...value.members.values()].sort(cmpBytes).map(memberKey)
  return value.kind === "zset" ? ordered(value).map(({ member }) => memberKey(member)) : []
}

// ---------------------------------------------------------------------------------------------
// LMPOP, LMOVE, RPOPLPUSH, BLMOVE, BRPOPLPUSH

function cmdLmpop<S extends ExtraSession>(
  host: ExtraHost<S>,
  session: S,
  args: Uint8Array[],
): Reply {
  const numkeys = parseI64(args[0] ?? utf8(""))
  if (numkeys === null || numkeys < 1n) return err("ERR numkeys should be greater than 0")
  const count = Number(numkeys)
  if (count > args.length - 2) return syntaxError()
  const keys = args.slice(1, 1 + count).map(text)
  const where = upper(args[1 + count])
  if (where !== "LEFT" && where !== "RIGHT") return syntaxError()
  let take = 1
  let counted = false
  for (let i = 2 + count; i < args.length; i++) {
    if (upper(args[i]) !== "COUNT" || counted || i + 1 >= args.length) return syntaxError()
    const parsed = parseI64(args[i + 1] ?? utf8(""))
    if (parsed === null || parsed < 1n) return err("ERR count should be greater than 0")
    take = Number(parsed > 0x7fffffffn ? 0x7fffffffn : parsed)
    counted = true
    i++
  }
  const database = host.database(session.db)
  for (const key of keys) {
    const value = database.get(key)
    if (!value) continue
    if (value.kind !== "list") return wrongType()
    if (value.items.length === 0) continue
    if (host.consumersPaused()) return nilArray()
    const popped =
      where === "LEFT" ? value.items.splice(0, take) : value.items.splice(-take).reverse()
    database.shrunk(key)
    return arr([bulk(key), arr(popped.map((item) => bulk(item)))])
  }
  return nilArray()
}

/** The timeout of a blocking command in seconds. */
export function parseTimeout(bytes: Uint8Array | undefined): number | Reply {
  const seconds = parseDouble(text(bytes))
  if (seconds === null) return err("ERR timeout is not a float or out of range")
  if (seconds < 0) return err("ERR timeout is negative")
  if (seconds * 1000 > Number.MAX_SAFE_INTEGER) return err("ERR timeout is out of range")
  return seconds
}

/**
 * Pop `from` of `src` and push the element on `to` of `dst`; null when `src` has nothing to move.
 * The engine also calls this to wake a blocked `BLMOVE` / `BRPOPLPUSH`.
 */
export function moveList<S extends ExtraSession>(
  host: ExtraHost<S>,
  dbIndex: number,
  src: string,
  dst: string,
  from: "left" | "right",
  to: "left" | "right",
): Reply | null {
  const database = host.database(dbIndex)
  const list = database.get(src)
  if (!list) return null
  if (list.kind !== "list") return wrongType()
  // A list may be turned on itself: with a single item it stays the key it was.
  const target = src === dst ? list : (database.get(dst) ?? { kind: "list", items: [] })
  if (target.kind !== "list") return wrongType()
  const item = from === "left" ? list.items.shift() : list.items.pop()
  if (!item) return null
  if (to === "left") target.items.unshift(item)
  else target.items.push(item)
  if (src !== dst) database.shrunk(src)
  database.put(dst, target)
  host.wake(dbIndex, dst)
  return bulk(item)
}

const SIDES = new Map<string, "left" | "right">([
  ["LEFT", "left"],
  ["RIGHT", "right"],
])

function cmdMove<S extends ExtraSession>(
  host: ExtraHost<S>,
  session: S,
  command: "lmove" | "rpoplpush" | "blmove" | "brpoplpush",
  args: Uint8Array[],
): Reply | Promise<Reply> {
  const named = command === "lmove" || command === "blmove"
  const from = named ? SIDES.get(upper(args[2])) : "right"
  const to = named ? SIDES.get(upper(args[3])) : "left"
  if (!from || !to) return syntaxError()
  const src = text(args[0])
  const dst = text(args[1])
  if (command === "lmove" || command === "rpoplpush")
    return moveList(host, session.db, src, dst, from, to) ?? nil()
  const timeout = parseTimeout(args[args.length - 1])
  if (typeof timeout !== "number") return timeout
  const source = host.database(session.db).get(src)
  if (source && source.kind !== "list") return wrongType()
  const moved = host.consumersPaused() ? null : moveList(host, session.db, src, dst, from, to)
  if (moved) return moved
  if (session.inExec || host.scriptDepth() > 0) return nil()
  return host.block({
    session,
    db: session.db,
    key: src,
    side: from,
    destKey: dst,
    destSide: to,
    ...(timeout > 0 ? { deadline: host.now() + timeout * 1000 } : {}),
  })
}

// ---------------------------------------------------------------------------------------------
// MSETNX, COPY, EXPIRETIME

function cmdMsetnx<S extends ExtraSession>(
  host: ExtraHost<S>,
  session: S,
  args: Uint8Array[],
): Reply {
  if (args.length < 2 || args.length % 2 !== 0) return arityError("msetnx")
  const database = host.database(session.db)
  for (let i = 0; i < args.length; i += 2) if (database.has(text(args[i]))) return int(0)
  for (let i = 0; i < args.length; i += 2) {
    database.put(text(args[i]), { kind: "string", bytes: args[i + 1] ?? utf8("") })
  }
  return int(1)
}

function cmdCopy<S extends ExtraSession>(
  host: ExtraHost<S>,
  session: S,
  args: Uint8Array[],
): Reply {
  let destDb = session.db
  let replace = false
  for (let i = 2; i < args.length; i++) {
    const option = upper(args[i])
    if (option === "REPLACE") replace = true
    else if (option === "DB" && i + 1 < args.length) {
      const parsed = parseI64(args[++i] ?? utf8(""))
      if (parsed === null) return notInteger()
      if (parsed < 0n || parsed >= BigInt(host.databaseCount()))
        return err("ERR DB index is out of range")
      destDb = Number(parsed)
    } else return syntaxError()
  }
  const sourceKey = text(args[0])
  const destKey = text(args[1])
  if (destDb === session.db && sourceKey === destKey)
    return err("ERR source and destination objects are the same")
  const source = host.database(session.db)
  const dest = host.database(destDb)
  const value = source.get(sourceKey)
  if (!value) return int(0)
  if (dest.has(destKey) && !replace) return int(0)
  const expiry = source.expiry(sourceKey)
  dest.delete(destKey)
  dest.put(destKey, copyValue(value))
  if (expiry !== null) dest.setExpiry(destKey, expiry)
  host.wake(destDb, destKey)
  return int(1)
}

function cmdExpireTime<S extends ExtraSession>(
  host: ExtraHost<S>,
  session: S,
  command: "expiretime" | "pexpiretime",
  args: Uint8Array[],
): Reply {
  const database = host.database(session.db)
  const key = text(args[0])
  if (!database.has(key)) return int(-2)
  const at = database.expiry(key)
  if (at === null) return int(-1)
  return int(command === "pexpiretime" ? at : Math.floor(at / 1000))
}

// ---------------------------------------------------------------------------------------------
// HEXPIRE family (hash field TTLs, Redis 7.4+)

const HASH_EXPIRE_MAX_MS = 2 ** 48 - 1

function fieldsClause(args: Uint8Array[], at: number): { fields: string[] } | { error: Reply } {
  if (upper(args[at]) !== "FIELDS")
    return { error: err("ERR Mandatory argument FIELDS is missing or not at the right position") }
  const declared = parseI64(args[at + 1] ?? utf8(""))
  if (declared === null || declared < 1n)
    return { error: err("ERR Parameter `numFields` should be greater than 0") }
  if (declared !== BigInt(args.length - at - 2))
    return { error: err("ERR The `numfields` parameter must match the number of arguments") }
  return { fields: args.slice(at + 2).map((field) => memberKey(field)) }
}

function hashAt(database: Database, key: string): Extract<Value, { kind: "hash" }> | Reply | null {
  const value = database.get(key)
  if (!value) return null
  return value.kind === "hash" ? value : wrongType()
}

function cmdHashExpire<S extends ExtraSession>(
  host: ExtraHost<S>,
  session: S,
  command: "hexpire" | "hpexpire" | "hexpireat" | "hpexpireat",
  args: Uint8Array[],
): Reply {
  const amount = parseI64(args[1] ?? utf8(""))
  if (amount === null) return notInteger()
  if (amount < 0n) return err("ERR invalid expire time, must be >= 0")
  const condition = upper(args[2])
  const hasCondition = ["NX", "XX", "GT", "LT"].includes(condition)
  const clause = fieldsClause(args, hasCondition ? 3 : 2)
  if ("error" in clause) return clause.error
  const database = host.database(session.db)
  const now = host.now()
  const millis = command === "hexpire" || command === "hexpireat" ? amount * 1000n : amount
  const absolute = command === "hexpire" || command === "hpexpire" ? BigInt(now) + millis : millis
  if (absolute > BigInt(HASH_EXPIRE_MAX_MS) || millis > BigInt(HASH_EXPIRE_MAX_MS))
    return err(`ERR invalid expire time in '${command}' command`)
  const key = text(args[0])
  const hash = hashAt(database, key)
  if (hash !== null && !("fields" in hash)) return hash
  if (hash === null) return arr(clause.fields.map(() => int(-2)))
  const at = Number(absolute)
  const results: Reply[] = []
  for (const field of clause.fields) {
    if (!hash.fields.has(field)) {
      results.push(int(-2))
      continue
    }
    const current = hash.fieldExpires?.get(field)
    const allowed =
      !hasCondition ||
      (condition === "NX" && current === undefined) ||
      (condition === "XX" && current !== undefined) ||
      (condition === "GT" && current !== undefined && at > current) ||
      (condition === "LT" && (current === undefined || at < current))
    if (!allowed) {
      results.push(int(0))
      continue
    }
    if (at <= now) {
      hash.fields.delete(field)
      hash.fieldExpires?.delete(field)
      results.push(int(2))
      continue
    }
    database.setFieldExpiry(key, field, at)
    results.push(int(1))
  }
  database.shrunk(key)
  return arr(results)
}

function cmdHashTtl<S extends ExtraSession>(
  host: ExtraHost<S>,
  session: S,
  command: "httl" | "hpttl" | "hexpiretime" | "hpexpiretime" | "hpersist",
  args: Uint8Array[],
): Reply {
  const clause = fieldsClause(args, 1)
  if ("error" in clause) return clause.error
  const database = host.database(session.db)
  const key = text(args[0])
  const hash = hashAt(database, key)
  if (hash !== null && !("fields" in hash)) return hash
  const now = host.now()
  const results = clause.fields.map((field): Reply => {
    if (!hash?.fields.has(field)) return int(-2)
    const at = hash.fieldExpires?.get(field)
    if (at === undefined) return int(-1)
    switch (command) {
      case "hpersist":
        hash.fieldExpires?.delete(field)
        return int(1)
      case "hpttl":
        return int(Math.max(0, at - now))
      case "httl":
        return int(Math.ceil(Math.max(0, at - now) / 1000))
      case "hpexpiretime":
        return int(at)
      default:
        return int(Math.ceil(at / 1000))
    }
  })
  if (command === "hpersist" && hash && results.some((reply) => reply.t === "int" && reply.v === 1))
    database.put(key, hash)
  return arr(results)
}
