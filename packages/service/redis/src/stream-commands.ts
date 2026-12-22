/**
 * The stream commands, with the argument rules, checks and error texts of Redis 7.2 (`t_stream.c`).
 * Entries and pending entries are found by binary search on their ids. The engine blocks and wakes
 * readers: it keeps the `StreamRead` that `parseRead` returns and tries it again with `serveRead`.
 */
import { latin1, parseI64 } from "./bytes.ts"
import { firstIndex, Ordered } from "./ordered.ts"
import {
  arityError,
  arr,
  bulk,
  err,
  int,
  map,
  nil,
  nilArray,
  noSuchKey,
  notInteger,
  ok,
  type Protocol,
  type Reply,
  syntaxError,
  wrongType,
} from "./protocol.ts"
import {
  type ConsumerGroup,
  type Database,
  emptyStream,
  type PelItem,
  type StreamEntry,
  type StreamId,
  type StreamState,
  type Value,
} from "./store.ts"

export interface StreamContext {
  database: Database
  /** Whole milliseconds. */
  now: number
  /** The protocol replies are shaped for: RESP2 inside a script, else the connection's. */
  proto: Protocol
  /** A script runs the command, which may then not block. */
  scripted: boolean
  wake(key: string): void
}

type StreamValue = Extract<Value, { kind: "stream" }>

const text = (bytes: Uint8Array | undefined): string => (bytes ? latin1(bytes) : "")
const upper = (bytes: Uint8Array | undefined): string => text(bytes).toUpperCase()
const integer = (bytes: Uint8Array | undefined): bigint | null => (bytes ? parseI64(bytes) : null)

const isReply = (value: object | null): value is Reply => value !== null && "t" in value

/** Every stream command except `XREAD` and `XREADGROUP`, which may block (see `parseRead`). */
export function streamCommand(ctx: StreamContext, command: string, args: Uint8Array[]): Reply {
  switch (command) {
    case "xadd":
      return cmdXadd(ctx, args)
    case "xlen":
      return cmdXlen(ctx, args)
    case "xrange":
    case "xrevrange":
      return cmdXrange(ctx, args, command === "xrevrange")
    case "xdel":
      return cmdXdel(ctx, args)
    case "xtrim":
      return cmdXtrim(ctx, args)
    case "xgroup":
      return cmdXgroup(ctx, args)
    case "xack":
      return cmdXack(ctx, args)
    case "xpending":
      return cmdXpending(ctx, args)
    case "xclaim":
      return cmdXclaim(ctx, args)
    case "xautoclaim":
      return cmdXautoclaim(ctx, args)
    default:
      return cmdXinfo(ctx, args)
  }
}

// ---------------------------------------------------------------------------------------------
// Ids

const MAX = 18446744073709551615n
const ZERO = streamId(0n, 0n)
const LAST = streamId(MAX, MAX)

function streamId(ms: bigint, seq: bigint): StreamId {
  return { id: `${ms}-${seq}`, ms, seq }
}

function compareIds(a: StreamId, b: StreamId): number {
  if (a.ms !== b.ms) return a.ms < b.ms ? -1 : 1
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1
  return 0
}

/** `ms-seq`, or `ms` alone, whose sequence number is then `missing`. */
function parseId(raw: string, missing = 0n): StreamId | null {
  const match = /^(\d+)(?:-(\d+))?$/.exec(raw)
  if (!match) return null
  const ms = BigInt(match[1] ?? "")
  const seq = match[2] === undefined ? missing : BigInt(match[2])
  return ms > MAX || seq > MAX ? null : streamId(ms, seq)
}

const invalidId = (): Reply => err("ERR Invalid stream ID specified as stream command argument")

function nextId({ ms, seq }: StreamId): StreamId | null {
  if (seq < MAX) return streamId(ms, seq + 1n)
  return ms < MAX ? streamId(ms + 1n, 0n) : null
}

function previousId({ ms, seq }: StreamId): StreamId | null {
  if (seq > 0n) return streamId(ms, seq - 1n)
  return ms > 0n ? streamId(ms - 1n, MAX) : null
}

/** One end of an interval: `-`, `+`, an id, or `(` and an id that is not part of the interval. */
function parseBound(arg: Uint8Array | undefined, side: "start" | "end"): StreamId | Reply {
  const raw = text(arg)
  if (raw === "-") return ZERO
  if (raw === "+") return LAST
  const exclusive = raw.length > 1 && raw.startsWith("(")
  const id = parseId(exclusive ? raw.slice(1) : raw, side === "start" ? 0n : MAX)
  if (!id) return invalidId()
  if (!exclusive) return id
  const inner = side === "start" ? nextId(id) : previousId(id)
  return inner ?? err(`ERR invalid ${side} ID for the interval`)
}

function parseIds(args: Uint8Array[]): StreamId[] | null {
  const ids: StreamId[] = []
  for (const arg of args) {
    const id = parseId(text(arg))
    if (!id) return null
    ids.push(id)
  }
  return ids
}

// ---------------------------------------------------------------------------------------------
// Streams, entries, groups

function streamAt(database: Database, key: string): StreamValue | Reply | null {
  const value = database.get(key)
  if (!value) return null
  return value.kind === "stream" ? value : wrongType()
}

const lastGiven = ({ lastMs, lastSeq }: StreamState): StreamId => streamId(lastMs, lastSeq)

/** The index of the first entry with this id or a later one. */
const from = (entries: readonly StreamId[], id: StreamId): number =>
  firstIndex(entries, (entry) => compareIds(entry, id) >= 0)

/** The index of the first entry with a later id. */
const after = (entries: readonly StreamId[], id: StreamId): number =>
  firstIndex(entries, (entry) => compareIds(entry, id) > 0)

function entryOf({ entries }: StreamState, id: StreamId): StreamEntry | undefined {
  const entry = entries[from(entries, id)]
  return entry && compareIds(entry, id) === 0 ? entry : undefined
}

const entryReply = ({ id, fields }: StreamEntry): Reply =>
  arr([bulk(id), arr(fields.map((field) => bulk(field)))])

interface GroupAt {
  stream: StreamState
  group: ConsumerGroup
}

/** The group `name` of the stream at `key`; `where` ends the text of the error without one. */
function groupAt(database: Database, key: string, name: string, where = ""): GroupAt | Reply {
  const value = streamAt(database, key)
  if (value !== null && isReply(value)) return value
  const group = value?.stream.groups.get(name)
  return value && group
    ? { stream: value.stream, group }
    : err(`NOGROUP No such key '${key}' or consumer group '${name}'${where}`)
}

/** The ids of each group's pending entries in order. */
const pendingOrders = new WeakMap<ConsumerGroup["pel"], Ordered<StreamId>>()

function pendingIds({ pel }: ConsumerGroup): readonly StreamId[] {
  let order = pendingOrders.get(pel)
  if (!order) {
    order = new Ordered(compareIds, () => [...pel.keys()].map((id) => parseId(id) ?? ZERO))
    pendingOrders.set(pel, order)
  }
  return order.read()
}

function setPending({ pel }: ConsumerGroup, { id, ms, seq }: StreamId, item: Omit<PelItem, "id">) {
  if (!pel.has(id)) pendingOrders.get(pel)?.added({ id, ms, seq })
  ;(pel as Map<string, PelItem>).set(id, { id, ...item })
}

function dropPending({ pel }: ConsumerGroup, id: StreamId): boolean {
  if (!(pel as Map<string, PelItem>).delete(id.id)) return false
  pendingOrders.get(pel)?.removed(id)
  return true
}

/** Named fields: a map in RESP3, flat names and values in RESP2. */
const record = (ctx: StreamContext, fields: Array<[name: string, value: Reply]>): Reply =>
  ctx.proto === 3
    ? map(fields.map(([name, value]) => [bulk(name), value]))
    : arr(fields.flatMap(([name, value]) => [bulk(name), value]))

// ---------------------------------------------------------------------------------------------
// XADD, XTRIM, XDEL, XLEN, XRANGE

interface AddOrTrim {
  /** Where the fields of `XADD` begin. */
  fieldsAt: number
  /** The id to add as far as it is given: neither part in `*`, no sequence number in `ms-*`. */
  id: { ms: bigint | null; seq: bigint | null }
  create: boolean
  /** The number of entries to keep, or the first id to keep. */
  keep: number | StreamId | null
  /** The most entries to remove; 0 for no limit. */
  limit: number
}

function parseNewId(raw: string): AddOrTrim["id"] | null {
  if (raw === "*") return { ms: null, seq: null }
  const [, ms] = /^(\d+)-\*$/.exec(raw) ?? []
  const id = parseId(ms ?? raw)
  return id && { ms: id.ms, seq: ms === undefined ? id.seq : null }
}

/** What follows the key: options and the id for `XADD`, options for `XTRIM`. */
function parseAddOrTrim(args: Uint8Array[], add: boolean): AddOrTrim | Reply {
  const parsed: AddOrTrim = {
    fieldsAt: args.length,
    id: { ms: null, seq: null },
    create: true,
    keep: null,
    limit: 0,
  }
  let approximate = false
  let limited = false
  for (let i = 1; i < args.length; i++) {
    const option = upper(args[i])
    const more = args.length - 1 - i
    if ((option === "MAXLEN" || option === "MINID") && more > 0) {
      if (parsed.keep !== null)
        return err("ERR syntax error, MAXLEN and MINID options at the same time are not compatible")
      const sign = more > 1 ? text(args[i + 1]) : ""
      approximate = sign === "~"
      if (approximate || sign === "=") i++
      const threshold = args[++i]
      if (option === "MINID") {
        parsed.keep = parseId(text(threshold))
        if (!parsed.keep) return invalidId()
      } else {
        const length = integer(threshold)
        if (length === null) return notInteger()
        if (length < 0n) return err("ERR The MAXLEN argument must be >= 0.")
        parsed.keep = Number(length)
      }
    } else if (option === "LIMIT" && more > 0) {
      const limit = integer(args[++i])
      if (limit === null) return notInteger()
      if (limit < 0n) return err("ERR The LIMIT argument must be >= 0.")
      parsed.limit = Number(limit)
      limited = true
    } else if (!add) return syntaxError()
    else if (option === "NOMKSTREAM") parsed.create = false
    else {
      const id = parseNewId(text(args[i]))
      if (!id) return invalidId()
      parsed.id = id
      parsed.fieldsAt = i + 1
      break
    }
  }
  if (parsed.limit > 0 && parsed.keep === null)
    return err("ERR syntax error, LIMIT cannot be used without specifying a trimming strategy")
  if (!add && parsed.keep === null)
    return err("ERR syntax error, XTRIM must be called with a trimming strategy")
  if (limited && !approximate)
    return err("ERR syntax error, LIMIT cannot be used without the special ~ option")
  return parsed
}

/** Removes the oldest entries. `~` keeps exactly as many as `=`; Redis may keep some more. */
function trim({ entries }: StreamState, { keep, limit }: AddOrTrim): number {
  if (keep === null) return 0
  let count = typeof keep === "number" ? Math.max(0, entries.length - keep) : from(entries, keep)
  if (limit > 0) count = Math.min(count, limit)
  if (count > 0) entries.splice(0, count)
  return count
}

function cmdXadd(ctx: StreamContext, args: Uint8Array[]): Reply {
  const { database } = ctx
  const options = parseAddOrTrim(args, true)
  if ("t" in options) return options
  const { ms, seq } = options.id
  const fields = args.slice(options.fieldsAt)
  if (fields.length < 2 || fields.length % 2 !== 0) return arityError("xadd")
  if (ms === 0n && seq === 0n) return err("ERR The ID specified in XADD must be greater than 0-0")

  const key = text(args[0])
  const existing = streamAt(database, key)
  if (existing !== null && isReply(existing)) return existing
  if (!existing && !options.create) return nil()
  const value: StreamValue = existing ?? { kind: "stream", stream: emptyStream() }
  const { stream } = value
  const last = lastGiven(stream)
  if (compareIds(last, LAST) === 0)
    return err("ERR The stream has exhausted the last possible ID, unable to add more items")
  let id: StreamId | null
  if (ms !== null && seq !== null) id = streamId(ms, seq)
  else if (ms !== null && ms === last.ms) id = last.seq < MAX ? nextId(last) : null
  else {
    const at = ms ?? BigInt(Math.max(0, ctx.now))
    id = ms === null && at <= last.ms ? nextId(last) : streamId(at, 0n)
  }
  if (!id || compareIds(id, last) <= 0)
    return err("ERR The ID specified in XADD is equal or smaller than the target stream top item")

  stream.entries.push({ ...id, fields })
  stream.lastMs = id.ms
  stream.lastSeq = id.seq
  trim(stream, options)
  database.put(key, value)
  ctx.wake(key)
  return bulk(id.id)
}

function cmdXtrim({ database }: StreamContext, args: Uint8Array[]): Reply {
  const options = parseAddOrTrim(args, false)
  if ("t" in options) return options
  const key = text(args[0])
  const value = streamAt(database, key)
  if (!value) return int(0)
  if (isReply(value)) return value
  const removed = trim(value.stream, options)
  if (removed > 0) database.put(key, value)
  return int(removed)
}

function cmdXdel({ database }: StreamContext, args: Uint8Array[]): Reply {
  const key = text(args[0])
  const value = streamAt(database, key)
  if (!value) return int(0)
  if (isReply(value)) return value
  const ids = parseIds(args.slice(1))
  if (!ids) return invalidId()
  const { entries } = value.stream
  const before = entries.length
  for (const id of ids) {
    const at = from(entries, id)
    const entry = entries[at]
    if (entry && compareIds(entry, id) === 0) entries.splice(at, 1)
  }
  const removed = before - entries.length
  if (removed > 0) database.put(key, value)
  return int(removed)
}

function cmdXlen({ database }: StreamContext, args: Uint8Array[]): Reply {
  const value = streamAt(database, text(args[0]))
  if (value !== null && isReply(value)) return value
  return int(value?.stream.entries.length ?? 0)
}

/** `XRANGE key start end` and `XREVRANGE key end start`. */
function cmdXrange({ database }: StreamContext, args: Uint8Array[], reverse: boolean): Reply {
  const start = parseBound(args[reverse ? 2 : 1], "start")
  if (isReply(start)) return start
  const end = parseBound(args[reverse ? 1 : 2], "end")
  if (isReply(end)) return end
  let count = Number.POSITIVE_INFINITY
  for (let i = 3; i < args.length; i += 2) {
    if (upper(args[i]) !== "COUNT" || i + 1 >= args.length) return syntaxError()
    const parsed = integer(args[i + 1])
    if (parsed === null) return notInteger()
    count = Math.max(0, Number(parsed))
  }
  const value = streamAt(database, text(args[0]))
  if (!value) return arr([])
  if (isReply(value)) return value
  if (count === 0) return nilArray()
  const { entries } = value.stream
  const first = from(entries, start)
  const beyond = Math.max(first, after(entries, end))
  const found = reverse
    ? entries.slice(Math.max(first, beyond - count), beyond).reverse()
    : entries.slice(first, Math.min(beyond, first + count))
  return arr(found.map(entryReply))
}

// ---------------------------------------------------------------------------------------------
// XREAD, XREADGROUP

/** A parsed `XREAD` or `XREADGROUP`. */
export interface StreamRead {
  keys: string[]
  /** Per key, the id to read after; null reads what the group has not been given yet (`>`). */
  after: Array<StreamId | null>
  count: number
  group: { name: string; consumer: string; noack: boolean } | null
  /** Milliseconds to wait for an entry, 0 without end; null returns at once. */
  block: number | null
}

const READING_GROUP = " in XREADGROUP with GROUP option"

export function parseRead(
  ctx: StreamContext,
  command: "xread" | "xreadgroup",
  args: Uint8Array[],
): StreamRead | Reply {
  const grouped = command === "xreadgroup"
  const groupOnly = (what: string) =>
    err(`ERR The ${what} option is only supported by XREADGROUP. You called XREAD instead.`)
  let count = Number.POSITIVE_INFINITY
  let block: number | null = null
  let noack = false
  let group: { name: string; consumer: string } | null = null
  let streams: Uint8Array[] | null = null
  for (let i = 0; i < args.length && !streams; i++) {
    const option = upper(args[i])
    const more = args.length - 1 - i
    if (option === "BLOCK" && more > 0) {
      if (ctx.scripted)
        return err(
          `ERR ${command.toUpperCase()} command is not allowed with BLOCK option from scripts`,
        )
      const parsed = integer(args[++i])
      if (parsed === null) return err("ERR timeout is not an integer or out of range")
      if (parsed < 0n) return err("ERR timeout is negative")
      block = Number(parsed)
    } else if (option === "COUNT" && more > 0) {
      const parsed = integer(args[++i])
      if (parsed === null) return notInteger()
      count = parsed > 0n ? Number(parsed) : Number.POSITIVE_INFINITY
    } else if (option === "STREAMS" && more > 0) streams = args.slice(i + 1)
    else if (option === "GROUP" && more > 1) {
      if (!grouped) return groupOnly("GROUP")
      group = { name: text(args[i + 1]), consumer: text(args[i + 2]) }
      i += 2
    } else if (option === "NOACK") {
      if (!grouped) return groupOnly("NOACK")
      noack = true
    } else return syntaxError()
  }
  if (streams && streams.length % 2 !== 0)
    return err(
      `ERR Unbalanced '${command}' list of streams: for each stream key an ID or '${grouped ? ">" : "$"}' must be specified.`,
    )
  if (!streams) return syntaxError()
  if (grouped && !group) return err("ERR Missing GROUP option for XREADGROUP")

  const half = streams.length / 2
  const read: StreamRead = {
    keys: streams.slice(0, half).map(text),
    after: [],
    count,
    group: group && { ...group, noack },
    block,
  }
  for (const [i, key] of read.keys.entries()) {
    const value = streamAt(ctx.database, key)
    if (value !== null && isReply(value)) return value
    if (group) {
      const target = groupAt(ctx.database, key, group.name, READING_GROUP)
      if ("t" in target) return target
    }
    const raw = text(streams[half + i])
    if (raw === "$") {
      if (grouped)
        return err(
          "ERR The $ ID is meaningless in the context of XREADGROUP: you want to read the history of this consumer by specifying a proper ID, or use the > ID to get new messages. The $ ID would just return an empty result set.",
        )
      read.after.push(value ? lastGiven(value.stream) : ZERO)
    } else if (raw === ">") {
      if (!grouped)
        return err(
          "ERR The > ID can be specified only when calling XREADGROUP using the GROUP <group> <consumer> option.",
        )
      read.after.push(null)
    } else {
      const id = parseId(raw)
      if (!id) return invalidId()
      read.after.push(id)
    }
  }
  return read
}

/** The reply to a read, or null while there is nothing to return. */
export function serveRead(ctx: StreamContext, read: StreamRead): Reply | null {
  const { database } = ctx
  const rows: Array<[Reply, Reply]> = []
  if (read.group) {
    const { name } = read.group
    const targets: GroupAt[] = []
    for (const key of read.keys) {
      const target = groupAt(database, key, name, READING_GROUP)
      if ("t" in target) return target
      targets.push(target)
    }
    for (const [i, target] of targets.entries()) {
      const entries = readGroup(ctx, target, read.group, read.after[i] ?? null, read.count)
      if (entries) rows.push([bulk(read.keys[i] ?? ""), entries])
    }
  } else {
    for (const [i, key] of read.keys.entries()) {
      const value = database.get(key)
      if (value?.kind !== "stream") continue
      const entries = entriesAfter(value.stream, read.after[i] ?? ZERO, read.count)
      if (entries.length > 0) rows.push([bulk(key), arr(entries.map(entryReply))])
    }
  }
  if (rows.length === 0) return null
  return ctx.proto === 3 ? map(rows) : arr(rows.map((row) => arr(row)))
}

function entriesAfter({ entries }: StreamState, id: StreamId, count: number): StreamEntry[] {
  const first = after(entries, id)
  return entries.slice(first, Math.min(entries.length, first + count))
}

function readGroup(
  { now }: StreamContext,
  { stream, group }: GroupAt,
  { consumer, noack }: NonNullable<StreamRead["group"]>,
  since: StreamId | null,
  count: number,
): Reply | null {
  group.consumers.set(consumer, { seenAt: now })
  if (since) return history(stream, group, consumer, since, count, now)
  const entries = entriesAfter(stream, parseId(group.lastId) ?? ZERO, count)
  const last = entries.at(-1)
  if (!last) return null
  group.lastId = last.id
  if (!noack)
    for (const entry of entries)
      setPending(group, entry, { consumer, deliveries: 1, deliveredAt: now })
  return arr(entries.map(entryReply))
}

/** What the consumer was given and has not acknowledged. Deleted entries come without fields. */
function history(
  stream: StreamState,
  group: ConsumerGroup,
  consumer: string,
  since: StreamId,
  count: number,
  now: number,
): Reply {
  const ids = pendingIds(group)
  const rows: Reply[] = []
  for (let i = after(ids, since); i < ids.length && rows.length < count; i++) {
    const id = ids[i] ?? ZERO
    const item = group.pel.get(id.id)
    if (item?.consumer !== consumer) continue
    const entry = entryOf(stream, id)
    rows.push(entry ? entryReply(entry) : arr([bulk(id.id), nilArray()]))
    if (entry)
      setPending(group, id, { consumer, deliveries: item.deliveries + 1, deliveredAt: now })
  }
  return arr(rows)
}

// ---------------------------------------------------------------------------------------------
// XGROUP, XACK, XPENDING

function cmdXgroup(ctx: StreamContext, args: Uint8Array[]): Reply {
  const { database } = ctx
  const [sub, key, name] = [upper(args[0]), text(args[1]), text(args[2])]
  let create = false
  if (sub === "CREATE" || sub === "SETID")
    for (let i = 4; i < args.length; i++) {
      const option = upper(args[i])
      if (option === "MKSTREAM" && sub === "CREATE") create = true
      else if (option === "ENTRIESREAD" && i + 1 < args.length) {
        const parsed = integer(args[++i])
        if (parsed === null) return notInteger()
        if (parsed < -1n) return err("ERR value for ENTRIESREAD must be positive or -1")
      } else
        return err(
          `ERR unknown subcommand or wrong number of arguments for '${text(args[0])}'. Try XGROUP HELP.`,
        )
    }
  const existing = streamAt(database, key)
  if (existing !== null && isReply(existing)) return existing
  if (!existing && !create)
    return err(
      "ERR The XGROUP subcommand requires the key to exist. Note that for CREATE you may want to use the MKSTREAM option to create an empty stream automatically.",
    )
  const value: StreamValue = existing ?? { kind: "stream", stream: emptyStream() }
  const { stream } = value
  const group = stream.groups.get(name)
  if (sub === "CREATE" || (sub === "SETID" && group)) {
    const raw = text(args[3])
    // `XGROUP SETID` also takes the interval ends `-` and `+`.
    const special = raw === "$" ? lastGiven(stream) : sub === "SETID" ? intervalEnd(raw) : null
    const id = special ?? parseId(raw)
    if (!id) return invalidId()
    if (sub === "SETID" && group) group.lastId = id.id
    else {
      if (group) return err("BUSYGROUP Consumer Group name already exists")
      stream.groups.set(name, { name, lastId: id.id, consumers: new Map(), pel: new Map() })
      if (!existing) database.put(key, value)
    }
    return ok()
  }
  if (sub === "DESTROY") {
    if (!stream.groups.delete(name)) return int(0)
    // Readers waiting for the group learn that it is gone.
    ctx.wake(key)
    return int(1)
  }
  if (!group) return noGroup(name, key)
  const consumer = text(args[3])
  if (sub === "CREATECONSUMER") {
    if (group.consumers.has(consumer)) return int(0)
    group.consumers.set(consumer, { seenAt: ctx.now })
    return int(1)
  }
  let pending = 0
  for (const { id } of [...pendingIds(group)]) {
    if (group.pel.get(id)?.consumer !== consumer) continue
    dropPending(group, parseId(id) ?? ZERO)
    pending++
  }
  group.consumers.delete(consumer)
  return int(pending)
}

const intervalEnd = (raw: string): StreamId | null =>
  raw === "-" ? ZERO : raw === "+" ? LAST : null

const noGroup = (name: string, key: string): Reply =>
  err(`NOGROUP No such consumer group '${name}' for key name '${key}'`)

function cmdXack({ database }: StreamContext, args: Uint8Array[]): Reply {
  const value = streamAt(database, text(args[0]))
  if (value !== null && isReply(value)) return value
  const group = value?.stream.groups.get(text(args[1]))
  if (!group) return int(0)
  const ids = parseIds(args.slice(2))
  if (!ids) return invalidId()
  let acknowledged = 0
  for (const id of ids) if (dropPending(group, id)) acknowledged++
  return int(acknowledged)
}

/** `XPENDING key group [[IDLE ms] start end count [consumer]]`. */
function cmdXpending({ database, now }: StreamContext, args: Uint8Array[]): Reply {
  const key = text(args[0])
  const name = text(args[1])
  if (args.length === 2) {
    const target = groupAt(database, key, name)
    return "t" in target ? target : pendingSummary(target.group)
  }
  if (args.length < 5 || args.length > 8) return syntaxError()
  let idle: bigint | null = 0n
  let at = 2
  if (upper(args[2]) === "IDLE") {
    idle = integer(args[3])
    if (idle === null) return notInteger()
    if (args.length < 7) return syntaxError()
    at = 4
  }
  const count = integer(args[at + 2])
  if (count === null) return notInteger()
  const start = parseBound(args[at], "start")
  if (isReply(start)) return start
  const end = parseBound(args[at + 1], "end")
  if (isReply(end)) return end
  const consumer = args[at + 3] ? text(args[at + 3]) : null
  const target = groupAt(database, key, name)
  if ("t" in target) return target

  const { group } = target
  const ids = pendingIds(group)
  const beyond = after(ids, end)
  const rows: Reply[] = []
  for (let i = from(ids, start); i < beyond && rows.length < Number(count); i++) {
    const item = group.pel.get(ids[i]?.id ?? "")
    if (!item || (consumer !== null && item.consumer !== consumer) || within(item, idle, now))
      continue
    rows.push(
      arr([
        bulk(item.id),
        bulk(item.consumer),
        int(Math.max(0, now - item.deliveredAt)),
        int(item.deliveries),
      ]),
    )
  }
  return arr(rows)
}

/** Whether the entry was delivered less than `idle` milliseconds ago. */
const within = ({ deliveredAt }: PelItem, idle: bigint, now: number): boolean =>
  idle > 0n && now - deliveredAt < Number(idle)

function pendingSummary(group: ConsumerGroup): Reply {
  const ids = pendingIds(group)
  if (ids.length === 0) return arr([int(0), nil(), nil(), nilArray()])
  const counts = new Map<string, number>()
  for (const { consumer } of group.pel.values())
    counts.set(consumer, (counts.get(consumer) ?? 0) + 1)
  return arr([
    int(ids.length),
    bulk(ids[0]?.id ?? ""),
    bulk(ids.at(-1)?.id ?? ""),
    arr(byName(counts).map(([name, count]) => arr([bulk(name), bulk(String(count))]))),
  ])
}

/** Redis lists consumers and groups by name. */
const byName = <T>(items: ReadonlyMap<string, T>): Array<[string, T]> =>
  [...items].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

// ---------------------------------------------------------------------------------------------
// XCLAIM, XAUTOCLAIM

function cmdXclaim({ database, now }: StreamContext, args: Uint8Array[]): Reply {
  const target = groupAt(database, text(args[0]), text(args[1]))
  if ("t" in target) return target
  const { stream, group } = target
  const minIdle = integer(args[3])
  if (minIdle === null) return err("ERR Invalid min-idle-time argument for XCLAIM")

  // The ids end at the first argument that is none; options follow.
  const ids: StreamId[] = []
  let at = 4
  for (; at < args.length; at++) {
    const id = parseId(text(args[at]))
    if (!id) break
    ids.push(id)
  }
  let force = false
  let justId = false
  let deliveredAt = now
  let deliveries: number | null = null
  let lastId = ZERO
  for (; at < args.length; at++) {
    const option = upper(args[at])
    const more = at + 1 < args.length
    if (option === "FORCE") force = true
    else if (option === "JUSTID") justId = true
    else if (more && (option === "IDLE" || option === "TIME" || option === "RETRYCOUNT")) {
      const parsed = integer(args[++at])
      if (parsed === null) return err(`ERR Invalid ${option} option argument for XCLAIM`)
      const amount = Number(parsed)
      if (option === "RETRYCOUNT") deliveries = amount < 0 ? null : amount
      else deliveredAt = option === "IDLE" ? now - amount : amount
    } else if (more && option === "LASTID") {
      const id = parseId(text(args[++at]))
      if (!id) return invalidId()
      lastId = id
    } else return err(`ERR Unrecognized XCLAIM option '${text(args[at])}'`)
  }
  if (deliveredAt < 0 || deliveredAt > now) deliveredAt = now
  if (compareIds(lastId, parseId(group.lastId) ?? ZERO) > 0) group.lastId = lastId.id

  const consumer = text(args[2])
  group.consumers.set(consumer, { seenAt: now })
  const claimed: Reply[] = []
  for (const id of ids) {
    const entry = entryOf(stream, id)
    if (!entry) {
      dropPending(group, id)
      continue
    }
    const item = group.pel.get(id.id)
    if (!item && !force) continue
    if (item && within(item, minIdle, now)) continue
    // An entry claimed by FORCE counts as delivered once before.
    const former = item?.deliveries ?? 1
    setPending(group, id, {
      consumer,
      deliveries: deliveries ?? (justId ? former : former + 1),
      deliveredAt,
    })
    claimed.push(justId ? bulk(id.id) : entryReply(entry))
  }
  return arr(claimed)
}

/** Pending entries `XAUTOCLAIM` looks at for each one it may claim. */
const ATTEMPTS = 10

function cmdXautoclaim({ database, now }: StreamContext, args: Uint8Array[]): Reply {
  const minIdle = integer(args[3])
  if (minIdle === null) return err("ERR Invalid min-idle-time argument for XAUTOCLAIM")
  const start = parseBound(args[4], "start")
  if (isReply(start)) return start
  let left = 100
  let justId = false
  for (let i = 5; i < args.length; i++) {
    const option = upper(args[i])
    if (option === "COUNT" && i + 1 < args.length) {
      const parsed = integer(args[++i])
      if (parsed === null || parsed < 1n) return err("ERR COUNT must be > 0")
      left = Number(parsed)
    } else if (option === "JUSTID") justId = true
    else return syntaxError()
  }
  const target = groupAt(database, text(args[0]), text(args[1]))
  if ("t" in target) return target
  const { stream, group } = target
  const consumer = text(args[2])
  group.consumers.set(consumer, { seenAt: now })

  const claimed: Reply[] = []
  const deleted: Reply[] = []
  let ids = pendingIds(group)
  let at = from(ids, start)
  for (let attempts = left * ATTEMPTS; attempts > 0 && left > 0 && at < ids.length; attempts--) {
    const id = ids[at] ?? ZERO
    const item = group.pel.get(id.id)
    const entry = entryOf(stream, id)
    if (!entry || !item) {
      dropPending(group, id)
      deleted.push(bulk(id.id))
      left--
      // The next one has moved up to this place.
      ids = pendingIds(group)
      continue
    }
    at++
    if (within(item, minIdle, now)) continue
    setPending(group, id, {
      consumer,
      deliveries: justId ? item.deliveries : item.deliveries + 1,
      deliveredAt: now,
    })
    claimed.push(justId ? bulk(id.id) : entryReply(entry))
    left--
  }
  return arr([bulk((ids[at] ?? ZERO).id), arr(claimed), arr(deleted)])
}

// ---------------------------------------------------------------------------------------------
// XINFO

function cmdXinfo(ctx: StreamContext, args: Uint8Array[]): Reply {
  const key = text(args[1])
  const value = streamAt(ctx.database, key)
  if (!value) return noSuchKey()
  if (isReply(value)) return value
  const { stream } = value
  const sub = upper(args[0])
  if (sub === "STREAM") {
    const { entries, groups } = stream
    const [first, last] = [entries[0], entries.at(-1)]
    return record(ctx, [
      ["length", int(entries.length)],
      ["radix-tree-keys", int(0)],
      ["radix-tree-nodes", int(0)],
      ["last-generated-id", bulk(lastGiven(stream).id)],
      ["groups", int(groups.size)],
      ["first-entry", first ? entryReply(first) : nil()],
      ["last-entry", last ? entryReply(last) : nil()],
    ])
  }
  if (sub === "GROUPS")
    return arr(
      byName(stream.groups).map(([name, group]) =>
        record(ctx, [
          ["name", bulk(name)],
          ["consumers", int(group.consumers.size)],
          ["pending", int(group.pel.size)],
          ["last-delivered-id", bulk(group.lastId)],
        ]),
      ),
    )
  const name = text(args[2])
  const group = stream.groups.get(name)
  if (!group) return noGroup(name, key)
  const pending = new Map<string, number>()
  for (const { consumer } of group.pel.values())
    pending.set(consumer, (pending.get(consumer) ?? 0) + 1)
  return arr(
    byName(group.consumers).map(([consumer, { seenAt }]) =>
      record(ctx, [
        ["name", bulk(consumer)],
        ["pending", int(pending.get(consumer) ?? 0)],
        ["idle", int(Math.max(0, ctx.now - seenAt))],
      ]),
    ),
  )
}
