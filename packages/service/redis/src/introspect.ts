/**
 * Introspection commands: `OBJECT`, `MEMORY`, `SLOWLOG`, `ACL`, `COMMAND`, plus the `MONITOR`
 * line format. Everything here is deterministic: sizes are a documented model, the slow log never
 * records, and the command table is a snapshot of Redis 8.4.0 (see `scripts/command-table.ts`).
 */
import { fromLatin1, latin1, parseI64, utf8 } from "./bytes.ts"
import { COMMAND_TABLE, type CommandRow } from "./command-table.ts"
import {
  arityError,
  arr,
  bulk,
  err,
  int,
  map,
  nil,
  notInteger,
  ok,
  type Reply,
  simple,
  syntaxError,
} from "./protocol.ts"
import { sha256Hex } from "./sha256.ts"
import type { Database, Value } from "./store.ts"

const upper = (bytes: Uint8Array | undefined): string => (bytes ? latin1(bytes).toUpperCase() : "")
const text = (bytes: Uint8Array | undefined): string => (bytes ? latin1(bytes) : "")

const unsupported = (what: string): Reply =>
  err(`ERR ${what} is not supported by the emulates Redis emulator`)

// ---------------------------------------------------------------------------------------------
// Encodings and sizes

const isInt64Text = (bytes: Uint8Array): boolean => parseI64(bytes) !== null

/** The `OBJECT ENCODING` name, using the default listpack / intset thresholds of Redis 8.4.0. */
export function encodingOf(value: Value): string {
  switch (value.kind) {
    case "string":
      if (isInt64Text(value.bytes)) return "int"
      return value.bytes.length <= 44 ? "embstr" : "raw"
    case "list": {
      const size = value.items.reduce((sum, item) => sum + item.length + 2, 0)
      return size <= 8192 ? "listpack" : "quicklist"
    }
    case "hash": {
      const small =
        value.fields.size <= 512 &&
        [...value.fields].every(([field, bytes]) => field.length <= 64 && bytes.length <= 64)
      if (!small) return "hashtable"
      return value.fieldExpires?.size ? "listpackex" : "listpack"
    }
    case "set": {
      if (value.members.size > 512) return "hashtable"
      const members = [...value.members.values()]
      if (members.every(isInt64Text)) return "intset"
      return members.length <= 128 && members.every((member) => member.length <= 64)
        ? "listpack"
        : "hashtable"
    }
    case "zset": {
      const small =
        value.members.size <= 128 &&
        [...value.members.values()].every((item) => item.member.length <= 64)
      return small ? "listpack" : "skiplist"
    }
    case "stream":
      return "stream"
    default: {
      const never: never = value
      return never
    }
  }
}

/** Compact encodings are returned whole by `HSCAN` / `SSCAN` / `ZSCAN`. */
export function isCompact(value: Value): boolean {
  const encoding = encodingOf(value)
  return encoding === "listpack" || encoding === "listpackex" || encoding === "intset"
}

/**
 * Best guess, not oracle-verified: a deterministic model (24 bytes of key and object overhead
 * plus a per-element overhead) rather than Redis's allocator. It is always positive and grows
 * with the key length and the value's size.
 */
export function memoryUsage(key: string, value: Value): number {
  const base = 24 + key.length
  switch (value.kind) {
    case "string":
      return base + value.bytes.length
    case "list":
      return base + value.items.reduce((sum, item) => sum + item.length + 8, 0)
    case "set":
      return base + [...value.members.values()].reduce((sum, item) => sum + item.length + 16, 0)
    case "zset":
      return (
        base + [...value.members.values()].reduce((sum, item) => sum + item.member.length + 24, 0)
      )
    case "hash":
      return (
        base +
        [...value.fields].reduce((sum, [field, bytes]) => sum + field.length + bytes.length + 16, 0)
      )
    case "stream":
      return (
        base +
        64 +
        value.stream.entries.reduce(
          (sum, entry) =>
            sum + entry.id.length + 16 + entry.fields.reduce((inner, f) => inner + f.length, 0),
          0,
        )
      )
    default: {
      const never: never = value
      return never
    }
  }
}

// ---------------------------------------------------------------------------------------------
// OBJECT, MEMORY, SLOWLOG

const OBJECT_HELP = [
  "OBJECT <subcommand> [<arg> [value] [opt] ...]. Subcommands are:",
  "ENCODING <key>",
  "    Return the kind of internal representation used in order to store the value",
  "    associated with a <key>.",
  "FREQ <key>",
  "    Return the access frequency index of the <key>. The returned integer is",
  "    proportional to the logarithm of the recent access frequency of the key.",
  "IDLETIME <key>",
  "    Return the idle time of the <key>, that is the approximated number of",
  "    seconds elapsed since the last access to the key.",
  "REFCOUNT <key>",
  "    Return the number of references of the value associated with the specified",
  "    <key>.",
  "HELP",
  "    Print this help.",
]

const SLOWLOG_HELP = [
  "SLOWLOG <subcommand> [<arg> [value] [opt] ...]. Subcommands are:",
  "GET [<count>]",
  "    Return top <count> entries from the slowlog (default: 10, -1 mean all).",
  "    Entries are made of:",
  "    id, timestamp, time in microseconds, arguments array, client IP and port,",
  "    client name",
  "LEN",
  "    Return the length of the slowlog.",
  "RESET",
  "    Reset the slowlog.",
  "HELP",
  "    Print this help.",
]

const LFU_OFF =
  "ERR An LFU maxmemory policy is not selected, access frequency not tracked. Please note that when switching between policies at runtime LRU and LFU data will take some time to adjust."

export function cmdObject(database: Database, args: Uint8Array[]): Reply {
  const sub = upper(args[0])
  if (sub === "HELP") return arr(OBJECT_HELP.map(simple))
  const key = text(args[1])
  const value = database.peek(key)
  if (!value) return nil()
  if (sub === "ENCODING") return bulk(encodingOf(value))
  if (sub === "REFCOUNT") return int(1)
  if (sub === "FREQ") return err(LFU_OFF)
  return int(Math.floor((database.idleMs(key) ?? 0) / 1000))
}

export function cmdMemory(database: Database, args: Uint8Array[]): Reply {
  const sub = upper(args[0])
  if (sub === "PURGE") return ok()
  if (sub === "USAGE") {
    for (let i = 2; i < args.length; i += 2) {
      if (upper(args[i]) !== "SAMPLES" || i + 1 >= args.length) return syntaxError()
      const samples = parseI64(args[i + 1] ?? utf8(""))
      if (samples === null) return notInteger()
      if (samples < 0n) return syntaxError()
    }
    const key = text(args[1])
    const value = database.peek(key)
    return value ? int(memoryUsage(key, value)) : nil()
  }
  return unsupported(`MEMORY ${sub}`)
}

/** The slow log never records: the emulator has no wall-clock command latency to threshold on. */
export function cmdSlowlog(args: Uint8Array[]): Reply {
  const sub = upper(args[0])
  if (sub === "HELP") return arr(SLOWLOG_HELP.map(simple))
  if (sub === "LEN") return int(0)
  if (sub === "RESET") return ok()
  if (args.length > 2) return arityError("slowlog|get")
  if (args.length === 2) {
    const count = parseI64(args[1] ?? utf8(""))
    if (count === null || count < -1n) return err("ERR count should be greater than or equal to -1")
  }
  return arr([])
}

// ---------------------------------------------------------------------------------------------
// ACL

export interface AclUser {
  name: string
  password: string | undefined
  readOnly: boolean
}

function aclLine(user: AclUser): string {
  const password = user.password === undefined ? "nopass" : `#${sha256Hex(utf8(user.password))}`
  const flags =
    user.password === undefined ? "on nopass sanitize-payload" : `on sanitize-payload ${password}`
  return `user ${user.name} ${flags} ~* &* +@all${user.readOnly ? " -@write" : ""}`
}

/**
 * `ACL WHOAMI`, `USERS` and `LIST` describe the users given to `createRedis`. Rules are fixed at
 * construction, so every subcommand that would change or audit them answers an explicit error.
 */
export function cmdAcl(users: AclUser[], whoami: string, args: Uint8Array[]): Reply {
  const sub = upper(args[0])
  const sorted = [...users].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  if (sub === "WHOAMI") return bulk(whoami)
  if (sub === "USERS") return arr(sorted.map((user) => bulk(utf8(user.name))))
  if (sub === "LIST") return arr(sorted.map((user) => bulk(utf8(aclLine(user)))))
  return unsupported(`ACL ${sub}`)
}

// ---------------------------------------------------------------------------------------------
// COMMAND

const BY_NAME = new Map<string, CommandRow>(COMMAND_TABLE.map((row) => [row[0], row]))

export const commandNames = (): string[] => COMMAND_TABLE.map((row) => row[0])

export function commandFlags(name: string): string[] {
  return (BY_NAME.get(name)?.[2] ?? "").split(" ").filter(Boolean)
}

/**
 * The subcommands there are, with their arities counted like the command table's. Those of `ACL`
 * that answer that they are unsupported do so whatever their arguments.
 */
const SUBCOMMANDS = new Map<string, Map<string, number>>()
for (const line of [
  "acl cat -2 deluser -2 dryrun -2 genpass -2 getuser -2 help -2 list 2 load -2 log -2 save -2 setuser -2 users 2 whoami 2",
  "client getname 2 id 2 info 2 list -2 pause -3 setinfo 4 setname 3 unpause 2",
  "command count 2 docs -2 getkeys -3 getkeysandflags -3 help 2 info -2 list -2",
  "config get -3 set -4",
  "function delete 3 dump 2 flush -2 help 2 kill 2 list -2 load -3 restore -3 stats 2",
  "memory doctor 2 help 2 malloc-stats 2 purge 2 stats 2 usage -3",
  "module list 2",
  "object encoding 3 freq 3 help 2 idletime 3 refcount 3",
  "pubsub channels -2 numpat 2 numsub -2 shardchannels -2 shardnumsub -2",
  "script exists -3 flush -2 kill 2 load 3",
  "slowlog get -2 help 2 len 2 reset 2",
  "xgroup create -5 createconsumer 5 delconsumer 5 destroy 4 setid -5",
  "xinfo consumers 4 groups 3 stream -3",
]) {
  const [name = "", ...rest] = line.split(" ")
  const arities = new Map<string, number>()
  for (let i = 0; i < rest.length; i += 2) arities.set(rest[i] ?? "", Number(rest[i + 1]))
  SUBCOMMANDS.set(name, arities)
}

export const isCommand = (name: string): boolean => BY_NAME.has(name)

/**
 * What is wrong with a call before the command even runs: an unknown subcommand, or a wrong number
 * of arguments. A command missing from the table is left to its handler, so that
 * `scripts/command-table.ts` can find a new one.
 */
export function refusal(name: string, args: Uint8Array[]): Reply | null {
  let arity = BY_NAME.get(name)?.[1]
  if (arity === undefined) return null
  let full = name
  const subcommands = SUBCOMMANDS.get(name)
  if (subcommands && args.length > 0) {
    const sub = text(args[0]).toLowerCase()
    arity = subcommands.get(sub)
    if (arity === undefined)
      return err(
        `ERR unknown subcommand '${text(args[0]).slice(0, 128)}'. Try ${name.toUpperCase()} HELP.`,
      )
    full = `${name}|${sub}`
  }
  const given = args.length + 1
  return (arity > 0 ? given === arity : given >= -arity) ? null : arityError(full)
}

const words = (value: string): Reply[] => value.split(" ").filter(Boolean).map(simple)

function infoEntry(row: CommandRow): Reply {
  return arr([
    bulk(row[0]),
    int(row[1]),
    arr(words(row[2])),
    int(row[3]),
    int(row[4]),
    int(row[5]),
    arr(words(row[6])),
    arr([]),
    arr([]),
    arr([]),
  ])
}

function docsEntry(row: CommandRow): Reply {
  return map([
    [bulk("summary"), bulk(row[7])],
    [bulk("since"), bulk(row[8])],
    [bulk("group"), bulk(row[9])],
    [bulk("complexity"), bulk(row[10])],
  ])
}

/** Argument positions (0-based within the arguments after the command name) that hold keys. */
function keyPositions(row: CommandRow, args: Uint8Array[]): number[] | Reply {
  const name = row[0]
  const numkeysAt = (at: number, first: number, store = false): number[] | Reply => {
    const declared = parseI64(args[at] ?? utf8(""))
    if (declared === null || declared < 1n || declared > BigInt(args.length - first))
      return err("ERR Invalid arguments specified for command")
    const positions = Array.from({ length: Number(declared) }, (_, i) => first + i)
    return store ? [0, ...positions] : positions
  }
  if (["eval", "evalsha", "eval_ro", "evalsha_ro", "fcall", "fcall_ro"].includes(name)) {
    const declared = parseI64(args[1] ?? utf8(""))
    if (declared === null || declared < 1n || declared > BigInt(args.length - 2)) return []
    return Array.from({ length: Number(declared) }, (_, i) => 2 + i)
  }
  if (name === "zunionstore" || name === "zinterstore" || name === "zdiffstore")
    return numkeysAt(1, 2, true)
  if (name === "zunion" || name === "zinter" || name === "zdiff" || name === "sintercard")
    return numkeysAt(0, 1)
  if (name === "lmpop" || name === "zmpop") return numkeysAt(0, 1)
  if (name === "blmpop" || name === "bzmpop") return numkeysAt(1, 2)
  if (name === "xread" || name === "xreadgroup") {
    const at = args.findIndex((arg) => upper(arg) === "STREAMS")
    const tail = at < 0 ? 0 : args.length - at - 1
    if (at < 0 || tail === 0 || tail % 2 !== 0)
      return err("ERR Invalid arguments specified for command")
    return Array.from({ length: tail / 2 }, (_, i) => at + 1 + i)
  }
  const [, , , first, last, step] = row
  if (first === 0) return err("ERR The command has no key arguments")
  const end = last < 0 ? args.length + 1 + last : last
  const positions: number[] = []
  for (let at = first; at <= end && at <= args.length; at += step || 1) positions.push(at - 1)
  return positions
}

export function cmdCommand(args: Uint8Array[]): Reply {
  const sub = upper(args[0])
  if (args.length === 0) return arr(COMMAND_TABLE.map(infoEntry))
  if (sub === "COUNT") return int(COMMAND_TABLE.length)
  if (sub === "INFO") {
    if (args.length === 1) return arr(COMMAND_TABLE.map(infoEntry))
    return arr(
      args.slice(1).map((arg) => {
        const row = BY_NAME.get(text(arg).toLowerCase())
        return row ? infoEntry(row) : nil()
      }),
    )
  }
  if (sub === "DOCS") {
    const rows =
      args.length === 1
        ? COMMAND_TABLE
        : args
            .slice(1)
            .map((arg) => BY_NAME.get(text(arg).toLowerCase()))
            .filter((row): row is CommandRow => row !== undefined)
    return map(rows.map((row) => [bulk(row[0]), docsEntry(row)]))
  }
  if (sub === "LIST") {
    if (args.length === 1) return arr(commandNames().map((name) => bulk(name)))
    if (args.length !== 4 || upper(args[1]) !== "FILTERBY") return syntaxError()
    const kind = upper(args[2])
    const operand = text(args[3])
    if (kind === "MODULE") return arr([])
    if (kind === "ACLCAT")
      return arr(
        COMMAND_TABLE.filter((row) =>
          words(row[6]).some((c) => c.t === "simple" && c.v === `@${operand.toLowerCase()}`),
        ).map((row) => bulk(row[0])),
      )
    if (kind === "PATTERN")
      return arr(
        COMMAND_TABLE.filter((row) => globToRegExp(operand).test(row[0])).map((row) =>
          bulk(row[0]),
        ),
      )
    return syntaxError()
  }
  if (sub === "GETKEYS") {
    const row = BY_NAME.get(text(args[1]).toLowerCase())
    if (!row) return err("ERR Invalid command specified")
    const rest = args.slice(2)
    const given = rest.length + 1
    if (row[1] > 0 ? given !== row[1] : given < -row[1])
      return err("ERR Invalid number of arguments specified for command")
    const positions = keyPositions(row, rest)
    if (!Array.isArray(positions)) return positions
    return arr(positions.map((at) => bulk(rest[at] ?? fromLatin1(""))))
  }
  return unsupported(`COMMAND ${sub}`)
}

function globToRegExp(pattern: string): RegExp {
  const body = [...pattern]
    .map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : ch.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")))
    .join("")
  return new RegExp(`^${body}$`, "i")
}

// ---------------------------------------------------------------------------------------------
// MONITOR

/** `sdscatrepr`: the quoting Redis uses for every argument on the `MONITOR` stream. */
export function monitorRepr(bytes: Uint8Array): string {
  let out = '"'
  for (const byte of bytes) {
    const ch = String.fromCharCode(byte)
    if (ch === '"' || ch === "\\") out += `\\${ch}`
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else if (byte === 7) out += "\\a"
    else if (byte === 8) out += "\\b"
    else if (byte >= 0x20 && byte <= 0x7e) out += ch
    else out += `\\x${byte.toString(16).padStart(2, "0")}`
  }
  return `${out}"`
}

/** `+<seconds>.<microseconds> [<db> <addr>] "name" "arg" ...` without the leading `+`. */
export function monitorLine(
  nowMs: number,
  db: number,
  origin: string,
  name: string,
  args: Uint8Array[],
): string {
  const seconds = Math.floor(nowMs / 1000)
  const micros = String(Math.floor((nowMs % 1000) * 1000)).padStart(6, "0")
  const shown = [fromLatin1(name), ...args].map(monitorRepr).join(" ")
  return `${seconds}.${micros} [${db} ${origin}] ${shown}`
}

/** Arguments Redis replaces with `(redacted)` before showing a command to monitors. */
export function monitorArgs(command: string, args: Uint8Array[]): Uint8Array[] {
  const hidden = utf8("(redacted)")
  if (command === "auth") return args.map(() => hidden)
  if (command === "hello") {
    const out = [...args]
    const at = out.findIndex((arg, i) => i > 0 && upper(arg) === "AUTH")
    if (at > 0) for (const secret of [at + 1, at + 2]) if (secret < out.length) out[secret] = hidden
    return out
  }
  return args
}

/** Replies `processCommand` would have refused before the command ran: not shown to monitors. */
export function monitorSkips(reply: Reply): boolean {
  if (reply.t === "simple") return reply.v === "QUEUED"
  if (reply.t !== "error") return false
  return /^(?:ERR unknown (?:sub)?command|ERR wrong number of arguments|NOAUTH|NOPERM|OOM|BUSY|READONLY|ERR Can't execute|ERR Replica can't)/.test(
    reply.v,
  )
}
