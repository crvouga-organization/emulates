import {
  BITS_WRITES,
  cmdBitcount,
  cmdGetbit,
  cmdPfadd,
  cmdPfcount,
  cmdPfmerge,
  cmdSetbit,
} from "./bits.ts"
import {
  cmpBytes,
  eqBytes,
  fromLatin1,
  globMatch,
  intReply,
  latin1,
  parseDouble,
  parseI64,
  utf8,
  utf8Text,
} from "./bytes.ts"
import { type RedisClock, wallClock } from "./clock.ts"
import {
  EXTRA_WRITES,
  type ExtraHost,
  extraCommand,
  moveList,
  parseCursor,
  parseTimeout,
} from "./extra.ts"
import { FunctionRegistry } from "./functions.ts"
import {
  type AclUser,
  cmdAcl,
  cmdCommand,
  cmdMemory,
  cmdObject,
  cmdSlowlog,
  commandFlags,
  isCommand,
  monitorArgs,
  monitorLine,
  monitorSkips,
  refusal,
} from "./introspect.ts"
import { toInt64 } from "./lua/format.ts"
import {
  compileScript,
  errorTable,
  LuaError,
  LuaTable,
  type LuaValue,
  raiseError,
  runFunction,
  runScript as runLuaScript,
  ScriptFailure,
  statusTable,
} from "./lua.ts"
import {
  commandEvents,
  formatNotifyFlags,
  type KeyEvent,
  type KeyState,
  moveEvents,
  NOTIFIED,
  NOTIFY_EVICTED,
  NOTIFY_EXPIRED,
  NOTIFY_GENERIC,
  NOTIFY_KEYEVENT,
  NOTIFY_KEYSPACE,
  NOTIFY_LIST,
  NOTIFY_NEW,
  NOTIFY_ZSET,
  notifiedKeys,
  parseNotifyFlags,
} from "./notify.ts"
import { decodePortable, encodePortable, fromPortable, toPortable } from "./portable.ts"
import {
  arityError,
  arr,
  authWithoutPassword,
  bulk,
  busyError,
  clusterDisabled,
  discardWithoutMulti,
  err,
  execAbort,
  execWithoutMulti,
  int,
  invalidExpire,
  map,
  nestedMulti,
  nil,
  nilArray,
  noAuth,
  noPerm,
  noScript,
  noSuchKey,
  notBusy,
  notFloat,
  notInteger,
  ok,
  oomError,
  pubsubOnly,
  push,
  queued,
  type Reply,
  readonlyError,
  scriptDenied,
  simple,
  syntaxError,
  unknownCommand,
  wrongPass,
  wrongType,
} from "./protocol.ts"
import { sha1Hex } from "./sha1.ts"
import { Database, type DatabasePoint, memberKey, type Value } from "./store.ts"
import {
  parseRead,
  type StreamContext,
  type StreamRead,
  serveRead,
  streamCommand,
} from "./stream-commands.ts"
import {
  cmdZalgebra,
  cmdZintercard,
  cmdZlex,
  cmdZrandmember,
  cmdZrange,
  notScoreRange,
  ordered,
  parseScoreBound,
  rankOf,
  removeMember,
  scoredReply,
  scoreRange,
  scoreReply,
  setMember,
  ZSET_WRITES,
  type Zset,
  type ZsetContext,
} from "./zset.ts"

export type { RedisClock } from "./clock.ts"
export type { Reply } from "./protocol.ts"

export class RedisConnectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RedisConnectionError"
  }
}

export class RedisReplyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RedisReplyError"
  }
}

export interface RedisUser {
  name: string
  password: string
  readOnly?: boolean
}

export interface RedisOptions {
  clock?: RedisClock
  databases?: number
  password?: string
  users?: RedisUser[]
  maxmemory?: number
  maxmemoryPolicy?: "noeviction" | "allkeys-lru"
  seed?: number
}

export type RedisFault =
  | "readonly"
  | "oom"
  | "busy"
  | "disconnect"
  | "timeout"
  | "noscript"
  | { latencyMs: number }
  | null

interface Session {
  controlPrivileged?: boolean
  id: number
  db: number
  protocol: 2 | 3
  name: string
  libName: string
  libVer: string
  authenticated: boolean
  username: string
  readOnly: boolean
  multi: Array<{ name: string; args: Uint8Array[]; raw?: string }> | null
  multiFailed: boolean
  watching: Array<{ db: number; key: string; gen: number }>
  channels: Set<string>
  patterns: Set<string>
  /** Sharded pub/sub channels (`SSUBSCRIBE`). One node owns every slot. */
  shards: Set<string>
  dead: boolean
  quit: boolean
  inExec: boolean
  /** Port of the RESP listener this session arrived on, for INFO and CLIENT INFO. */
  localPort?: number | undefined
  /** `host:port` of the client socket, shown on the MONITOR stream. */
  remoteAddr?: string | undefined
  /** True after MONITOR: the connection receives every command other clients run. */
  monitor?: boolean
  onPush: (reply: Reply) => void
}

/** What a blocked client waits for. */
interface WaitSpec {
  kind: "list" | "zset" | "stream"
  keys: string[]
  db: number
  side: "left" | "right"
  destKey?: string
  destSide?: "left" | "right"
  deadline?: number
  /** The read a stream client waits to complete. */
  read?: StreamRead
  max?: boolean
}

interface Waiter extends WaitSpec {
  session: Session
  settled: boolean
  resolve: (reply: Reply) => void
  reject: (error: Error) => void
  unsub?: () => void
  timer?: ReturnType<typeof setTimeout> | undefined
}

/**
 * Arms a wall-clock timer for `deadline`, replacing `previous`. Timers take whole milliseconds and
 * can fire a fraction early, so the delay rounds up (at least 1ms) and callers re-arm when they
 * wake before the deadline (#1271). A manual clock gets no timer: its listeners drive the wake-up.
 */
function armTimer(
  clock: RedisClock,
  deadline: number,
  fire: () => void,
  previous?: ReturnType<typeof setTimeout>,
): ReturnType<typeof setTimeout> | undefined {
  if (previous !== undefined) clearTimeout(previous)
  if (clock.manual) return undefined
  return setTimeout(fire, Math.max(1, Math.ceil(deadline - clock.now())))
}

const PREAUTH = new Set(["auth", "hello", "quit", "reset"])
const PUBSUB_OK = new Set([
  "subscribe",
  "unsubscribe",
  "psubscribe",
  "punsubscribe",
  "ssubscribe",
  "sunsubscribe",
  "ping",
  "quit",
  "reset",
])
const IMMEDIATE = new Set([
  "exec",
  "discard",
  "multi",
  "watch",
  "unwatch",
  "quit",
  "reset",
  "subscribe",
  "unsubscribe",
  "psubscribe",
  "punsubscribe",
  "ssubscribe",
  "sunsubscribe",
])
const WRITES = new Set([
  "set",
  "setnx",
  "setex",
  "psetex",
  "mset",
  "append",
  "setrange",
  "incr",
  "incrby",
  "incrbyfloat",
  "decr",
  "decrby",
  "getset",
  "getdel",
  "getex",
  "del",
  "unlink",
  "expire",
  "pexpire",
  "expireat",
  "pexpireat",
  "persist",
  "rename",
  "renamenx",
  "copy",
  "flushdb",
  "flushall",
  "hset",
  "hmset",
  "hdel",
  "hincrby",
  "hincrbyfloat",
  "hsetnx",
  "lpush",
  "rpush",
  "lpushx",
  "rpushx",
  "lpop",
  "rpop",
  "lset",
  "lrem",
  "ltrim",
  "linsert",
  "lmove",
  "rpoplpush",
  "blpop",
  "brpop",
  "sadd",
  "srem",
  "spop",
  "smove",
  "sinterstore",
  "sunionstore",
  "sdiffstore",
  "zadd",
  "zrem",
  "zincrby",
  "zpopmin",
  "zpopmax",
  "bzpopmin",
  "bzpopmax",
  "zremrangebyrank",
  "zremrangebyscore",
  "xadd",
  "xdel",
  "xtrim",
  "xgroup",
  "xreadgroup",
  "xack",
  "xclaim",
  "xautoclaim",
  "eval",
  "evalsha",
  "fcall",
  ...EXTRA_WRITES,
  ...ZSET_WRITES,
  ...BITS_WRITES,
])
/** Script runners: a script cannot start another one. */
const SCRIPT_DENIED_TEXT = (scriptDenied() as { v: string }).v
const SCRIPT_NESTED = new Set(["eval", "evalsha", "eval_ro", "evalsha_ro", "fcall", "fcall_ro"])
const SCRIPT_BLOCKED = new Set([
  "blpop",
  "brpop",
  "bzpopmin",
  "bzpopmax",
  "auth",
  "select",
  "watch",
  "multi",
  "exec",
  "discard",
  "subscribe",
  "unsubscribe",
  "psubscribe",
  "punsubscribe",
  "ssubscribe",
  "sunsubscribe",
  "shutdown",
  "monitor",
  "wait",
  "function",
])

const VERSION = "7.2.4"
/** Keys BullMQ keeps jobs under that have not finished. */
const UNFINISHED_JOBS = /:(?:wait|paused|delayed|active|prioritized)$/
/** What `CONFIG GET` knows, in the order it lists them. */
const CONFIG_PARAMETERS = [
  "maxmemory",
  "maxmemory-policy",
  "notify-keyspace-events",
  "timeout",
  "databases",
]
const I64_MAX = 9223372036854775807n
/** The longest string value Redis accepts (`proto-max-bulk-len`). */
const MAX_STRING = 512 * 1024 * 1024
/** Nominal figures for what a real server measures from its process and host. */
const BASE_MEMORY = 1_048_576
const SYSTEM_MEMORY = 17_179_869_184

/** Redis `bytesToHuman`: bytes below 1 KiB, else two decimals with a K, M or G suffix. */
function humanBytes(value: number): string {
  if (value < 1024) return `${value}B`
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(2)}K`
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(2)}M`
  return `${(value / 1024 ** 3).toFixed(2)}G`
}

function text(bytes: Uint8Array | undefined): string {
  return bytes ? latin1(bytes) : ""
}

function upper(bytes: Uint8Array | undefined): string {
  return text(bytes).toUpperCase()
}

const mustBePositive = (): Reply => err("ERR value is out of range, must be positive")
const overflow = (): Reply => err("ERR increment or decrement would overflow")

/** Decimal places `INCRBYFLOAT` and `HINCRBYFLOAT` keep. */
const DECIMALS = 17

/** A decimal number in units of its last place kept, or null when it is none. */
function parseDecimal(bytes: Uint8Array | undefined): bigint | null {
  const match = /^([-+]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([-+]?\d{1,3}))?$/i.exec(text(bytes))
  if (!match) return null
  const [, sign, whole = "", decimals, only = "", exponent = "0"] = match
  const part = decimals ?? only
  const shift = DECIMALS - part.length + Number(exponent)
  const digits = BigInt(whole + part)
  const unit = 10n ** BigInt(Math.abs(shift))
  const value = shift >= 0 ? digits * unit : (digits + unit / 2n) / unit
  return sign === "-" ? -value : value
}

const isInfinite = (bytes: Uint8Array | undefined): boolean => {
  const value = parseDouble(text(bytes))
  return value === Infinity || value === -Infinity
}

function decimalText(value: bigint): string {
  const digits = String(value < 0n ? -value : value).padStart(DECIMALS + 1, "0")
  const part = digits.slice(-DECIMALS).replace(/0+$/, "")
  return `${value < 0n ? "-" : ""}${digits.slice(0, -DECIMALS)}${part && `.${part}`}`
}

function parseScore(bytes: Uint8Array | undefined): number | null {
  const raw = text(bytes)
  const value = parseDouble(raw)
  // Infinite is only what is called so: a number too large for a double is refused.
  return value !== null && !Number.isFinite(value) && /\d/.test(raw) ? null : value
}

/** The text of a status or error, which may repeat bytes of the client, as the client reads it. */
const clientText = (value: string): string =>
  /[\x80-\xff]/.test(value) ? utf8Text(fromLatin1(value)) : value

function decodeReply(reply: Reply): unknown {
  switch (reply.t) {
    case "simple":
      return clientText(reply.v)
    case "error":
      throw new RedisReplyError(clientText(reply.v))
    case "int":
      return typeof reply.v === "bigint" ? intReply(reply.v) : reply.v
    case "bulk":
      return reply.v === null ? null : utf8Text(reply.v)
    case "array":
      return reply.v === null ? null : reply.v.map((item) => decodeReply(item))
    case "null":
      return null
    case "bool":
      return reply.v
    case "double":
      return reply.v
    case "map": {
      const record: Record<string, unknown> = {}
      for (const [key, value] of reply.v) record[String(decodeReply(key))] = decodeReply(value)
      return record
    }
    case "push":
      return reply.v.map((item) => decodeReply(item))
    default: {
      const never: never = reply
      return never
    }
  }
}

function luaToBytes(value: LuaValue): Uint8Array {
  if (typeof value === "string") return fromLatin1(value)
  if (typeof value === "number") return utf8(String(value))
  return raiseError("ERR Lua redis lib command arguments must be strings or integers")
}

/** A reply as the Lua value `redis.call` returns: status and error replies are `{ok=}` / `{err=}` tables. */
function replyToLua(reply: Reply): LuaValue {
  switch (reply.t) {
    case "error":
      return errorTable(reply.v)
    case "simple":
      return statusTable(reply.v)
    case "int":
      return typeof reply.v === "bigint" ? Number(reply.v) : reply.v
    case "bulk":
      return reply.v === null ? false : latin1(reply.v)
    case "array":
    case "push": {
      if (reply.t === "array" && reply.v === null) return false
      const table = new LuaTable()
      table.arr = (reply.v ?? []).map((item) => replyToLua(item))
      return table
    }
    case "null":
      return false
    case "bool":
      return reply.v
    case "double":
      return reply.v
    case "map": {
      const table = new LuaTable()
      for (const [key, value] of reply.v) {
        const luaKey = replyToLua(key)
        table.set(luaKey === false ? "" : luaKey, replyToLua(value))
      }
      return table
    }
    default: {
      const never: never = reply
      return never
    }
  }
}

/** A script's return value as a reply. Numbers truncate to integers, as in Redis. */
function luaToReply(value: LuaValue): Reply {
  if (value === undefined || value === false) return nil()
  if (value === true) return int(1)
  if (typeof value === "number") return int(intReply(toInt64(value)))
  if (typeof value === "string") return { t: "bulk", v: fromLatin1(value) }
  if (value instanceof LuaTable) {
    const errField = value.getStr("err")
    if (typeof errField === "string") return err(errField)
    const okField = value.getStr("ok")
    if (typeof okField === "string") return simple(okField)
    const items: Reply[] = []
    for (let i = 1; ; i++) {
      const item = value.get(i)
      if (item === undefined) break
      items.push(luaToReply(item))
    }
    return arr(items)
  }
  return nil()
}

export class Redis {
  readonly clock: RedisClock
  private readonly dbs: Database[]
  private readonly password: string | undefined
  private readonly users: RedisUser[]
  private readonly authRequired: boolean
  readonly maxmemory: number
  private policy: "noeviction" | "allkeys-lru"
  private rngState: number
  private readonly initialRngState: number
  private faultValue: RedisFault = null
  private tail: Promise<void> = Promise.resolve()
  private sessions = new Set<Session>()
  /** Sessions that sent `MONITOR`. */
  private readonly monitors = new Set<Session>()
  private nextClientId = 1
  private waiters: Waiter[] = []
  private channelSubs = new Map<string, Set<Session>>()
  private shardSubs = new Map<string, Set<Session>>()
  private patternSubs = new Map<string, Set<Session>>()
  private scripts = new Map<string, string>()
  private readonly functions = new FunctionRegistry()
  /** `notify-keyspace-events` as Redis's flag bits; 0 publishes nothing. */
  private notifyFlags = 0
  private expiryTimer: ReturnType<typeof setInterval> | undefined
  private notifyDepth = 0
  private readonly deferredEvents: Array<{ db: number; events: KeyEvent[] }> = []
  private readonly unsubscribeClock: () => void
  /** Set while an `EVAL_RO` / `EVALSHA_RO` script or a `no-writes` function runs. */
  private scriptReadOnly = false
  private invoked = ""
  private scriptDepth = 0
  private commandCount = 0
  private readonly commandStats = new Map<string, number>()
  private peakMemory = 0
  private startedAt = 0
  private closed = false
  private controlPaused = false
  private pendingCommands = 0
  private onIdle: (() => void) | undefined
  private readonly pendingLatency = new Set<() => void>()
  private readonly snapshots = new WeakMap<
    object,
    {
      dbs: DatabasePoint[]
      scripts: Map<string, string>
      rng: number
      fault: RedisFault
      clock: ReturnType<RedisClock["state"]>
      paused: boolean
    }
  >()
  consumersPaused = false
  private readonly disconnectListeners = new Set<(session: Session) => void>()

  constructor(options: RedisOptions = {}) {
    this.clock = options.clock ?? wallClock()
    const count = options.databases ?? 16
    this.dbs = Array.from({ length: count }, (_, index) => {
      const database = new Database(this.clock)
      database.onExpired = (key) => this.notify(index, NOTIFY_EXPIRED, "expired", key)
      return database
    })
    // Active expiry: when the injected clock moves, keys it expired announce themselves at once.
    this.unsubscribeClock = this.clock.subscribe(() => this.activeExpire())
    this.password = options.password
    this.users = options.users ?? []
    this.authRequired = options.password !== undefined || this.users.length > 0
    this.maxmemory = options.maxmemory ?? 0
    this.policy = options.maxmemoryPolicy ?? "noeviction"
    this.initialRngState = options.seed ?? 1
    this.rngState = this.initialRngState
    this.startedAt = this.clock.now()
  }

  client(): RedisClient {
    return new RedisClient(this, this.createSession())
  }

  advance(ms: number): void {
    this.clock.advance(ms)
  }

  fault(value: RedisFault): void {
    this.faultValue = value
    if (value === "busy") return
    if (value === "disconnect" || value === "timeout") {
      for (const session of [...this.sessions]) this.dropSession(session, value)
    }
  }

  pauseConsumers(paused = true): void {
    this.consumersPaused = paused
    if (!paused) this.enqueue(() => this.wakeAll())
  }

  waiterCount(): number {
    return this.waiters.length
  }
  connections(): number {
    return this.sessions.size
  }
  pendingJobs(): number {
    return this.countJobs((key) => UNFINISHED_JOBS.test(key))
  }
  private countJobs(counted: (key: string) => boolean): number {
    let count = 0
    for (const db of this.dbs) {
      db.expireDue()
      for (const { key, value } of db.all())
        if (value.kind === "list" && counted(key)) count += value.items.length
        else if (value.kind === "zset" && counted(key)) count += value.members.size
    }
    return count
  }
  activeCommands(): number {
    return (
      Math.max(0, this.pendingCommands - this.waiters.length) +
      [...this.sessions].filter((session) => session.multi !== null || session.watching.length > 0)
        .length
    )
  }
  nextEvent(): number | undefined {
    let earliest: number | undefined
    const consider = (time: number) => {
      if (earliest === undefined || time < earliest) earliest = time
    }
    for (const db of this.dbs)
      for (const { key, value, expires } of db.all()) {
        if (expires !== null) consider(expires)
        // BullMQ's scores hold the due time above twelve bits that order jobs due together.
        if (value.kind === "zset" && key.endsWith(":delayed"))
          consider(Math.floor((ordered(value)[0]?.score ?? Number.POSITIVE_INFINITY) / 4096))
      }
    return earliest
  }
  settleTimers(): void {
    for (const db of this.dbs) db.expireDue()
  }
  activeJobs(): number {
    return this.countJobs((key) => key.endsWith(":active"))
  }
  fence(): () => void {
    if (this.controlPaused) throw new Error("Redis control in progress")
    this.controlPaused = true
    return () => {
      this.controlPaused = false
    }
  }
  /**
   * Capture every database. Refuses while a command is running or blocked, unless `live`: each
   * command applies in one step, so what is committed between them is consistent. A blocked
   * command (`BRPOP`, a BullMQ worker) has changed nothing yet, and is not part of the snapshot.
   */
  snapshot({ live = false }: { live?: boolean } = {}): object {
    if (!live && this.pendingCommands > 0) throw new Error("Redis is not quiescent")
    const handle = {}
    this.snapshots.set(handle, {
      dbs: this.dbs.map((db) => db.snapshot()),
      scripts: new Map(this.scripts),
      rng: this.rngState,
      fault: structuredClone(this.faultValue),
      clock: this.clock.state(),
      paused: this.consumersPaused,
    })
    return handle
  }
  exportSnapshot(handle: unknown): unknown {
    const point =
      typeof handle === "object" && handle !== null ? this.snapshots.get(handle) : undefined
    if (!point) throw new Error("invalid Redis checkpoint")
    const data = encodePortable({ ...point, dbs: point.dbs.map(toPortable) })
    return { format: "emulates.redis/v1", data }
  }
  importSnapshot(document: unknown): object {
    if (
      !document ||
      typeof document !== "object" ||
      (document as { format?: unknown }).format !== "emulates.redis/v1"
    )
      throw new Error("invalid Redis archive")
    const point = decodePortable((document as { data?: unknown }).data) as Omit<
      NonNullable<ReturnType<typeof this.snapshots.get>>,
      "dbs"
    > & { dbs: unknown }
    if (
      !point ||
      !Array.isArray(point.dbs) ||
      point.dbs.length !== this.dbs.length ||
      !(point.scripts instanceof Map) ||
      !Number.isFinite(point.rng) ||
      typeof point.paused !== "boolean" ||
      !point.clock ||
      !Number.isFinite(point.clock.now) ||
      typeof point.clock.frozen !== "boolean"
    )
      throw new Error("invalid Redis archive state")
    const dbs = point.dbs.map((db) => fromPortable(db, point.clock.now))
    if (
      !Number.isSafeInteger(point.rng) ||
      point.rng < 0 ||
      point.rng > 0xffffffff ||
      [...point.scripts].some(
        ([key, script]) => typeof key !== "string" || typeof script !== "string",
      )
    )
      throw new Error("invalid Redis random/script state")
    const handle = {}
    this.snapshots.set(handle, { ...point, dbs })
    return handle
  }
  /**
   * Restore with idle list and sorted-set consumers still connected. Complete their reads
   * as timeouts without moving the clock. Refuse moves, streams and active work up front.
   */
  async restoreWhenIdle(handle: unknown): Promise<void> {
    const release = this.fence()
    try {
      if (
        this.closed ||
        !handle ||
        typeof handle !== "object" ||
        !this.snapshots.has(handle) ||
        this.activeCommands() ||
        this.activeJobs() ||
        this.waiters.some((waiter) => waiter.kind === "stream" || waiter.destKey !== undefined)
      )
        throw new Error("invalid Redis restore")

      if (this.waiters.length) {
        await new Promise<void>((resolve) => {
          this.onIdle = resolve
          for (const waiter of [...this.waiters]) this.finishWaiter(waiter, nilArray())
        })
      }
      if (this.closed) throw new Error("invalid Redis restore")
      this.restore(handle)
    } finally {
      this.onIdle = undefined
      release()
    }
  }
  restore(handle: unknown): void {
    const point =
      typeof handle === "object" && handle !== null ? this.snapshots.get(handle) : undefined
    if (!point || this.pendingCommands > 0) throw new Error("invalid Redis restore")
    this.dbs.forEach((db, i) => {
      const saved = point.dbs[i]
      if (saved) db.restore(saved)
    })
    this.scripts = new Map(point.scripts)
    this.rngState = point.rng
    this.faultValue = structuredClone(point.fault)
    this.consumersPaused = point.paused
    this.clock.freeze()
    this.clock.set(point.clock.now)
    if (!point.clock.frozen) this.clock.unfreeze()
  }
  disconnect(session: Session): void {
    if (this.sessions.has(session)) this.dropSession(session, "disconnect")
  }

  inspect(db = 0): Array<{ key: string; type: string; pttl: number }> {
    const database = this.database(db)
    database.expireDue()
    const now = this.clock.now()
    return Array.from(database.all(), ({ key, value, expires }) => ({
      key,
      type: value.kind,
      pttl: expires === null ? -1 : expires - now,
    }))
  }

  reset(): void {
    this.rngState = this.initialRngState
    for (const database of this.dbs) database.clear()
    this.scripts.clear()
    this.functions.clear()
    this.notifyFlags = 0
    this.syncExpiryTimer()
    this.faultValue = null
    this.clock.reset()
    this.startedAt = this.clock.now()
    this.commandStats.clear()
    this.consumersPaused = false
    for (const waiter of [...this.waiters]) {
      this.finishWaiter(waiter, nilArray())
    }
    for (const session of this.sessions) {
      this.leavePubsub(session)
      session.multi = null
      session.multiFailed = false
      session.watching = []
    }
  }

  close(): void {
    this.closed = true
    this.unsubscribeClock()
    this.notifyFlags = 0
    this.syncExpiryTimer()
    for (const cancel of [...this.pendingLatency]) cancel()
    for (const waiter of [...this.waiters]) {
      this.failWaiter(waiter, new RedisConnectionError("Connection is closed"))
    }
    for (const session of [...this.sessions]) this.disconnect(session)
  }

  onDisconnect(listener: (session: Session) => void): () => void {
    this.disconnectListeners.add(listener)
    return () => this.disconnectListeners.delete(listener)
  }

  createSession(): Session {
    const session: Session = {
      id: this.nextClientId++,
      db: 0,
      protocol: 2,
      name: "",
      libName: "",
      libVer: "",
      authenticated: !this.authRequired,
      username: "default",
      readOnly: false,
      multi: null,
      multiFailed: false,
      watching: [],
      channels: new Set(),
      patterns: new Set(),
      shards: new Set(),
      dead: false,
      quit: false,
      inExec: false,
      onPush: () => undefined,
    }
    this.sessions.add(session)
    return session
  }

  perform(session: Session, name: string, args: Uint8Array[]): Promise<Reply> {
    if (this.onIdle || (this.controlPaused && !session.controlPrivileged))
      return Promise.resolve(err("BUSY fleet control in progress"))
    if (session.dead || this.closed) {
      return Promise.reject(new RedisConnectionError("Connection is closed"))
    }
    this.pendingCommands++
    return new Promise<Reply>((resolve, reject) => {
      this.enqueue(async () => {
        try {
          if (session.dead || this.closed) {
            reject(new RedisConnectionError("Connection is closed"))
            return
          }
          if (this.faultValue === "disconnect" || this.faultValue === "timeout") {
            const message = this.faultValue === "timeout" ? "Command timed out" : "Connection reset"
            this.dropSession(session, this.faultValue)
            reject(new RedisConnectionError(message))
            return
          }
          await this.applyLatency()
          if (session.dead || this.closed) {
            reject(new RedisConnectionError("Connection is closed"))
            return
          }
          const result = this.dispatch(session, name, args)
          if (result instanceof Promise) {
            result.then(resolve, reject)
            return
          }
          resolve(result)
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })
    }).finally(() => {
      this.pendingCommands--
      if (this.pendingCommands === 0) this.onIdle?.()
    })
  }

  private enqueue(task: () => Promise<void> | void): void {
    this.tail = this.tail.then(task, task).then(
      () => undefined,
      () => undefined,
    )
  }

  private applyLatency(): Promise<void> {
    const fault = this.faultValue
    if (fault === null || typeof fault === "string") return Promise.resolve()
    const target = this.clock.now() + fault.latencyMs
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        if (this.clock.now() < target) {
          timer = armTimer(this.clock, target, finish, timer)
          return
        }
        unsub()
        this.pendingLatency.delete(cancel)
        if (timer !== undefined) clearTimeout(timer)
        resolve()
      }
      const cancel = () => {
        unsub()
        if (timer !== undefined) clearTimeout(timer)
        this.pendingLatency.delete(cancel)
        resolve()
      }
      const unsub = this.clock.subscribe(finish)
      this.pendingLatency.add(cancel)
      timer = armTimer(this.clock, target, finish)
      finish()
    })
  }

  private dropSession(session: Session, reason: "disconnect" | "timeout"): void {
    session.dead = true
    const message = reason === "timeout" ? "Command timed out" : "Connection reset"
    for (const waiter of [...this.waiters])
      if (waiter.session === session) this.failWaiter(waiter, new RedisConnectionError(message))
    this.leavePubsub(session)
    this.sessions.delete(session)
    this.monitors.delete(session)
    for (const listener of this.disconnectListeners) listener(session)
  }

  private database(index: number): Database {
    const database = this.dbs[index]
    if (!database) throw new Error("db index out of range")
    return database
  }

  private random(): number {
    this.rngState = (Math.imul(1664525, this.rngState) + 1013904223) >>> 0
    return this.rngState / 4294967296
  }

  private memory(): number {
    return this.dbs.reduce((sum, database) => sum + database.memory(), 0)
  }

  private dispatch(session: Session, nameRaw: string, args: Uint8Array[]): Reply | Promise<Reply> {
    const command = nameRaw.toLowerCase()
    this.invoked = nameRaw
    this.commandCount++
    this.commandStats.set(command, (this.commandStats.get(command) ?? 0) + 1)
    const refused = refusal(command, args)
    if (refused) {
      if (session.multi) session.multiFailed = true
      return refused
    }
    if (this.authRequired && !session.authenticated && !PREAUTH.has(command)) return noAuth()
    if (this.onlyListens(session) && !PUBSUB_OK.has(command)) return pubsubOnly(command)
    if (this.faultValue === "busy" && command !== "script" && command !== "shutdown")
      return busyError()
    if (session.monitor && this.touchesKeyspace(command))
      return err("ERR Replica can't interact with the keyspace")
    if (session.multi && !IMMEDIATE.has(command)) {
      if (!isCommand(command)) {
        session.multiFailed = true
        return unknownCommand(nameRaw, args)
      }
      session.multi.push({
        name: command,
        args: args.map((arg) => Uint8Array.from(arg)),
        raw: nameRaw,
      })
      return queued()
    }
    return this.execCmd(session, command, args, nameRaw)
  }

  /** What a MONITOR connection may not run: Redis treats it like a replica link. */
  private touchesKeyspace(command: string): boolean {
    if (command === "publish" || command === "spublish" || command === "eval") return true
    if (command === "evalsha") return true
    const flags = commandFlags(command)
    return flags.includes("readonly") || flags.includes("write")
  }

  /**
   * Runs one command and shows it to MONITOR connections. `raw` is the name as the client typed
   * it, which is what Redis prints. EVAL is shown before the script's own calls (origin `lua`);
   * everything else after it ran, so SELECT shows the new database. Commands Redis refuses
   * before running them (unknown, wrong arity, NOAUTH, queued in MULTI) are not shown.
   */
  private execCmd(
    session: Session,
    command: string,
    args: Uint8Array[],
    raw: string = command,
  ): Reply | Promise<Reply> {
    if (this.monitors.size === 0) return this.execNotified(session, command, args)
    const early = this.scriptDepth === 0 && SCRIPT_NESTED.has(command)
    if (early) this.feedMonitors(session, command, args, raw)
    const reply = this.execNotified(session, command, args)
    if (early) return reply
    if (reply instanceof Promise) this.feedMonitors(session, command, args, raw)
    else if (!monitorSkips(reply)) this.feedMonitors(session, command, args, raw)
    return reply
  }

  private feedMonitors(session: Session, command: string, args: Uint8Array[], raw: string): void {
    const flags = commandFlags(command)
    // Script runners (EVAL, FCALL, ...) are `skip_monitor` only because Redis feeds monitors
    // itself, before the script runs.
    const scripted = SCRIPT_NESTED.has(command)
    if (command === "monitor" || flags.includes("admin")) return
    if (flags.includes("skip_monitor") && !scripted) return
    const origin = this.scriptDepth > 0 ? "lua" : (session.remoteAddr ?? `127.0.0.1:${session.id}`)
    const line = monitorLine(this.clock.now(), session.db, origin, raw, monitorArgs(command, args))
    for (const other of this.monitors) if (!other.dead) other.onPush(simple(line))
  }

  /** Runs a command and publishes the keyspace events its effects call for. */
  private execNotified(
    session: Session,
    command: string,
    args: Uint8Array[],
  ): Reply | Promise<Reply> {
    const tracked = this.notifyFlags !== 0 && (NOTIFIED.has(command) || command === "copy")
    if (!tracked) return this.execCommand(session, command, args)
    // A blocked client the command serves pops after it, as Redis serves it after the command.
    this.notifyDepth++
    try {
      return this.execTracked(session, command, args)
    } finally {
      this.notifyDepth--
      if (this.notifyDepth === 0) {
        const deferred = this.deferredEvents.splice(0)
        for (const batch of deferred) this.publishEvents(batch.db, batch.events)
      }
    }
  }

  private execTracked(
    session: Session,
    command: string,
    args: Uint8Array[],
  ): Reply | Promise<Reply> {
    const db = session.db
    if (command === "copy") return this.execCopy(session, args)
    const keys = notifiedKeys(command, args)
    const before = new Map<string, KeyState>()
    for (const key of keys) before.set(key, this.keyState(db, key))
    const reply = this.execCommand(session, command, args)
    if (reply instanceof Promise || reply.t === "error") return reply
    const after = new Map<string, KeyState>()
    const state = (map: Map<string, KeyState>, key: string) =>
      map.get(key) ?? { exists: false, gen: 0, size: 0 }
    for (const key of keys) after.set(key, this.keyState(db, key))
    const events = commandEvents(
      command,
      args,
      reply,
      (key) => state(before, key),
      (key) => state(after, key),
    )
    this.publishEvents(db, events)
    return reply
  }

  private keyState(db: number, key: string): KeyState {
    const database = this.database(db)
    const gen = database.generation(key)
    const value = database.peek(key)
    return {
      exists: value !== undefined,
      gen,
      size: value?.kind === "stream" ? value.stream.entries.length : 0,
    }
  }

  /** `COPY` publishes `copy_to` (and `new`) in the destination database. */
  private execCopy(session: Session, args: Uint8Array[]): Reply | Promise<Reply> {
    let destDb = session.db
    for (let i = 2; i < args.length - 1; i++) {
      const index = Number(text(args[i + 1]))
      if (
        upper(args[i]) === "DB" &&
        Number.isInteger(index) &&
        index >= 0 &&
        index < this.dbs.length
      )
        destDb = index
    }
    const dest = text(args[1])
    const existed = this.keyState(destDb, dest).exists
    const reply = this.execCommand(session, "copy", args)
    if (reply instanceof Promise || reply.t !== "int" || Number(reply.v) !== 1) return reply
    if (!existed) this.notify(destDb, NOTIFY_NEW, "new", dest)
    this.notify(destDb, NOTIFY_GENERIC, "copy_to", dest)
    return reply
  }

  private publishEvents(db: number, events: KeyEvent[]): void {
    for (const event of events) this.notify(db, event.cls, event.event, event.key)
  }

  /** Publish one keyspace event on `__keyspace@<db>__:<key>` and `__keyevent@<db>__:<event>`. */
  private notify(db: number, cls: number, event: string, key: string): void {
    const flags = this.notifyFlags
    if (!(flags & cls) || !(flags & (NOTIFY_KEYSPACE | NOTIFY_KEYEVENT))) return
    if (flags & NOTIFY_KEYSPACE) this.deliver(`__keyspace@${db}__:${key}`, fromLatin1(event))
    if (flags & NOTIFY_KEYEVENT) this.deliver(`__keyevent@${db}__:${event}`, fromLatin1(key))
  }

  /** Expire every key whose time has passed, so `expired` events need no further command. */
  private activeExpire(): void {
    if (this.closed || !(this.notifyFlags & NOTIFY_EXPIRED)) return
    for (const database of this.dbs) database.expireDue()
  }

  /** With a wall clock, nothing moves the clock: poll for expired keys like Redis's `hz` cycle. */
  private syncExpiryTimer(): void {
    const wanted =
      !this.closed &&
      !this.clock.manual &&
      (this.notifyFlags & NOTIFY_EXPIRED) !== 0 &&
      (this.notifyFlags & (NOTIFY_KEYSPACE | NOTIFY_KEYEVENT)) !== 0
    if (wanted && this.expiryTimer === undefined) {
      this.expiryTimer = setInterval(() => this.activeExpire(), 100)
      const timer = this.expiryTimer as { unref?: () => void }
      timer.unref?.()
    } else if (!wanted && this.expiryTimer !== undefined) {
      clearInterval(this.expiryTimer)
      this.expiryTimer = undefined
    }
  }

  private execCommand(
    session: Session,
    command: string,
    args: Uint8Array[],
  ): Reply | Promise<Reply> {
    if (this.scriptDepth > 0 && SCRIPT_BLOCKED.has(command)) return scriptDenied()
    const denied = this.guardWrite(session, command)
    if (denied) return denied
    switch (command) {
      case "ping":
        return this.cmdPing(session, args)
      case "echo":
        return bulk(args[0] ?? null)
      case "quit":
        session.quit = true
        return ok()
      case "auth":
        return this.cmdAuth(session, args)
      case "hello":
        return this.cmdHello(session, args)
      case "select":
        return this.cmdSelect(session, args)
      case "reset":
        return this.cmdReset(session)
      case "client":
        return this.cmdClient(session, args)
      case "info":
        return bulk(
          this.info(
            session,
            args.map((arg) => text(arg)),
          ),
        )
      case "time":
        return this.cmdTime()
      case "role":
        return arr([simple("master"), int(0), arr([])])
      case "readonly":
      case "asking":
        return clusterDisabled()
      case "cluster":
        return clusterDisabled()
      case "module":
        return arr([])
      case "command":
        return cmdCommand(args)
      case "monitor":
        session.monitor = true
        this.monitors.add(session)
        return ok()
      case "object":
        return cmdObject(this.database(session.db), args)
      case "memory":
        return cmdMemory(this.database(session.db), args)
      case "slowlog":
        return cmdSlowlog(args)
      case "acl":
        return cmdAcl(this.aclUsers(), session.username, args)
      case "config":
        return this.cmdConfig(session, args)
      case "dbsize":
        return int(this.database(session.db).size())
      case "flushdb":
        this.database(session.db).clear()
        return ok()
      case "flushall":
        for (const database of this.dbs) database.clear()
        return ok()
      case "randomkey":
        return this.cmdRandomKey(session)
      case "scan":
        return this.cmdScan(session, args)
      case "keys":
        return this.cmdKeys(session, args)
      case "type":
        return this.cmdType(session, args)
      case "exists":
        return this.cmdExists(session, args)
      case "setbit":
        return cmdSetbit(this.database(session.db), args)
      case "getbit":
        return cmdGetbit(this.database(session.db), args)
      case "bitcount":
        return cmdBitcount(this.database(session.db), args)
      case "pfadd":
        return cmdPfadd(this.database(session.db), args)
      case "pfcount":
        return cmdPfcount(this.database(session.db), args)
      case "pfmerge":
        return cmdPfmerge(this.database(session.db), args)
      case "touch":
        return this.cmdTouch(session, args)
      case "wait":
        return this.cmdWait(args)
      case "del":
      case "unlink":
        return this.cmdDel(session, args)
      case "rename":
        return this.cmdRename(session, args, false)
      case "renamenx":
        return this.cmdRename(session, args, true)
      case "expire":
      case "pexpire":
      case "expireat":
      case "pexpireat":
        return this.cmdExpire(session, command, args)
      case "ttl":
      case "pttl":
        return this.cmdTtl(session, command, args)
      case "persist":
        return this.cmdPersist(session, args)
      case "get":
        return this.cmdGet(session, args)
      case "set":
        return this.cmdSet(session, args)
      case "setnx":
        return this.cmdSetnx(session, args)
      case "setex":
        return this.cmdSet(
          session,
          [args[0] ?? utf8(""), args[2] ?? utf8(""), utf8("EX"), args[1] ?? utf8("")],
          "setex",
        )
      case "psetex":
        return this.cmdSet(
          session,
          [args[0] ?? utf8(""), args[2] ?? utf8(""), utf8("PX"), args[1] ?? utf8("")],
          "psetex",
        )
      case "mget":
        return this.cmdMget(session, args)
      case "mset":
        return this.cmdMset(session, args)
      case "append":
        return this.cmdAppend(session, args)
      case "strlen":
        return this.cmdStrlen(session, args)
      case "getrange":
        return this.cmdGetRange(session, args)
      case "setrange":
        return this.cmdSetRange(session, args)
      case "incr":
        return this.cmdIncr(session, args, 1n)
      case "decr":
        return this.cmdIncr(session, args, -1n)
      case "incrby":
      case "decrby":
        return this.cmdIncrBy(session, command, args)
      case "incrbyfloat":
        return this.cmdIncrByFloat(session, args)
      case "getset":
        return this.cmdSet(session, [args[0] ?? utf8(""), args[1] ?? utf8(""), utf8("GET")])
      case "getdel":
        return this.cmdGetDel(session, args)
      case "getex":
        return this.cmdGetEx(session, args)
      case "hset":
      case "hmset":
      case "hsetnx":
      case "hget":
      case "hdel":
      case "hexists":
      case "hgetall":
      case "hkeys":
      case "hvals":
      case "hlen":
      case "hmget":
      case "hincrby":
      case "hincrbyfloat":
      case "hstrlen":
        return this.cmdHash(session, command, args)
      case "lpush":
      case "rpush":
      case "lpushx":
      case "rpushx":
      case "lpop":
      case "rpop":
      case "llen":
      case "lpos":
      case "lrange":
      case "lindex":
      case "lset":
      case "lrem":
      case "ltrim":
      case "linsert":
        return this.cmdList(session, command, args)
      case "blpop":
        return this.cmdBlockingList(session, args, "left")
      case "brpop":
        return this.cmdBlockingList(session, args, "right")
      case "sadd":
      case "srem":
      case "sismember":
      case "smismember":
      case "smembers":
      case "scard":
      case "spop":
      case "srandmember":
      case "sinter":
      case "sunion":
      case "sdiff":
      case "sinterstore":
      case "sunionstore":
      case "sdiffstore":
      case "sintercard":
      case "smove":
        return this.cmdSetFamily(session, command, args)
      case "zadd":
      case "zrem":
      case "zcard":
      case "zscore":
      case "zmscore":
      case "zrank":
      case "zrevrank":
      case "zcount":
      case "zpopmin":
      case "zpopmax":
      case "zincrby":
      case "zremrangebyscore":
      case "zremrangebyrank":
        return this.cmdZset(session, command, args)
      case "zrange":
      case "zrevrange":
      case "zrangebyscore":
      case "zrevrangebyscore":
      case "zrangebylex":
      case "zrevrangebylex":
      case "zrangestore":
        return cmdZrange(this.zsetContext(session), command, args)
      case "zlexcount":
      case "zremrangebylex":
        return cmdZlex(this.zsetContext(session), command, args)
      case "zunionstore":
      case "zinterstore":
      case "zdiffstore":
      case "zunion":
      case "zinter":
      case "zdiff":
        return cmdZalgebra(this.zsetContext(session), command, args)
      case "zintercard":
        return cmdZintercard(this.zsetContext(session), args)
      case "zrandmember":
        return cmdZrandmember(this.zsetContext(session), args)
      case "bzpopmin":
        return this.cmdBlockingZset(session, args, false)
      case "bzpopmax":
        return this.cmdBlockingZset(session, args, true)
      case "xadd":
      case "xlen":
      case "xrange":
      case "xrevrange":
      case "xdel":
      case "xtrim":
      case "xgroup":
      case "xack":
      case "xpending":
      case "xclaim":
      case "xautoclaim":
      case "xinfo":
        return streamCommand(this.streamContext(session), command, args)
      case "xread":
      case "xreadgroup":
        return this.cmdXread(session, command, args)
      case "subscribe":
      case "unsubscribe":
      case "psubscribe":
      case "punsubscribe":
        return this.cmdSub(session, command, args)
      case "ssubscribe":
      case "sunsubscribe":
        return this.cmdShardSub(session, command, args)
      case "publish":
        return this.cmdPublish(args)
      case "spublish":
        return this.cmdSpublish(args)
      case "pubsub":
        return this.cmdPubsub(args)
      case "multi":
        if (session.multi) return nestedMulti()
        session.multi = []
        session.multiFailed = false
        return ok()
      case "exec":
        return this.cmdExec(session)
      case "discard":
        return this.cmdDiscard(session)
      case "watch":
        return this.cmdWatch(session, args)
      case "unwatch":
        session.watching = []
        return ok()
      case "eval":
      case "evalsha":
      case "eval_ro":
      case "evalsha_ro":
        return this.cmdEval(session, command, args)
      case "fcall":
      case "fcall_ro":
        return this.cmdFcall(session, command, args)
      case "function":
        return this.functions.command(args)
      case "script":
        return this.cmdScript(args)
      case "shutdown":
        return ok()
      default:
        return (
          extraCommand(this.extraHost, session, command, args) ?? unknownCommand(this.invoked, args)
        )
    }
  }

  private readonly extraHost: ExtraHost<Session> = {
    now: () => this.clock.now(),
    databaseCount: () => this.dbs.length,
    scriptDepth: () => this.scriptDepth,
    consumersPaused: () => this.consumersPaused,
    database: (index) => this.database(index),
    wake: (db, key) => this.wake(db, key),
    block: (spec) =>
      this.block({
        kind: "list",
        keys: [spec.key],
        db: spec.db,
        side: spec.side,
        destKey: spec.destKey,
        destSide: spec.destSide,
        ...(spec.deadline !== undefined ? { deadline: spec.deadline } : {}),
        session: spec.session,
      }),
  }

  private aclUsers(): AclUser[] {
    const fallback = this.users.find((user) => user.name === "default")
    const users: AclUser[] = [
      {
        name: "default",
        password: this.authRequired ? (fallback?.password ?? this.password) : undefined,
        readOnly: fallback?.readOnly === true,
      },
    ]
    for (const user of this.users)
      if (user.name !== "default")
        users.push({ name: user.name, password: user.password, readOnly: user.readOnly === true })
    return users
  }

  private guardWrite(session: Session, command: string): Reply | null {
    if (!WRITES.has(command)) return null
    if (session.readOnly) return noPerm(command)
    if (this.faultValue === "readonly") return readonlyError()
    if (this.faultValue === "oom") return oomError()
    if (this.maxmemory > 0 && this.memory() > this.maxmemory && this.policy === "noeviction") {
      return oomError()
    }
    if (this.maxmemory > 0 && this.policy === "allkeys-lru") {
      while (this.memory() > this.maxmemory) {
        let evicted = false
        for (const [index, database] of this.dbs.entries()) {
          const key = database.evictLru()
          if (key !== null) {
            this.notify(index, NOTIFY_EVICTED, "evicted", key)
            evicted = true
            break
          }
        }
        if (!evicted) break
      }
    }
    return null
  }

  /** RESP2 cannot tell a message from a reply, so after a SUBSCRIBE it carries little else. */
  private onlyListens(session: Session): boolean {
    return session.protocol === 2 && this.subscriptions(session) > 0
  }

  private cmdPing(session: Session, args: Uint8Array[]): Reply {
    if (args.length > 1) return arityError("ping")
    if (this.onlyListens(session)) return push([bulk("pong"), bulk(args[0] ?? "")])
    if (args.length === 1) return { t: "bulk", v: args[0] ?? null }
    return simple("PONG")
  }

  private cmdAuth(session: Session, args: Uint8Array[]): Reply {
    if (args.length > 2) return syntaxError()
    const user = args.length === 2 ? text(args[0]) : "default"
    const password = text(args.length === 2 ? args[1] : args[0])
    if (!this.authRequired) {
      // Without a password `default` takes any, but only when it is named.
      if (args.length === 1) return authWithoutPassword()
      return user === "default" ? ok() : wrongPass()
    }
    const account =
      user === "default"
        ? {
            password: this.users.find((item) => item.name === "default")?.password ?? this.password,
            readOnly: this.users.find((item) => item.name === "default")?.readOnly === true,
          }
        : this.users.find((item) => item.name === user)
    if (!account || account.password === undefined || account.password !== password)
      return wrongPass()
    session.authenticated = true
    session.username = user
    session.readOnly = account.readOnly === true
    return ok()
  }

  private cmdHello(session: Session, args: Uint8Array[]): Reply {
    let protocol = session.protocol
    let index = 0
    if (args.length > 0) {
      const requested = Number(text(args[0]))
      if (requested !== 2 && requested !== 3) return err("NOPROTO unsupported protocol version")
      protocol = requested
      index = 1
    }
    while (index < args.length) {
      const option = upper(args[index])
      if (option === "AUTH") {
        const user = args[index + 1]
        const pass = args[index + 2]
        if (!user || !pass) return syntaxError()
        const result = this.cmdAuth(session, [user, pass])
        if (result.t === "error") return result
        index += 3
        continue
      }
      if (option === "SETNAME") {
        const name = args[index + 1]
        if (!name) return syntaxError()
        session.name = text(name)
        index += 2
        continue
      }
      return syntaxError()
    }
    session.protocol = protocol
    return map([
      [bulk("server"), bulk("redis")],
      [bulk("version"), bulk(VERSION)],
      [bulk("proto"), int(protocol)],
      [bulk("id"), int(session.id)],
      [bulk("mode"), bulk("standalone")],
      [bulk("role"), bulk("master")],
      [bulk("modules"), arr([])],
    ])
  }

  private cmdSelect(session: Session, args: Uint8Array[]): Reply {
    const index = parseI64(args[0] ?? utf8(""))
    if (index === null) return notInteger()
    if (index < 0n || index >= BigInt(this.dbs.length)) return err("ERR DB index is out of range")
    session.db = Number(index)
    return ok()
  }

  private cmdReset(session: Session): Reply {
    session.multi = null
    session.multiFailed = false
    session.watching = []
    this.leavePubsub(session)
    session.name = ""
    session.db = 0
    session.protocol = 2
    session.authenticated = !this.authRequired
    session.readOnly = false
    session.monitor = false
    this.monitors.delete(session)
    return simple("RESET")
  }

  private cmdClient(session: Session, args: Uint8Array[]): Reply {
    const sub = upper(args[0])
    if (sub === "SETNAME") {
      if (!/^[!-~]*$/.test(text(args[1])))
        return err("ERR Client names cannot contain spaces, newlines or special characters.")
      session.name = text(args[1])
      return ok()
    }
    if (sub === "GETNAME") return session.name ? bulk(session.name) : nil()
    if (sub === "SETINFO") {
      const kind = upper(args[1])
      if (kind !== "LIB-NAME" && kind !== "LIB-VER")
        return err(`ERR Unrecognized option '${text(args[1])}'`)
      if (kind === "LIB-NAME") session.libName = text(args[2])
      else session.libVer = text(args[2])
      return ok()
    }
    if (sub === "ID") return int(session.id)
    if (sub === "INFO") return bulk(this.clientInfo(session))
    if (sub === "LIST") {
      return bulk([...this.sessions].map((item) => this.clientInfo(item)).join("\n"))
    }
    // PAUSE and UNPAUSE
    return ok()
  }

  private clientInfo(session: Session): string {
    return `id=${session.id} addr=127.0.0.1:${session.id} laddr=127.0.0.1:${session.localPort ?? 6379} name=${session.name} db=${session.db} sub=${session.channels.size} psub=${session.patterns.size} multi=${session.multi ? session.multi.length : -1} lib-name=${session.libName} lib-ver=${session.libVer}`
  }

  /**
   * INFO. Sections and field names follow Redis 7.2; values the emulator has no process behind
   * (CPU time, RSS, system memory) are fixed nominal numbers so parsers get well-formed fields.
   */
  private info(session: Session, sections: string[]): string {
    if (session.id < 0) return ""
    const used = this.memory() + BASE_MEMORY
    this.peakMemory = Math.max(this.peakMemory, used)
    const ratio = (value: number) => value.toFixed(2)
    const uptime = Math.max(0, Math.floor((this.clock.now() - this.startedAt) / 1000))
    const blocks = new Map<string, string[]>([
      [
        "server",
        [
          "# Server",
          `redis_version:${VERSION}`,
          "redis_mode:standalone",
          "os:emulates",
          "arch_bits:64",
          `tcp_port:${session.localPort ?? 6379}`,
          `uptime_in_seconds:${uptime}`,
          `uptime_in_days:${Math.floor(uptime / 86400)}`,
        ],
      ],
      [
        "clients",
        [
          "# Clients",
          `connected_clients:${this.sessions.size}`,
          "maxclients:10000",
          `blocked_clients:${this.waiters.length}`,
          "tracking_clients:0",
        ],
      ],
      [
        "memory",
        [
          "# Memory",
          `used_memory:${used}`,
          `used_memory_human:${humanBytes(used)}`,
          `used_memory_rss:${used}`,
          `used_memory_rss_human:${humanBytes(used)}`,
          `used_memory_peak:${this.peakMemory}`,
          `used_memory_peak_human:${humanBytes(this.peakMemory)}`,
          `total_system_memory:${SYSTEM_MEMORY}`,
          `total_system_memory_human:${humanBytes(SYSTEM_MEMORY)}`,
          `maxmemory:${this.maxmemory}`,
          `maxmemory_human:${humanBytes(this.maxmemory)}`,
          `maxmemory_policy:${this.policy}`,
          `mem_fragmentation_ratio:${ratio(1)}`,
          "mem_allocator:emulates",
        ],
      ],
      [
        "persistence",
        ["# Persistence", "loading:0", "rdb_changes_since_last_save:0", "aof_enabled:0"],
      ],
      ["stats", ["# Stats", `total_commands_processed:${this.commandCount}`]],
      ["replication", ["# Replication", "role:master", "connected_slaves:0"]],
      [
        "cpu",
        [
          "# CPU",
          "used_cpu_sys:0.000000",
          "used_cpu_user:0.000000",
          "used_cpu_sys_children:0.000000",
          "used_cpu_user_children:0.000000",
        ],
      ],
      ["modules", ["# Modules"]],
      [
        "commandstats",
        [
          "# Commandstats",
          ...[...this.commandStats].map(
            ([name, calls]) =>
              `cmdstat_${name}:calls=${calls},usec=0,usec_per_call=0.00,rejected_calls=0,failed_calls=0`,
          ),
        ],
      ],
      ["errorstats", ["# Errorstats"]],
      ["cluster", ["# Cluster", "cluster_enabled:0"]],
      ["keyspace", ["# Keyspace", ...this.keyspaceLines()]],
    ])
    // `default` is every section except commandstats; `all` and `everything` add it.
    const group = (name: string): string[] | null => {
      if (name === "everything" || name === "all") return [...blocks.keys()]
      if (name === "default") return [...blocks.keys()].filter((key) => key !== "commandstats")
      return blocks.has(name) ? [name] : null
    }
    const chosen: string[] = []
    for (const name of sections.length > 0 ? sections : ["default"]) {
      for (const key of group(name.toLowerCase()) ?? []) if (!chosen.includes(key)) chosen.push(key)
    }
    return chosen.map((key) => `${(blocks.get(key) ?? []).join("\r\n")}\r\n`).join("\r\n")
  }

  private keyspaceLines(): string[] {
    const lines: string[] = []
    this.dbs.forEach((database, index) => {
      const size = database.size()
      if (size === 0) return
      let expiring = 0
      for (const { expires } of database.all()) if (expires !== null) expiring++
      lines.push(`db${index}:keys=${size},expires=${expiring},avg_ttl=0`)
    })
    return lines
  }

  private cmdTime(): Reply {
    const now = Math.trunc(this.clock.now())
    const seconds = Math.trunc(now / 1000)
    const micros = (now % 1000) * 1000
    return arr([bulk(String(seconds)), bulk(String(micros))])
  }

  private configValue(name: string): string {
    switch (name) {
      case "maxmemory":
        return String(this.maxmemory)
      case "maxmemory-policy":
        return this.policy
      case "notify-keyspace-events":
        return formatNotifyFlags(this.notifyFlags)
      case "timeout":
        return "0"
      default:
        return String(this.dbs.length)
    }
  }

  private cmdConfig(session: Session, args: Uint8Array[]): Reply {
    const sub = upper(args[0])
    if (sub === "GET") {
      const rows: Array<[Reply, Reply]> = []
      for (const name of CONFIG_PARAMETERS) {
        if (!args.slice(1).some((arg) => globMatch(text(arg).toLowerCase(), name))) continue
        rows.push([bulk(name), bulk(this.configValue(name))])
      }
      // A map in RESP3, flat name/value pairs in RESP2 and scripts.
      return this.proto(session) === 3 ? map(rows) : arr(rows.flat())
    }
    if (args.length % 2 === 0) return syntaxError()
    const failed = (name: string, reason: string) =>
      err(`ERR CONFIG SET failed (possibly related to argument '${name}') - ${reason}`)
    const changes: Array<() => void> = []
    const seen = new Set<string>()
    for (let i = 1; i < args.length; i += 2) {
      const key = text(args[i]).toLowerCase()
      const value = text(args[i + 1])
      if (seen.has(key)) return failed(key, "duplicate parameter")
      seen.add(key)
      if (key === "maxmemory") {
        const parsed = Number(value)
        if (!Number.isFinite(parsed) || parsed < 0) return err("ERR Invalid argument")
      } else if (key === "maxmemory-policy") {
        if (value !== "noeviction" && value !== "allkeys-lru") return err("ERR Invalid argument")
        changes.push(() => {
          this.policy = value
        })
      } else if (key === "notify-keyspace-events") {
        const flags = parseNotifyFlags(value)
        if (flags === null)
          return failed(key, "Invalid event class character. Use 'Ag$lshzxeKEtmdn'.")
        changes.push(() => {
          this.notifyFlags = flags
          this.syncExpiryTimer()
        })
      } else return err("ERR Unsupported CONFIG parameter")
    }
    for (const change of changes) change()
    return ok()
  }

  private cmdRandomKey(session: Session): Reply {
    const database = this.database(session.db)
    const size = database.size()
    if (size === 0) return nil()
    return bulk(database.keyAt(Math.floor(this.random() * size)) ?? null)
  }

  private cmdScan(session: Session, args: Uint8Array[]): Reply {
    const cursor = parseCursor(args[0])
    if (cursor === null) return err("ERR invalid cursor")
    let pattern = "*"
    let count = 10
    let type: string | null = null
    for (let i = 1; i < args.length; i++) {
      const option = upper(args[i])
      if (option === "TYPE") {
        const value = args[++i]
        if (!value) return syntaxError()
        type = text(value).toLowerCase()
      } else if (option === "MATCH") {
        const value = args[++i]
        if (!value) return syntaxError()
        pattern = text(value)
      } else if (option === "COUNT") {
        const value = args[++i]
        if (!value) return syntaxError()
        const parsed = parseI64(value)
        if (parsed === null) return notInteger()
        if (parsed < 1n) return syntaxError()
        count = Number(parsed)
      } else return syntaxError()
    }
    // An unknown type name matches nothing, as in Redis.
    const { names, next } = this.database(session.db).scan(
      cursor,
      count,
      (key, value) => (type === null || value.kind === type) && globMatch(pattern, key),
    )
    return arr([bulk(String(next)), arr(names.map((key) => bulk(key)))])
  }

  private cmdKeys(session: Session, args: Uint8Array[]): Reply {
    const keys = this.database(session.db).matching(text(args[0]))
    return arr(keys.map((key) => ({ t: "bulk" as const, v: fromLatin1(key) })))
  }

  private cmdType(session: Session, args: Uint8Array[]): Reply {
    const value = this.database(session.db).get(text(args[0]))
    return simple(value?.kind ?? "none")
  }

  /** `TOUCH`: the number of the given keys that exist; each counts as an access. */
  private cmdTouch(session: Session, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    return int(args.filter((arg) => database.has(text(arg))).length)
  }

  /** `WAIT`: a standalone node has no replicas to wait for, so it answers 0 at once. */
  private cmdWait(args: Uint8Array[]): Reply {
    if (parseI64(args[0] ?? utf8("")) === null) return notInteger()
    const timeout = parseI64(args[1] ?? utf8(""))
    if (timeout === null) return err("ERR timeout is not an integer or out of range")
    if (timeout < 0n) return err("ERR timeout is negative")
    return int(0)
  }

  private cmdExists(session: Session, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    return int(args.filter((arg) => database.has(text(arg))).length)
  }

  private cmdDel(session: Session, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    let removed = 0
    for (const arg of args) if (database.delete(text(arg))) removed++
    return int(removed)
  }

  private cmdRename(session: Session, args: Uint8Array[], nx: boolean): Reply {
    const source = text(args[0])
    const dest = text(args[1])
    const database = this.database(session.db)
    if (!database.has(source)) return noSuchKey()
    if (nx && database.has(dest)) return int(0)
    if (source !== dest) database.rename(source, dest)
    return nx ? int(1) : ok()
  }

  private cmdExpire(session: Session, command: string, args: Uint8Array[]): Reply {
    const flags = new Set<string>()
    for (const arg of args.slice(2)) {
      if (!["NX", "XX", "GT", "LT"].includes(upper(arg)))
        return err(`ERR Unsupported option ${text(arg)}`)
      flags.add(upper(arg))
    }
    if (flags.has("NX") && flags.size > 1)
      return err("ERR NX and XX, GT or LT options at the same time are not compatible")
    if (flags.has("GT") && flags.has("LT"))
      return err("ERR GT and LT options at the same time are not compatible")
    const amount = parseI64(args[1] ?? utf8(""))
    if (amount === null) return notInteger()
    const database = this.database(session.db)
    const now = database.now()
    const millis = command.startsWith("p") ? amount : amount * 1000n
    const absolute = command.endsWith("at") ? millis : BigInt(Math.trunc(now)) + millis
    if (millis < -I64_MAX || absolute > I64_MAX) return invalidExpire(command)
    const key = text(args[0])
    if (!database.has(key)) return int(0)
    // A key without a TTL counts as one that never ends.
    const current = database.expiry(key)
    const at = Number(absolute)
    if (flags.has("NX") && current !== null) return int(0)
    if (flags.has("XX") && current === null) return int(0)
    if (flags.has("GT") && (current === null || at <= current)) return int(0)
    if (flags.has("LT") && current !== null && at >= current) return int(0)
    if (at <= now) database.delete(key)
    else database.setExpiry(key, at)
    return int(1)
  }

  private cmdTtl(session: Session, command: string, args: Uint8Array[]): Reply {
    const pttl = this.database(session.db).pttl(text(args[0]))
    if (pttl < 0) return int(pttl)
    // Redis rounds TTL to the nearest second (half up) rather than truncating.
    return int(command === "pttl" ? pttl : Math.floor((pttl + 500) / 1000))
  }

  private cmdPersist(session: Session, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    const key = text(args[0])
    if (database.pttl(key) < 0) return int(0)
    database.setExpiry(key, null)
    return int(1)
  }

  private stringAt(database: Database, key: string): Uint8Array | Reply | null {
    const value = database.get(key)
    if (!value) return null
    if (value.kind !== "string") return wrongType()
    return value.bytes
  }

  private cmdGet(session: Session, args: Uint8Array[]): Reply {
    const value = this.stringAt(this.database(session.db), text(args[0]))
    if (value instanceof Uint8Array) return { t: "bulk", v: value }
    if (value === null) return nil()
    return value
  }

  /**
   * SET and its aliases. `command` names the caller in the expire-time error, as Redis does.
   * Options are parsed first and the expiry is validated after, like Redis, so a bad
   * expiry is rejected before NX/XX are considered and leaves any existing value alone.
   */
  private cmdSet(session: Session, args: Uint8Array[], command = "set"): Reply {
    const key = text(args[0])
    const value = args[1] ?? utf8("")
    let nx = false
    let xx = false
    let get = false
    let mode: "ex" | "px" | "exat" | "pxat" | "keep" | null = null
    let rawAmount: Uint8Array | undefined
    for (let i = 2; i < args.length; i++) {
      const option = upper(args[i])
      if (option === "NX") {
        if (xx) return syntaxError()
        nx = true
      } else if (option === "XX") {
        if (nx) return syntaxError()
        xx = true
      } else if (option === "GET") get = true
      else if (option === "KEEPTTL") {
        if (mode !== null && mode !== "keep") return syntaxError()
        mode = "keep"
      } else if (option === "EX" || option === "PX" || option === "EXAT" || option === "PXAT") {
        const next = option.toLowerCase() as "ex" | "px" | "exat" | "pxat"
        // Redis lets the same expiry option repeat (the last value wins) but not mix.
        if ((mode !== null && mode !== next) || i + 1 >= args.length) return syntaxError()
        mode = next
        rawAmount = args[++i]
      } else return syntaxError()
    }
    const database = this.database(session.db)
    let expireAt: bigint | null = null
    // Like Redis, a bad expiry is a runtime error: inside MULTI it surfaces from EXEC.
    if (mode !== null && mode !== "keep") {
      const amount = rawAmount ? parseI64(rawAmount) : null
      if (amount === null) return notInteger()
      const seconds = mode === "ex" || mode === "exat"
      // Redis rejects zero, negative and seconds values whose millisecond form overflows.
      if (amount <= 0n || (seconds && amount > I64_MAX / 1000n)) return invalidExpire(command)
      const millis = seconds ? amount * 1000n : amount
      expireAt = mode === "ex" || mode === "px" ? BigInt(database.now()) + millis : millis
      // Redis 8 lets now + millis wrap past 2^63 and the key stays alive, with a PTTL of about
      // `millis`; the double-precision expiry here behaves the same (no wrap, so no past deadline).
    }
    const existing = database.get(key)
    if (get && existing && existing.kind !== "string") return wrongType()
    const previous =
      existing?.kind === "string" ? ({ t: "bulk", v: existing.bytes } as Reply) : nil()
    if ((nx && existing) || (xx && !existing)) return get ? previous : nil()
    const kept = mode === "keep" ? database.expiry(key) : null
    database.put(key, { kind: "string", bytes: value })
    if (expireAt !== null) database.setExpiry(key, Number(expireAt))
    else database.setExpiry(key, kept)
    return get ? previous : ok()
  }

  private cmdSetnx(session: Session, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    const key = text(args[0])
    if (database.has(key)) return int(0)
    database.put(key, { kind: "string", bytes: args[1] ?? utf8("") })
    database.setExpiry(key, null)
    return int(1)
  }

  private cmdMget(session: Session, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    return arr(
      args.map((arg) => {
        const value = database.get(text(arg))
        return bulk(value?.kind === "string" ? value.bytes : null)
      }),
    )
  }

  private cmdMset(session: Session, args: Uint8Array[]): Reply {
    if (args.length < 2 || args.length % 2 !== 0) return arityError("mset")
    for (let i = 0; i < args.length; i += 2) {
      const result = this.cmdSet(session, [args[i] ?? utf8(""), args[i + 1] ?? utf8("")])
      if (result.t === "error") return result
    }
    return ok()
  }

  private cmdAppend(session: Session, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    const key = text(args[0])
    const extra = args[1] ?? utf8("")
    const current = this.stringAt(database, key)
    if (current && !(current instanceof Uint8Array)) return current
    const bytes = current instanceof Uint8Array ? concatBytes(current, extra) : extra
    database.put(key, { kind: "string", bytes })
    return int(bytes.length)
  }

  private cmdStrlen(session: Session, args: Uint8Array[]): Reply {
    const value = this.stringAt(this.database(session.db), text(args[0]))
    if (value instanceof Uint8Array) return int(value.length)
    if (value === null) return int(0)
    return value
  }

  private cmdGetRange(session: Session, args: Uint8Array[]): Reply {
    const range = parseRange(args[1], args[2])
    if (!range) return notInteger()
    const value = this.stringAt(this.database(session.db), text(args[0]))
    if (value && !(value instanceof Uint8Array)) return value
    const bytes = value instanceof Uint8Array ? value : utf8("")
    if (range.start < 0 && range.end < 0 && range.start > range.end) return bulk("")
    // Unlike a list's, a range that ends before the value begins still holds the first byte.
    const [start, end] = clampRange(range, bytes.length)
    return bulk(bytes.slice(start, Math.max(0, end) + 1))
  }

  private cmdSetRange(session: Session, args: Uint8Array[]): Reply {
    const offset = parseI64(args[1] ?? utf8(""))
    if (offset === null) return notInteger()
    if (offset < 0n) return err("ERR offset is out of range")
    const database = this.database(session.db)
    const key = text(args[0])
    const current = this.stringAt(database, key)
    if (current && !(current instanceof Uint8Array)) return current
    const patch = args[2] ?? utf8("")
    const base = current instanceof Uint8Array ? current : new Uint8Array()
    if (patch.length === 0) return int(base.length)
    if (Number(offset) + patch.length > MAX_STRING)
      return err("ERR string exceeds maximum allowed size (proto-max-bulk-len)")
    const next = new Uint8Array(Math.max(base.length, Number(offset) + patch.length))
    next.set(base)
    next.set(patch, Number(offset))
    database.put(key, { kind: "string", bytes: next })
    return int(next.length)
  }

  private cmdIncr(session: Session, args: Uint8Array[], delta: bigint): Reply {
    return this.addInteger(session, text(args[0]), delta)
  }

  private cmdIncrBy(session: Session, command: string, args: Uint8Array[]): Reply {
    const delta = parseI64(args[1] ?? utf8(""))
    if (delta === null) return notInteger()
    if (command === "incrby") return this.addInteger(session, text(args[0]), delta)
    if (-delta > I64_MAX) return err("ERR decrement would overflow")
    return this.addInteger(session, text(args[0]), -delta)
  }

  private addInteger(session: Session, key: string, delta: bigint): Reply {
    const database = this.database(session.db)
    const current = this.stringAt(database, key)
    if (current && !(current instanceof Uint8Array)) return current
    let value = 0n
    if (current instanceof Uint8Array) {
      const parsed = parseI64(current)
      if (parsed === null) return notInteger()
      value = parsed
    }
    const next = value + delta
    if (next > I64_MAX || next < -I64_MAX - 1n) return overflow()
    database.put(key, { kind: "string", bytes: utf8(next.toString()) })
    return int(intReply(next))
  }

  private cmdIncrByFloat(session: Session, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    const key = text(args[0])
    const current = this.stringAt(database, key)
    if (current && !(current instanceof Uint8Array)) return current
    const base = current instanceof Uint8Array ? parseDecimal(current) : 0n
    const delta = parseDecimal(args[1])
    if (base !== null && isInfinite(args[1]))
      return err("ERR increment would produce NaN or Infinity")
    if (base === null || delta === null) return notFloat()
    const next = decimalText(base + delta)
    database.put(key, { kind: "string", bytes: utf8(next) })
    return bulk(next)
  }

  private cmdGetDel(session: Session, args: Uint8Array[]): Reply {
    const got = this.cmdGet(session, args)
    if (got.t === "error" || got.t !== "bulk" || got.v === null) return got
    this.database(session.db).delete(text(args[0]))
    return got
  }

  private cmdGetEx(session: Session, args: Uint8Array[]): Reply {
    const option = upper(args[1])
    const command = { EX: "expire", PX: "pexpire", EXAT: "expireat", PXAT: "pexpireat" }[option]
    if (args.length > 1 && args.length !== (command ? 3 : option === "PERSIST" ? 2 : 0))
      return syntaxError()
    const got = this.cmdGet(session, args.slice(0, 1))
    if (got.t !== "bulk" || got.v === null || args.length === 1) return got
    if (!command) {
      this.cmdPersist(session, args)
      return got
    }
    const amount = parseI64(args[2] ?? utf8(""))
    if (amount === null) return notInteger()
    if (amount <= 0n) return invalidExpire("getex")
    const result = this.cmdExpire(session, command, [args[0] ?? utf8(""), args[2] ?? utf8("")])
    return result.t === "error" ? invalidExpire("getex") : got
  }

  private requireHash(
    database: Database,
    key: string,
    create: boolean,
  ): Extract<Value, { kind: "hash" }> | Reply | null {
    const value = database.get(key)
    if (!value) {
      if (!create) return null
      const created: Extract<Value, { kind: "hash" }> = { kind: "hash", fields: new Map() }
      database.put(key, created)
      return created
    }
    if (value.kind !== "hash") return wrongType()
    return value
  }

  private cmdHash(session: Session, command: string, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    const key = text(args[0])
    if (command === "hset" || command === "hmset" || command === "hsetnx") {
      if (args.length < 3 || (args.length - 1) % 2 !== 0) return arityError(command)
      const hash = this.requireHash(database, key, false)
      if (hash && !(hash instanceof Object && "fields" in hash) && hash !== null)
        return hash as Reply
      const target = this.requireHash(database, key, true)
      if (!target || !("fields" in target)) return target ?? wrongType()
      let added = 0
      for (let i = 1; i < args.length; i += 2) {
        const field = memberKey(args[i] ?? utf8(""))
        const value = args[i + 1] ?? utf8("")
        if (command === "hsetnx" && target.fields.has(field)) continue
        if (!target.fields.has(field)) added++
        target.fields.set(field, value)
        target.fieldExpires?.delete(field)
      }
      if (command !== "hsetnx" || added > 0) database.put(key, target)
      return command === "hmset" ? ok() : int(added)
    }
    if (command === "hget") {
      const hash = this.requireHash(database, key, false)
      if (hash === null) return nil()
      if (!("fields" in hash)) return hash
      const value = hash.fields.get(memberKey(args[1] ?? utf8("")))
      return value ? { t: "bulk", v: value } : nil()
    }
    if (command === "hdel") {
      const hash = this.requireHash(database, key, false)
      if (hash === null) return int(0)
      if (!("fields" in hash)) return hash
      let removed = 0
      for (let i = 1; i < args.length; i++) {
        const field = memberKey(args[i] ?? utf8(""))
        hash.fieldExpires?.delete(field)
        if (hash.fields.delete(field)) removed++
      }
      if (removed > 0) database.shrunk(key)
      return int(removed)
    }
    if (command === "hexists") {
      const hash = this.requireHash(database, key, false)
      if (hash === null) return int(0)
      if (!("fields" in hash)) return hash
      return int(hash.fields.has(memberKey(args[1] ?? utf8(""))) ? 1 : 0)
    }
    if (command === "hlen") {
      const hash = this.requireHash(database, key, false)
      if (hash === null) return int(0)
      if (!("fields" in hash)) return hash
      return int(hash.fields.size)
    }
    if (command === "hstrlen") {
      const hash = this.requireHash(database, key, false)
      if (hash === null) return int(0)
      if (!("fields" in hash)) return hash
      return int(hash.fields.get(memberKey(args[1] ?? utf8("")))?.length ?? 0)
    }
    if (command === "hkeys" || command === "hvals" || command === "hgetall") {
      const hash = this.requireHash(database, key, false)
      // RESP3 answers HGETALL with a map (empty for a missing key); RESP2 and scripts get pairs.
      const asMap = command === "hgetall" && this.proto(session) === 3
      if (hash === null) return asMap ? map([]) : arr([])
      if (!("fields" in hash)) return hash
      if (asMap)
        return map(
          [...hash.fields].map(([field, value]) => [
            { t: "bulk", v: fromLatin1(field) },
            { t: "bulk", v: value },
          ]),
        )
      const items: Reply[] = []
      for (const [field, value] of hash.fields) {
        if (command !== "hvals") items.push({ t: "bulk", v: fromLatin1(field) })
        if (command !== "hkeys") items.push({ t: "bulk", v: value })
      }
      return arr(items)
    }
    if (command === "hmget") {
      const hash = this.requireHash(database, key, false)
      if (hash && !("fields" in hash)) return hash
      return arr(
        args.slice(1).map((field) => {
          const value = hash && "fields" in hash ? hash.fields.get(memberKey(field)) : undefined
          return value ? { t: "bulk" as const, v: value } : nil()
        }),
      )
    }
    if (command === "hincrby" || command === "hincrbyfloat") {
      const whole = command === "hincrby"
      const delta = whole ? parseI64(args[2] ?? utf8("")) : parseDecimal(args[2])
      if (!whole && isInfinite(args[2])) return err("ERR value is NaN or Infinity")
      if (delta === null) return whole ? notInteger() : notFloat()
      const hash = this.requireHash(database, key, false)
      if (hash && !("fields" in hash)) return hash
      const field = memberKey(args[1] ?? utf8(""))
      const current = hash && "fields" in hash ? hash.fields.get(field) : undefined
      if (whole) {
        const base = current ? parseI64(current) : 0n
        if (base === null) return err("ERR hash value is not an integer")
        if (base + delta > I64_MAX || base + delta < -I64_MAX - 1n) return overflow()
        const target = this.requireHash(database, key, true)
        if (!target || !("fields" in target)) return target ?? wrongType()
        const next = base + delta
        target.fields.set(field, utf8(next.toString()))
        database.put(key, target)
        return int(intReply(next))
      }
      const base = current ? parseDecimal(current) : 0n
      if (base === null) return err("ERR hash value is not a float")
      const target = this.requireHash(database, key, true)
      if (!target || !("fields" in target)) return target ?? wrongType()
      const next = decimalText(base + delta)
      target.fields.set(field, utf8(next))
      database.put(key, target)
      return bulk(next)
    }
    return unknownCommand(command, args)
  }

  private requireList(
    database: Database,
    key: string,
    create: boolean,
  ): Extract<Value, { kind: "list" }> | Reply | null {
    const value = database.get(key)
    if (!value) {
      if (!create) return null
      const created: Extract<Value, { kind: "list" }> = { kind: "list", items: [] }
      database.put(key, created)
      return created
    }
    if (value.kind !== "list") return wrongType()
    return value
  }

  private cmdList(session: Session, command: string, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    const key = text(args[0])
    if (command === "lpos") {
      let rank = 1
      let count: number | undefined
      let maxlen = 0
      for (let i = 2; i < args.length; i += 2) {
        const option = upper(args[i])
        if (!["RANK", "COUNT", "MAXLEN"].includes(option) || i + 1 >= args.length)
          return syntaxError()
        const value = parseI64(args[i + 1] ?? utf8(""))
        if (value === null) return notInteger()
        if (option === "RANK") {
          rank = Number(value)
          if (rank === 0)
            return err(
              "ERR RANK can't be zero: use 1 to start from the first match, 2 from the second ... or use negative to start from the end of the list",
            )
        } else if (option === "COUNT") {
          count = Number(value)
          if (count < 0) return err("ERR COUNT can't be negative")
        } else {
          maxlen = Number(value)
          if (maxlen < 0) return err("ERR MAXLEN can't be negative")
        }
      }
      const list = this.requireList(database, key, false)
      if (list === null) return count === undefined ? nil() : arr([])
      if (!("items" in list)) return list
      const target = args[1] ?? utf8("")
      const positions: number[] = []
      let matches = 0
      const length = maxlen === 0 ? list.items.length : Math.min(maxlen, list.items.length)
      for (let i = 0; i < length; i++) {
        const index = rank < 0 ? list.items.length - i - 1 : i
        const item = list.items[index]
        if (!item || !eqBytes(item, target)) continue
        if (++matches < Math.abs(rank)) continue
        positions.push(index)
        if (count === undefined || (count > 0 && positions.length >= count)) break
      }
      return count === undefined
        ? positions[0] === undefined
          ? nil()
          : int(positions[0])
        : arr(positions.map(int))
    }
    if (
      command === "lpush" ||
      command === "rpush" ||
      command === "lpushx" ||
      command === "rpushx"
    ) {
      const existing = this.requireList(database, key, false)
      if (existing && !("items" in existing)) return existing
      if (command.endsWith("x") && existing === null) return int(0)
      const list = this.requireList(database, key, true)
      if (!list || !("items" in list)) return list ?? wrongType()
      const items = args.slice(1)
      if (command.startsWith("l")) for (const item of items) list.items.unshift(item)
      else for (const item of items) list.items.push(item)
      database.put(key, list)
      const length = list.items.length
      this.wake(session.db, key)
      return int(length)
    }
    if (command === "lpop" || command === "rpop") {
      if (args.length > 2) return arityError(command)
      const count = args.length === 2 ? parseI64(args[1] ?? utf8("")) : null
      if (args.length === 2 && (count === null || count < 0n)) return mustBePositive()
      const list = this.requireList(database, key, false)
      if (list === null) return args.length === 2 ? nilArray() : nil()
      if (!("items" in list)) return list
      if (count === 0n) return arr([])
      const take = count === null ? 1 : Number(count)
      const popped: Uint8Array[] = []
      for (let i = 0; i < take && list.items.length > 0; i++) {
        const item = command === "lpop" ? list.items.shift() : list.items.pop()
        if (item) popped.push(item)
      }
      database.shrunk(key)
      if (count === null) return popped[0] ? { t: "bulk", v: popped[0] } : nil()
      return arr(popped.map((item) => ({ t: "bulk" as const, v: item })))
    }
    if (command === "llen") {
      const list = this.requireList(database, key, false)
      if (list === null) return int(0)
      if (!("items" in list)) return list
      return int(list.items.length)
    }
    if (command === "lrange") {
      const range = parseRange(args[1], args[2])
      if (!range) return notInteger()
      const list = this.requireList(database, key, false)
      if (list === null) return arr([])
      if (!("items" in list)) return list
      const [start, end] = clampRange(range, list.items.length)
      if (start > end) return arr([])
      return arr(list.items.slice(start, end + 1).map((item) => ({ t: "bulk" as const, v: item })))
    }
    if (command === "lindex") {
      const list = this.requireList(database, key, false)
      if (list === null) return nil()
      if (!("items" in list)) return list
      const index = parseI64(args[1] ?? utf8(""))
      if (index === null) return notInteger()
      return bulk(list.items.at(Number(index)) ?? null)
    }
    if (command === "lset") {
      const list = this.requireList(database, key, false)
      if (list === null) return err("ERR no such key")
      if (!("items" in list)) return list
      const index = parseI64(args[1] ?? utf8(""))
      if (index === null) return notInteger()
      const at = Number(index) + (index < 0n ? list.items.length : 0)
      if (list.items[at] === undefined) return err("ERR index out of range")
      list.items[at] = args[2] ?? utf8("")
      database.put(key, list)
      return ok()
    }
    if (command === "lrem") {
      const count = parseI64(args[1] ?? utf8(""))
      if (count === null) return notInteger()
      const list = this.requireList(database, key, false)
      if (list === null) return int(0)
      if (!("items" in list)) return list
      const removed = removeItems(list, args[2] ?? utf8(""), Number(count))
      if (removed === 0) return int(0)
      database.shrunk(key)
      return int(removed)
    }
    if (command === "ltrim") {
      const range = parseRange(args[1], args[2])
      if (!range) return notInteger()
      const list = this.requireList(database, key, false)
      if (list === null) return ok()
      if (!("items" in list)) return list
      const [start, end] = clampRange(range, list.items.length)
      list.items = start > end ? [] : list.items.slice(start, end + 1)
      database.shrunk(key)
      return ok()
    }
    if (command === "linsert") {
      const where = upper(args[1])
      if (where !== "BEFORE" && where !== "AFTER") return syntaxError()
      const list = this.requireList(database, key, false)
      if (list === null) return int(0)
      if (!("items" in list)) return list
      const pivot = args[2] ?? utf8("")
      const at = list.items.findIndex((item) => eqBytes(item, pivot))
      if (at < 0) return int(-1)
      list.items.splice(where === "BEFORE" ? at : at + 1, 0, args[3] ?? utf8(""))
      database.put(key, list)
      this.wake(session.db, key)
      return int(list.items.length)
    }
    return unknownCommand(command, args)
  }

  private cmdBlockingList(
    session: Session,
    args: Uint8Array[],
    side: "left" | "right",
  ): Reply | Promise<Reply> {
    const timeout = parseTimeout(args[args.length - 1])
    if (typeof timeout !== "number") return timeout
    const keys = args.slice(0, -1).map((arg) => text(arg))
    const immediate = this.takeList(session.db, keys, side)
    if (immediate) return immediate
    if (session.inExec || this.scriptDepth > 0) return nilArray()
    return this.block({
      kind: "list",
      keys,
      db: session.db,
      side,
      ...(timeout > 0 ? { deadline: this.clock.now() + timeout * 1000 } : {}),
      session,
    })
  }

  private takeList(dbIndex: number, keys: string[], side: "left" | "right"): Reply | null {
    if (this.consumersPaused) return null
    const database = this.database(dbIndex)
    for (const key of keys) {
      const value = database.get(key)
      if (!value) continue
      if (value.kind !== "list") return wrongType()
      const item = side === "left" ? value.items.shift() : value.items.pop()
      if (!item) continue
      database.shrunk(key)
      return arr([bulk(key), { t: "bulk", v: item }])
    }
    return null
  }

  private requireSet(database: Database, key: string, create: boolean) {
    const value = database.get(key)
    if (!value) {
      if (!create) return null
      const created: Extract<Value, { kind: "set" }> = { kind: "set", members: new Map() }
      database.put(key, created)
      return created
    }
    if (value.kind !== "set") return wrongType()
    return value
  }

  private cmdSetFamily(session: Session, command: string, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    const key = text(args[0])
    if (command === "sadd" || command === "srem") {
      const existing = this.requireSet(database, key, false)
      if (existing && !("members" in existing)) return existing
      if (command === "srem" && existing === null) return int(0)
      const set = this.requireSet(database, key, command === "sadd")
      if (!set || !("members" in set)) return set ?? int(0)
      let changed = 0
      for (const arg of args.slice(1)) {
        const member = memberKey(arg)
        if (command === "sadd" && !set.members.has(member)) {
          set.members.set(member, arg)
          changed++
        }
        if (command === "srem" && set.members.delete(member)) changed++
      }
      if (changed > 0) database.shrunk(key)
      return int(changed)
    }
    if (command === "sismember") {
      const set = this.requireSet(database, key, false)
      if (set === null) return int(0)
      if (!("members" in set)) return set
      return int(set.members.has(memberKey(args[1] ?? utf8(""))) ? 1 : 0)
    }
    if (command === "smismember") {
      const set = this.requireSet(database, key, false)
      if (set && !("members" in set)) return set
      return arr(
        args
          .slice(1)
          .map((arg) => int(set && "members" in set && set.members.has(memberKey(arg)) ? 1 : 0)),
      )
    }
    if (command === "smembers" || command === "scard") {
      const set = this.requireSet(database, key, false)
      if (set === null) return command === "scard" ? int(0) : arr([])
      if (!("members" in set)) return set
      if (command === "scard") return int(set.members.size)
      const members = [...set.members.values()].sort((a, b) => cmpBytes(a, b))
      return arr(members.map((member) => ({ t: "bulk" as const, v: member })))
    }
    if (command === "spop" || command === "srandmember") {
      if (args.length > 2) return syntaxError()
      const count = args.length === 2 ? parseI64(args[1] ?? utf8("")) : null
      if (args.length === 2 && command === "spop" && (count === null || count < 0n))
        return mustBePositive()
      if (args.length === 2 && count === null) return notInteger()
      const set = this.requireSet(database, key, false)
      if (set === null) return args.length === 2 ? arr([]) : nil()
      if (!("members" in set)) return set
      const drop = (members: Uint8Array[]) => {
        if (command === "srandmember") return
        for (const member of members) set.members.delete(memberKey(member))
        if (members.length > 0) database.shrunk(key)
      }
      if (count === null) {
        const member = nth(set.members.values(), Math.floor(this.random() * set.members.size))
        if (member) drop([member])
        return bulk(member ?? null)
      }
      const picked = this.pick([...set.members.values()], Number(count))
      drop(picked)
      return arr(picked.map((member) => bulk(member)))
    }
    if (command === "sintercard") return this.cmdSintercard(database, args)
    if (
      command === "sinter" ||
      command === "sunion" ||
      command === "sdiff" ||
      command === "sinterstore" ||
      command === "sunionstore" ||
      command === "sdiffstore"
    ) {
      const stored = command.endsWith("store")
      const sets = []
      for (const arg of stored ? args.slice(1) : args) {
        const set = this.requireSet(database, text(arg), false)
        if (set && !("members" in set)) return set
        sets.push(set && "members" in set ? set : null)
      }
      const [first, ...rest] = sets
      let members = new Map(first?.members ?? [])
      if (command.startsWith("sinter")) {
        for (const set of rest) {
          members = new Map([...members].filter(([member]) => set?.members.has(member)))
        }
      } else if (command.startsWith("sunion")) {
        for (const set of rest)
          for (const [member, bytes] of set?.members ?? []) members.set(member, bytes)
      } else {
        for (const set of rest)
          for (const member of set?.members.keys() ?? []) members.delete(member)
      }
      if (stored) {
        database.delete(key)
        if (members.size === 0) return int(0)
        database.put(key, { kind: "set", members })
        return int(members.size)
      }
      const ordered = [...members.values()].sort((a, b) => cmpBytes(a, b))
      return arr(ordered.map((member) => ({ t: "bulk" as const, v: member })))
    }
    if (command === "smove") {
      const source = this.requireSet(database, key, false)
      if (!source) return int(0)
      if (!("members" in source)) return source
      const destKey = text(args[1])
      const dest = this.requireSet(database, destKey, false)
      if (dest && !("members" in dest)) return dest
      const member = memberKey(args[2] ?? utf8(""))
      const bytes = source.members.get(member)
      if (!bytes) return int(0)
      if (key === destKey) return int(1)
      source.members.delete(member)
      database.shrunk(key)
      const target = this.requireSet(database, destKey, true)
      if (!target || !("members" in target)) return target ?? wrongType()
      target.members.set(member, bytes)
      database.put(destKey, target)
      return int(1)
    }
    return unknownCommand(command, args)
  }

  /** `count` different members, or, below zero, `-count` that may repeat. */
  private pick(members: Uint8Array[], count: number): Uint8Array[] {
    const picked: Uint8Array[] = []
    const times = count < 0 ? -count : Math.min(count, members.length)
    for (let i = 0; i < times; i++) {
      const index = Math.floor(this.random() * members.length)
      const member = count < 0 ? members[index] : members.splice(index, 1)[0]
      if (member) picked.push(member)
    }
    return picked
  }

  private cmdSintercard(database: Database, args: Uint8Array[]): Reply {
    const numkeys = parseI64(args[0] ?? utf8(""))
    if (numkeys === null || numkeys < 1n) return err("ERR numkeys should be greater than 0")
    if (numkeys > BigInt(args.length - 1))
      return err("ERR Number of keys can't be greater than number of args")
    const count = Number(numkeys)
    let limit = 0n
    for (let i = 1 + count; i < args.length; i++) {
      if (upper(args[i]) !== "LIMIT" || i + 1 >= args.length) return syntaxError()
      const parsed = parseI64(args[++i] ?? utf8(""))
      if (parsed === null || parsed < 0n) return err("ERR LIMIT can't be negative")
      limit = parsed
    }
    const sets = []
    for (const arg of args.slice(1, 1 + count)) {
      const set = this.requireSet(database, text(arg), false)
      if (set && !("members" in set)) return set
      sets.push(set && "members" in set ? set : null)
    }
    const [first, ...rest] = sets
    let found = 0
    for (const member of first?.members.keys() ?? []) {
      if (!rest.every((set) => set?.members.has(member))) continue
      found++
      if (limit > 0n && BigInt(found) >= limit) break
    }
    return int(found)
  }

  private requireZset(database: Database, key: string, create: boolean) {
    const value = database.get(key)
    if (!value) {
      if (!create) return null
      const created: Zset = { kind: "zset", members: new Map() }
      database.put(key, created)
      return created
    }
    if (value.kind !== "zset") return wrongType()
    return value
  }

  private cmdZset(session: Session, command: string, args: Uint8Array[]): Reply {
    const database = this.database(session.db)
    const key = text(args[0])
    if (command === "zadd") return this.cmdZadd(session, args)
    if (command === "zrem") {
      const zset = this.requireZset(database, key, false)
      if (zset === null) return int(0)
      if (!("members" in zset)) return zset
      let removed = 0
      for (const arg of args.slice(1)) if (removeMember(zset, arg)) removed++
      if (removed > 0) database.shrunk(key)
      return int(removed)
    }
    if (command === "zcard") {
      const zset = this.requireZset(database, key, false)
      if (zset === null) return int(0)
      if (!("members" in zset)) return zset
      return int(zset.members.size)
    }
    if (command === "zscore" || command === "zmscore") {
      const zset = this.requireZset(database, key, false)
      if (zset && !("members" in zset)) return zset
      const scores = args.slice(1).map((arg) => {
        const member = zset && "members" in zset ? zset.members.get(memberKey(arg)) : undefined
        return member ? scoreReply(member.score, this.proto(session)) : nil()
      })
      return command === "zscore" ? (scores[0] ?? nil()) : arr(scores)
    }
    if (command === "zincrby") {
      const [, delta = utf8(""), member = utf8("")] = args
      return this.cmdZadd(session, [args[0] ?? utf8(""), utf8("INCR"), delta, member])
    }
    if (command === "zrank" || command === "zrevrank") {
      if (args.length !== 2 && args.length !== 3) return arityError(command)
      const withScore = args.length === 3
      if (withScore && upper(args[2]) !== "WITHSCORE") return syntaxError()
      const zset = this.requireZset(database, key, false)
      if (zset === null) return withScore ? nilArray() : nil()
      if (!("members" in zset)) return zset
      const item = zset.members.get(memberKey(args[1] ?? utf8("")))
      if (!item) return withScore ? nilArray() : nil()
      const at = rankOf(zset, item)
      const rank = int(command === "zrevrank" ? zset.members.size - 1 - at : at)
      return withScore ? arr([rank, scoreReply(item.score, this.proto(session))]) : rank
    }
    if (command === "zcount") {
      const min = parseScoreBound(text(args[1]))
      const max = parseScoreBound(text(args[2]))
      if (!min || !max) return notScoreRange()
      const zset = this.requireZset(database, key, false)
      if (zset === null) return int(0)
      if (!("members" in zset)) return zset
      const [from, to] = scoreRange(ordered(zset), min, max)
      return int(to - from)
    }
    if (command === "zpopmin" || command === "zpopmax") {
      if (args.length > 2) return syntaxError()
      const count = args.length === 2 ? parseI64(args[1] ?? utf8("")) : 1n
      if (count === null || count < 0n) return mustBePositive()
      const zset = this.requireZset(database, key, false)
      if (zset === null) return arr([])
      if (!("members" in zset)) return zset
      const members = ordered(zset)
      const picked =
        command === "zpopmax"
          ? members.slice(Math.max(0, members.length - Number(count))).reverse()
          : members.slice(0, Number(count))
      for (const { member } of picked) removeMember(zset, member)
      if (picked.length > 0) database.shrunk(key)
      const proto = this.proto(session)
      // Without COUNT a pop is one flat pair even in RESP3; with COUNT, RESP3 nests the pairs.
      if (args.length === 1) {
        const item = picked[0]
        return item ? arr([{ t: "bulk", v: item.member }, scoreReply(item.score, proto)]) : arr([])
      }
      return scoredReply(picked, true, proto)
    }
    if (command === "zremrangebyscore" || command === "zremrangebyrank") {
      const byRank = command === "zremrangebyrank"
      const ranks = parseRange(args[1], args[2])
      const min = parseScoreBound(text(args[1]))
      const max = parseScoreBound(text(args[2]))
      if (byRank && !ranks) return notInteger()
      if (!byRank && (!min || !max)) return notScoreRange()
      const zset = this.requireZset(database, key, false)
      if (zset === null) return int(0)
      if (!("members" in zset)) return zset
      const members = ordered(zset)
      let [from, to] = [0, 0]
      if (!byRank && min && max) [from, to] = scoreRange(members, min, max)
      else if (ranks) {
        const [first, last] = clampRange(ranks, members.length)
        ;[from, to] = [first, Math.max(first, last + 1)]
      }
      const doomed = members.slice(from, to)
      for (const { member } of doomed) removeMember(zset, member)
      if (doomed.length > 0) database.shrunk(key)
      return int(doomed.length)
    }
    return unknownCommand(command, args)
  }

  private cmdZadd(session: Session, args: Uint8Array[]): Reply {
    let index = 1
    let nx = false
    let xx = false
    let gt = false
    let lt = false
    let ch = false
    let incr = false
    while (index < args.length) {
      const option = upper(args[index])
      if (!["NX", "XX", "GT", "LT", "CH", "INCR"].includes(option)) break
      if (option === "NX") nx = true
      if (option === "XX") xx = true
      if (option === "GT") gt = true
      if (option === "LT") lt = true
      if (option === "CH") ch = true
      if (option === "INCR") incr = true
      index++
    }
    if ((args.length - index) % 2 !== 0 || index >= args.length) return syntaxError()
    if (nx && xx) return err("ERR XX and NX options at the same time are not compatible")
    if ((gt && nx) || (lt && nx) || (gt && lt))
      return err("ERR GT, LT, and/or NX options at the same time are not compatible")
    if (incr && args.length - index !== 2)
      return err("ERR INCR option supports a single increment-element pair")
    for (let i = index; i < args.length; i += 2) if (parseScore(args[i]) === null) return notFloat()
    const database = this.database(session.db)
    const key = text(args[0])
    const existing = this.requireZset(database, key, false)
    if (existing && !("members" in existing)) return existing
    const zset: Zset = existing ?? { kind: "zset", members: new Map() }
    let added = 0
    let updatedScore = 0
    let incremented: number | null = null
    for (let i = index; i < args.length; i += 2) {
      const score = parseScore(args[i]) ?? 0
      const member = args[i + 1] ?? utf8("")
      const current = zset.members.get(memberKey(member))
      if (nx && current) continue
      if (xx && !current) continue
      const next = incr ? (current?.score ?? 0) + score : score
      if (Number.isNaN(next)) return err("ERR resulting score is not a number (NaN)")
      if (gt && current && next <= current.score) continue
      if (lt && current && next >= current.score) continue
      if (incr) incremented = next
      if (!current) added++
      else if (current.score !== next) updatedScore++
      else continue
      setMember(zset, member, next)
    }
    // Like Redis, an unchanged sorted set is not written (no WATCH bump, no keyspace event).
    if (added + updatedScore > 0) {
      database.put(key, zset)
      this.wake(session.db, key)
    }
    if (incr) return incremented === null ? nil() : scoreReply(incremented, this.proto(session))
    return int(ch ? added + updatedScore : added)
  }

  /** Replies are RESP2 inside a script (Redis's default `redis.setresp(2)`), else the connection's. */
  private proto(session: Session): 2 | 3 {
    return this.scriptDepth > 0 ? 2 : session.protocol
  }

  private zsetContext(session: Session): ZsetContext {
    return {
      database: this.database(session.db),
      proto: this.proto(session),
      random: () => this.random(),
      wake: (key) => this.wake(session.db, key),
    }
  }

  private cmdBlockingZset(
    session: Session,
    args: Uint8Array[],
    max: boolean,
  ): Reply | Promise<Reply> {
    const timeout = parseTimeout(args[args.length - 1])
    if (typeof timeout !== "number") return timeout
    const keys = args.slice(0, -1).map((arg) => text(arg))
    const immediate = this.takeZset(session.db, keys, max, this.proto(session))
    if (immediate) return immediate
    if (session.inExec || this.scriptDepth > 0) return nilArray()
    return this.block({
      kind: "zset",
      keys,
      db: session.db,
      side: "left",
      max,
      ...(timeout > 0 ? { deadline: this.clock.now() + timeout * 1000 } : {}),
      session,
    })
  }

  private takeZset(dbIndex: number, keys: string[], max: boolean, proto: 2 | 3): Reply | null {
    if (this.consumersPaused) return null
    const database = this.database(dbIndex)
    for (const key of keys) {
      const value = database.get(key)
      if (!value) continue
      if (value.kind !== "zset") return wrongType()
      const members = ordered(value)
      const member = max ? members.at(-1) : members[0]
      if (!member) continue
      removeMember(value, member.member)
      database.shrunk(key)
      return arr([bulk(key), { t: "bulk", v: member.member }, scoreReply(member.score, proto)])
    }
    return null
  }

  private streamContext(session: Session): StreamContext {
    return {
      database: this.database(session.db),
      now: Math.trunc(this.clock.now()),
      proto: this.proto(session),
      scripted: this.scriptDepth > 0,
      wake: (key) => this.wake(session.db, key),
    }
  }

  private cmdXread(
    session: Session,
    command: "xread" | "xreadgroup",
    args: Uint8Array[],
  ): Reply | Promise<Reply> {
    const context = this.streamContext(session)
    const read = parseRead(context, command, args)
    if ("t" in read) return read
    // A paused consumer that would wait is given nothing, not even what is there.
    const paused = this.consumersPaused && read.block !== null
    const reply = paused ? null : serveRead(context, read)
    if (reply) return reply
    if (read.block === null || session.inExec) return nilArray()
    return this.block({
      kind: "stream",
      keys: read.keys,
      db: session.db,
      side: "left",
      read,
      ...(read.block > 0 ? { deadline: this.clock.now() + read.block } : {}),
      session,
    })
  }

  private cmdSub(session: Session, command: string, args: Uint8Array[]): Reply {
    const pattern = command.startsWith("p")
    const leaving = command.includes("unsubscribe")
    const names = args.map((arg) => text(arg))
    const targets = names.length > 0 ? names : [...(pattern ? session.patterns : session.channels)]
    if (targets.length === 0) {
      return push([bulk(command), nil(), int(session.channels.size + session.patterns.size)])
    }
    let last: Reply = ok()
    targets.forEach((name, index) => {
      if (leaving) {
        if (pattern) {
          session.patterns.delete(name)
          this.patternSubs.get(name)?.delete(session)
        } else {
          session.channels.delete(name)
          this.channelSubs.get(name)?.delete(session)
        }
      } else if (pattern) {
        session.patterns.add(name)
        const set = this.patternSubs.get(name) ?? new Set()
        set.add(session)
        this.patternSubs.set(name, set)
      } else {
        session.channels.add(name)
        const set = this.channelSubs.get(name) ?? new Set()
        set.add(session)
        this.channelSubs.set(name, set)
      }
      const reply = push([
        bulk(command),
        bulk(name),
        int(session.channels.size + session.patterns.size),
      ])
      if (index < targets.length - 1) session.onPush(reply)
      else last = reply
    })
    return last
  }

  private subscriptions(session: Session): number {
    return session.channels.size + session.patterns.size + session.shards.size
  }

  /** `SSUBSCRIBE` / `SUNSUBSCRIBE`. The count in each reply is the shard channels only, as Redis. */
  private cmdShardSub(session: Session, command: string, args: Uint8Array[]): Reply {
    const leaving = command === "sunsubscribe"
    const names = args.map((arg) => text(arg))
    const targets = names.length > 0 ? names : [...session.shards]
    if (targets.length === 0) return push([bulk(command), nil(), int(0)])
    let last: Reply = ok()
    targets.forEach((name, index) => {
      if (leaving) {
        session.shards.delete(name)
        this.shardSubs.get(name)?.delete(session)
        if (this.shardSubs.get(name)?.size === 0) this.shardSubs.delete(name)
      } else {
        session.shards.add(name)
        const set = this.shardSubs.get(name) ?? new Set()
        set.add(session)
        this.shardSubs.set(name, set)
      }
      const reply = push([bulk(command), bulk(name), int(session.shards.size)])
      if (index < targets.length - 1) session.onPush(reply)
      else last = reply
    })
    return last
  }

  private cmdSpublish(args: Uint8Array[]): Reply {
    const channel = text(args[0])
    const message = args[1] ?? utf8("")
    let delivered = 0
    for (const session of this.shardSubs.get(channel) ?? []) {
      session.onPush(push([bulk("smessage"), bulk(channel), { t: "bulk", v: message }]))
      delivered++
    }
    return int(delivered)
  }

  private cmdPublish(args: Uint8Array[]): Reply {
    return int(this.deliver(text(args[0]), args[1] ?? utf8("")))
  }

  /** Deliver `message` to `channel`'s subscribers and matching patterns; returns the receivers. */
  private deliver(channel: string, message: Uint8Array): number {
    let delivered = 0
    for (const session of this.channelSubs.get(channel) ?? []) {
      session.onPush(push([bulk("message"), bulk(channel), { t: "bulk", v: message }]))
      delivered++
    }
    for (const [pattern, sessions] of this.patternSubs) {
      if (!globMatch(pattern, channel)) continue
      for (const session of sessions) {
        session.onPush(
          push([bulk("pmessage"), bulk(pattern), bulk(channel), { t: "bulk", v: message }]),
        )
        delivered++
      }
    }
    return delivered
  }

  private cmdPubsub(args: Uint8Array[]): Reply {
    const sub = upper(args[0])
    if (sub === "NUMSUB") {
      const rows: Reply[] = []
      for (const arg of args.slice(1)) {
        rows.push(bulk(text(arg)), int(this.channelSubs.get(text(arg))?.size ?? 0))
      }
      return arr(rows)
    }
    if (sub === "CHANNELS") {
      const pattern = args[1] ? text(args[1]) : "*"
      return arr(
        [...this.channelSubs.keys()]
          .filter((channel) => globMatch(pattern, channel))
          .map((channel) => bulk(channel)),
      )
    }
    if (sub === "NUMPAT") return int(this.patternSubs.size)
    if (sub === "SHARDCHANNELS") {
      const pattern = args[1] ? text(args[1]) : "*"
      return arr(
        [...this.shardSubs.keys()]
          .filter((channel) => globMatch(pattern, channel))
          .map((channel) => bulk(channel)),
      )
    }
    // SHARDNUMSUB
    const rows: Reply[] = []
    for (const arg of args.slice(1))
      rows.push(bulk(text(arg)), int(this.shardSubs.get(text(arg))?.size ?? 0))
    return arr(rows)
  }

  private cmdExec(session: Session): Reply {
    if (!session.multi) return execWithoutMulti()
    const queuedCommands = session.multi
    const failed = session.multiFailed
    const watching = session.watching
    session.multi = null
    session.multiFailed = false
    session.watching = []
    if (failed) return execAbort()
    for (const watch of watching) {
      if (this.database(watch.db).generation(watch.key) !== watch.gen) return nilArray()
    }
    const replies: Reply[] = []
    session.inExec = true
    try {
      for (const command of queuedCommands) {
        const reply = this.execCmd(session, command.name, command.args, command.raw)
        replies.push(reply instanceof Promise ? nilArray() : reply)
      }
    } finally {
      session.inExec = false
    }
    return arr(replies)
  }

  private cmdDiscard(session: Session): Reply {
    if (!session.multi) return discardWithoutMulti()
    session.multi = null
    session.multiFailed = false
    session.watching = []
    return ok()
  }

  private cmdWatch(session: Session, args: Uint8Array[]): Reply {
    if (session.multi) return err("ERR WATCH inside MULTI is not allowed")
    for (const arg of args) {
      const key = text(arg)
      session.watching.push({ db: session.db, key, gen: this.database(session.db).generation(key) })
    }
    return ok()
  }

  private cmdEval(session: Session, command: string, args: Uint8Array[]): Reply {
    const bySha = command.startsWith("evalsha")
    if (bySha && this.faultValue === "noscript") {
      this.faultValue = null
      return err("NOSCRIPT No matching script. Please use EVAL.")
    }
    const digest = bySha ? text(args[0]).toLowerCase() : sha1Hex(args[0] ?? utf8(""))
    const source = bySha ? this.scripts.get(digest) : latin1(args[0] ?? utf8(""))
    if (source === undefined) return noScript()
    const numkeys = parseI64(args[1] ?? utf8(""))
    if (numkeys === null) return notInteger()
    if (numkeys < 0n) return err("ERR Number of keys can't be negative")
    if (args.length < 2 + Number(numkeys)) {
      return err("ERR Number of keys can't be greater than number of args")
    }
    const keys = args.slice(2, 2 + Number(numkeys))
    const argv = args.slice(2 + Number(numkeys))
    const result = this.runScript(session, source, digest, keys, argv, command.endsWith("_ro"))
    if (!(result.t === "error" && result.v.includes("Error compiling script")))
      this.scripts.set(digest, source)
    return result
  }

  /** `FCALL` / `FCALL_RO`: run a function a library registered with `FUNCTION LOAD`. */
  private cmdFcall(session: Session, command: string, args: Uint8Array[]): Reply {
    const fn = this.functions.find(latin1(args[0] ?? utf8("")))
    if (!fn) return err("ERR Function not found")
    const numkeys = parseI64(args[1] ?? utf8(""))
    if (numkeys === null) return err("ERR Bad number of keys provided")
    if (numkeys < 0n) return err("ERR Number of keys can't be negative")
    if (numkeys > BigInt(args.length - 2))
      return err("ERR Number of keys can't be greater than number of args")
    const readOnly = fn.flags.includes("no-writes")
    if (command === "fcall_ro" && !readOnly)
      return err("ERR Can not execute a script with write flag using *_ro command.")
    const keys = args.slice(2, 2 + Number(numkeys)).map(latin1)
    const argv = args.slice(2 + Number(numkeys)).map(latin1)
    const host = {
      call: (callArgs: LuaValue[], raise: boolean) => this.luaDispatch(session, callArgs, raise),
    }
    const wasReadOnly = this.scriptReadOnly
    this.scriptDepth++
    this.scriptReadOnly = readOnly
    try {
      return luaToReply(runFunction(fn, keys, argv, host, VERSION))
    } catch (error) {
      if (error instanceof ScriptFailure) return err(error.message)
      const message = error instanceof Error ? error.message : String(error)
      return err(`ERR Error running script: ${message}`)
    } finally {
      this.scriptDepth--
      this.scriptReadOnly = wasReadOnly
    }
  }

  private cmdScript(args: Uint8Array[]): Reply {
    const sub = upper(args[0])
    if (sub === "LOAD") {
      const source = latin1(args[1] ?? utf8(""))
      const digest = sha1Hex(args[1] ?? utf8(""))
      try {
        compileScript(source, digest)
      } catch (error) {
        if (error instanceof ScriptFailure) return err(error.message)
        throw error
      }
      this.scripts.set(digest, source)
      return bulk(digest)
    }
    if (sub === "EXISTS") {
      return arr(args.slice(1).map((arg) => int(this.scripts.has(text(arg).toLowerCase()) ? 1 : 0)))
    }
    if (sub === "FLUSH") {
      this.scripts.clear()
      return ok()
    }
    // KILL
    if (this.faultValue !== "busy" && this.scriptDepth === 0) return notBusy()
    if (this.faultValue === "busy") this.faultValue = null
    return ok()
  }

  private runScript(
    session: Session,
    source: string,
    digest: string,
    keys: Uint8Array[],
    argv: Uint8Array[],
    readOnly = false,
  ): Reply {
    const host = {
      call: (callArgs: LuaValue[], raise: boolean) => this.luaDispatch(session, callArgs, raise),
    }
    const wasReadOnly = this.scriptReadOnly
    this.scriptDepth++
    this.scriptReadOnly = readOnly
    try {
      const value = runLuaScript(source, digest, keys.map(latin1), argv.map(latin1), host, VERSION)
      return luaToReply(value)
    } catch (error) {
      if (error instanceof ScriptFailure) return err(error.message)
      const message = error instanceof Error ? error.message : String(error)
      return err(`ERR Error running script: ${message}`)
    } finally {
      this.scriptDepth--
      this.scriptReadOnly = wasReadOnly
    }
  }

  /** `redis.call` (`raise`) and `redis.pcall`: run one command for the script and convert its reply. */
  private luaDispatch(session: Session, args: LuaValue[], raise: boolean): LuaValue {
    const fail = (message: string): LuaValue => (raise ? raiseError(message) : errorTable(message))
    if (args.length === 0)
      return fail("ERR Please specify at least one argument for this redis lib call")
    const head = args[0]
    if (typeof head !== "string") {
      return fail("ERR Lua redis lib command arguments must be strings or integers")
    }
    const name = head.toLowerCase()
    let bytes: Uint8Array[]
    try {
      bytes = args.slice(1).map((arg) => luaToBytes(arg))
    } catch (error) {
      if (!raise && error instanceof LuaError) return error.value
      throw error
    }
    if (!isCommand(name)) return fail("ERR Unknown Redis command called from script")
    if (refusal(name, bytes))
      return fail("ERR Wrong number of args calling Redis command from script")
    if (SCRIPT_NESTED.has(name)) return fail("ERR This Redis command is not allowed from script")
    if (this.scriptReadOnly && commandFlags(name).includes("write"))
      return fail("ERR Write commands are not allowed from read-only scripts.")
    const reply = this.execCmd(session, name, bytes, head)
    if (reply instanceof Promise) return fail("ERR This Redis command is not allowed from script")
    if (reply.t === "error") {
      if (reply.v === SCRIPT_DENIED_TEXT)
        return fail("ERR This Redis command is not allowed from script")
      return fail(reply.v)
    }
    return replyToLua(reply)
  }

  private block(spec: WaitSpec & { session: Session }): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { ...spec, settled: false, resolve, reject }
      this.waiters.push(waiter)
      if (spec.deadline !== undefined) {
        const deadline = spec.deadline
        const fire = () => {
          if (waiter.settled) return
          if (this.clock.now() < deadline) {
            // A timer can fire just before a fractional-millisecond deadline (#1271); re-arm it.
            waiter.timer = armTimer(this.clock, deadline, fire, waiter.timer)
            return
          }
          this.enqueue(() =>
            this.finishWaiter(waiter, waiter.destKey !== undefined ? nil() : nilArray()),
          )
        }
        waiter.unsub = this.clock.subscribe(fire)
        waiter.timer = armTimer(this.clock, deadline, fire)
      }
    })
  }

  private wake(dbIndex: number, key: string): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.settled || waiter.db !== dbIndex || !waiter.keys.includes(key)) continue
      const reply = this.satisfy(waiter)
      if (reply) {
        this.waiterEvents(waiter, reply)
        this.finishWaiter(waiter, reply)
      }
    }
  }

  private wakeAll(): void {
    for (const waiter of [...this.waiters]) {
      const reply = this.satisfy(waiter)
      if (reply) {
        this.waiterEvents(waiter, reply)
        this.finishWaiter(waiter, reply)
      }
    }
  }

  private satisfy(waiter: Waiter): Reply | null {
    const { session } = waiter
    if (session.dead) return nilArray()
    if (this.consumersPaused) return null
    if (waiter.kind === "list" && waiter.destKey !== undefined)
      return moveList(
        this.extraHost,
        waiter.db,
        waiter.keys[0] ?? "",
        waiter.destKey,
        waiter.side,
        waiter.destSide ?? "left",
      )
    if (waiter.kind === "list") return this.takeList(waiter.db, waiter.keys, waiter.side)
    if (waiter.kind === "zset")
      return this.takeZset(waiter.db, waiter.keys, waiter.max === true, session.protocol)
    return waiter.read ? serveRead(this.waiterContext(waiter), waiter.read) : null
  }

  /** A waiting client keeps its own database and protocol, whatever command wakes it. */
  private waiterContext({ db, session }: Waiter): StreamContext {
    return {
      database: this.database(db),
      now: Math.trunc(this.clock.now()),
      proto: session.protocol,
      scripted: false,
      wake: (key) => this.wake(db, key),
    }
  }

  /** Keyspace events of a blocked pop or move that an arriving element completed. */
  private waiterEvents(waiter: Waiter, reply: Reply): void {
    if (this.notifyFlags === 0 || reply.t === "error") return
    const gone = (key: string) => this.database(waiter.db).peek(key) === undefined
    if (waiter.kind === "list" && waiter.destKey !== undefined) {
      const src = waiter.keys[0] ?? ""
      if (reply.t !== "bulk" || reply.v === null) return
      const events = moveEvents(
        src,
        waiter.destKey,
        waiter.side,
        waiter.destSide ?? "left",
        gone(src),
      )
      this.publishWaiterEvents(waiter.db, events)
      return
    }
    if (waiter.kind === "stream" || reply.t !== "array" || !reply.v) return
    const head = reply.v[0]
    const key = head?.t === "bulk" && head.v ? latin1(head.v) : ""
    const event =
      waiter.kind === "list"
        ? { cls: NOTIFY_LIST, event: waiter.side === "left" ? "lpop" : "rpop", key }
        : { cls: NOTIFY_ZSET, event: waiter.max ? "zpopmax" : "zpopmin", key }
    const events: KeyEvent[] = [event]
    if (gone(key)) events.push({ cls: NOTIFY_GENERIC, event: "del", key })
    this.publishWaiterEvents(waiter.db, events)
  }

  private publishWaiterEvents(db: number, events: KeyEvent[]): void {
    if (this.notifyDepth > 0) this.deferredEvents.push({ db, events })
    else this.publishEvents(db, events)
  }

  private finishWaiter(waiter: Waiter, reply: Reply): void {
    if (waiter.settled) return
    waiter.settled = true
    waiter.unsub?.()
    if (waiter.timer !== undefined) clearTimeout(waiter.timer)
    this.waiters = this.waiters.filter((item) => item !== waiter)
    waiter.resolve(reply)
  }

  private failWaiter(waiter: Waiter, error: Error): void {
    if (waiter.settled) return
    waiter.settled = true
    waiter.unsub?.()
    if (waiter.timer !== undefined) clearTimeout(waiter.timer)
    this.waiters = this.waiters.filter((item) => item !== waiter)
    waiter.reject(error)
  }

  private leavePubsub(session: Session): void {
    for (const channel of session.channels) this.channelSubs.get(channel)?.delete(session)
    for (const pattern of session.patterns) this.patternSubs.get(pattern)?.delete(session)
    for (const shard of session.shards) {
      this.shardSubs.get(shard)?.delete(session)
      if (this.shardSubs.get(shard)?.size === 0) this.shardSubs.delete(shard)
    }
    session.channels.clear()
    session.patterns.clear()
    session.shards.clear()
  }
}

/** `LREM`: drop up to `count` items equal to `target`, from the end when negative, all when 0. */
function removeItems(
  list: Extract<Value, { kind: "list" }>,
  target: Uint8Array,
  count: number,
): number {
  const { items } = list
  const most = count === 0 ? items.length : Math.abs(count)
  const found: number[] = []
  for (let i = 0; i < items.length && found.length < most; i++) {
    const at = count < 0 ? items.length - 1 - i : i
    const item = items[at]
    if (item && eqBytes(item, target)) found.push(at)
  }
  if (found.length === 1) items.splice(found[0] ?? 0, 1)
  else if (found.length > 1) {
    const dropped = new Set(found)
    list.items = items.filter((_, index) => !dropped.has(index))
  }
  return found.length
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length)
  out.set(left)
  out.set(right, left.length)
  return out
}

/** The first and last index of a range as given, negative ones counted from the end. */
interface Range {
  start: number
  end: number
}

function parseRange(start: Uint8Array | undefined, end: Uint8Array | undefined): Range | null {
  const [from, to] = [parseI64(start ?? utf8("")), parseI64(end ?? utf8(""))]
  return from === null || to === null ? null : { start: Number(from), end: Number(to) }
}

/** The indexes of a range that exist; the first is above the last when there are none. */
function clampRange({ start, end }: Range, length: number): [first: number, last: number] {
  return [
    Math.max(0, start < 0 ? length + start : start),
    Math.min(length - 1, end < 0 ? length + end : end),
  ]
}

/** The item at `index` in the order of iteration. */
function nth<T>(items: Iterable<T>, index: number): T | undefined {
  let at = 0
  for (const item of items) if (at++ === index) return item
  return undefined
}

function toArg(value: string | number | Uint8Array): Uint8Array {
  if (typeof value === "number") return utf8(String(value))
  if (typeof value === "string") return utf8(value)
  return value
}

export class RedisClient {
  constructor(
    private readonly redis: Redis,
    private readonly session: Session,
  ) {}

  get protocol(): 2 | 3 {
    return this.session.protocol
  }

  onPush(listener: (reply: Reply) => void): void {
    const previous = this.session.onPush
    this.session.onPush = (reply) => {
      previous(reply)
      listener(reply)
    }
  }

  call(command: string, ...args: Array<string | number | Uint8Array>): Promise<unknown> {
    return this.raw(command, ...args).then((reply) => decodeReply(reply))
  }

  raw(command: string, ...args: Array<string | number | Uint8Array>): Promise<Reply> {
    return this.redis.perform(
      this.session,
      latin1(utf8(command)),
      args.map((arg) => toArg(arg)),
    )
  }

  pipeline(): RedisPipeline {
    return new RedisPipeline(this)
  }

  async quit(): Promise<string> {
    const reply = await this.call("QUIT")
    this.session.dead = true
    return String(reply)
  }
}

export class RedisPipeline {
  private readonly commands: Array<{ name: string; args: Array<string | number | Uint8Array> }> = []

  constructor(private readonly client: RedisClient) {}

  call(name: string, ...args: Array<string | number | Uint8Array>): this {
    this.commands.push({ name, args })
    return this
  }

  async exec(): Promise<unknown[]> {
    const out: unknown[] = []
    for (const command of this.commands) {
      try {
        out.push(await this.client.call(command.name, ...command.args))
      } catch (error) {
        out.push(error)
      }
    }
    return out
  }
}

export function createRedis(options?: RedisOptions): Redis {
  return new Redis(options ?? {})
}

export { manualClock, wallClock } from "./clock.ts"
export { encodeReply } from "./protocol.ts"
