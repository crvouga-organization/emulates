/**
 * String-value commands that read a string as something else: bitmaps (`SETBIT`, `GETBIT`,
 * `BITCOUNT`) and HyperLogLogs (`PFADD`, `PFCOUNT`, `PFMERGE`).
 *
 * Best guess, not oracle-verified as an algorithm: a HyperLogLog here is an exact set stored in a
 * string that starts with Redis's `HYLL` magic, so `TYPE` is `string` and the commands' replies,
 * errors and keyspace effects match Redis, but `PFCOUNT` is exact where Redis's estimate has a
 * ~0.81% standard error, and `GET` of the key returns this emulator's encoding, not Redis's
 * sparse/dense registers.
 */
import { latin1, parseI64, utf8 } from "./bytes.ts"
import { err, int, notInteger, ok, type Reply, syntaxError, wrongType } from "./protocol.ts"
import type { Database } from "./store.ts"

export const BITS_WRITES = ["setbit", "pfadd", "pfmerge"] as const

const text = (bytes: Uint8Array | undefined): string => (bytes ? latin1(bytes) : "")

/** Largest bit offset: a string may hold 512 MiB (`proto-max-bulk-len`). */
const MAX_BIT_OFFSET = 4294967295n

function stringAt(database: Database, key: string): Uint8Array | Reply | null {
  const value = database.get(key)
  if (!value) return null
  return value.kind === "string" ? value.bytes : wrongType()
}

const isReply = (value: unknown): value is Reply =>
  typeof value === "object" && value !== null && "t" in value && !(value instanceof Uint8Array)

function bitOffset(raw: Uint8Array | undefined): number | null {
  const parsed = parseI64(raw ?? utf8(""))
  if (parsed === null || parsed < 0n || parsed > MAX_BIT_OFFSET) return null
  return Number(parsed)
}

const offsetError = () => err("ERR bit offset is not an integer or out of range")

export function cmdSetbit(database: Database, args: Uint8Array[]): Reply {
  const offset = bitOffset(args[1])
  if (offset === null) return offsetError()
  const bitText = text(args[2])
  if (bitText !== "0" && bitText !== "1") return err("ERR bit is not an integer or out of range")
  const key = text(args[0])
  const current = stringAt(database, key)
  if (isReply(current)) return current
  const byte = offset >> 3
  const mask = 1 << (7 - (offset & 7))
  let bytes = current ?? new Uint8Array(0)
  if (bytes.length <= byte) {
    const grown = new Uint8Array(byte + 1)
    grown.set(bytes)
    bytes = grown
  } else bytes = Uint8Array.from(bytes)
  const previous = (bytes[byte] ?? 0) & mask ? "1" : "0"
  if (previous === bitText && bytes.length === current?.length) return int(Number(previous))
  bytes[byte] = bitText === "1" ? (bytes[byte] ?? 0) | mask : (bytes[byte] ?? 0) & ~mask
  database.put(key, { kind: "string", bytes })
  return int(Number(previous))
}

export function cmdGetbit(database: Database, args: Uint8Array[]): Reply {
  const offset = bitOffset(args[1])
  if (offset === null) return offsetError()
  const current = stringAt(database, text(args[0]))
  if (isReply(current)) return current
  const byte = current?.[offset >> 3] ?? 0
  return int(byte & (1 << (7 - (offset & 7))) ? 1 : 0)
}

/** The set bits of a number of up to 32 bits. */
const popcount = (word: number): number => {
  let bits = word - ((word >>> 1) & 0x55555555)
  bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333)
  return Math.imul((bits + (bits >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}

export function cmdBitcount(database: Database, args: Uint8Array[]): Reply {
  if (args.length === 2 || args.length > 4) return syntaxError()
  let bitMode = false
  if (args.length === 4) {
    const unit = text(args[3]).toUpperCase()
    if (unit === "BIT") bitMode = true
    else if (unit !== "BYTE") return syntaxError()
  }
  const start = args.length >= 3 ? parseI64(args[1] ?? utf8("")) : 0n
  const end = args.length >= 3 ? parseI64(args[2] ?? utf8("")) : -1n
  if (start === null || end === null) return notInteger()
  const current = stringAt(database, text(args[0]))
  if (isReply(current)) return current
  if (!current) return int(0)
  if (start < 0n && end < 0n && start > end) return int(0)
  const length = BigInt(bitMode ? current.length * 8 : current.length)
  let from = start < 0n ? length + start : start
  let to = end < 0n ? length + end : end
  if (from < 0n) from = 0n
  if (to < 0n) to = 0n
  if (to >= length) to = length - 1n
  if (from > to) return int(0)
  if (!bitMode) return int(ones(current, Number(from), Number(to) + 1))
  // The whole bytes the range touches, without the bits before and after it.
  const [first, last] = [Number(from), Number(to)]
  const [head, tail] = [first >> 3, last >> 3]
  const before = popcount((current[head] ?? 0) >> (8 - (first & 7)))
  const after = popcount((current[tail] ?? 0) & (0x7f >> (last & 7)))
  return int(ones(current, head, tail + 1) - before - after)
}

/** The set bits of `bytes` from one index up to another, four bytes at a time. */
function ones(bytes: Uint8Array, from: number, to: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let count = 0
  let at = from
  for (; at + 4 <= to; at += 4) count += popcount(view.getUint32(at))
  for (; at < to; at++) count += popcount(bytes[at] ?? 0)
  return count
}

// ---------------------------------------------------------------------------------------------
// HyperLogLog (exact-set best guess)

/** `HYLL`, then this emulator's encoding byte (0xff: an exact member list), then 11 zero bytes. */
const HEADER = Uint8Array.from([0x48, 0x59, 0x4c, 0x4c, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])

const notHll = () => err("WRONGTYPE Key is not a valid HyperLogLog string value.")

function decodeHll(bytes: Uint8Array): Set<string> | null {
  if (bytes.length < HEADER.length) return null
  for (let i = 0; i < HEADER.length; i++) if (bytes[i] !== HEADER[i]) return null
  const members = new Set<string>()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let at = HEADER.length
  while (at < bytes.length) {
    if (at + 4 > bytes.length) return null
    const size = view.getUint32(at)
    at += 4
    if (at + size > bytes.length) return null
    members.add(latin1(bytes.subarray(at, at + size)))
    at += size
  }
  return members
}

/** `bytes` with more members at its end. */
function appendHll(bytes: Uint8Array, members: string[]): Uint8Array {
  let size = bytes.length
  for (const member of members) size += 4 + member.length
  const out = new Uint8Array(size)
  out.set(bytes)
  const view = new DataView(out.buffer)
  let at = bytes.length
  for (const member of members) {
    view.setUint32(at, member.length)
    at += 4
    for (let i = 0; i < member.length; i++) out[at++] = member.charCodeAt(i)
  }
  return out
}

interface Hll {
  bytes: Uint8Array
  members: Set<string>
}

/** The members of values read or written before, so that a command need not decode them again. */
const decoded = new WeakMap<Uint8Array, Set<string>>()

/** The HLL at `key`, null when it does not exist, or an error reply. */
function hllAt(database: Database, key: string): Hll | Reply | null {
  const value = database.get(key)
  if (!value) return null
  if (value.kind !== "string") return wrongType()
  const { bytes } = value
  const members = decoded.get(bytes) ?? decodeHll(bytes)
  if (!members) return notHll()
  decoded.set(bytes, members)
  return { bytes, members }
}

/** Add to an HLL, or create it; the number of members that were new. */
function addMembers(
  database: Database,
  key: string,
  hll: Hll | null,
  added: Iterable<string>,
): number {
  const { bytes, members } = hll ?? { bytes: HEADER, members: new Set<string>() }
  const fresh = [...new Set(added)].filter((member) => !members.has(member))
  // A snapshot may still hold the value before; should it come back, it is decoded anew.
  decoded.delete(bytes)
  const next = appendHll(bytes, fresh)
  for (const member of fresh) members.add(member)
  decoded.set(next, members)
  database.put(key, { kind: "string", bytes: next })
  return fresh.length
}

export function cmdPfadd(database: Database, args: Uint8Array[]): Reply {
  const key = text(args[0])
  const hll = hllAt(database, key)
  if (isReply(hll)) return hll
  const added = args.slice(1).map(latin1)
  if (hll && added.every((member) => hll.members.has(member))) return int(0)
  addMembers(database, key, hll, added)
  return int(1)
}

export function cmdPfcount(database: Database, args: Uint8Array[]): Reply {
  const union = unionOf(database, args)
  return isReply(union) ? union : int(union.size)
}

export function cmdPfmerge(database: Database, args: Uint8Array[]): Reply {
  const union = unionOf(database, args)
  if (isReply(union)) return union
  const key = text(args[0])
  const target = hllAt(database, key)
  if (isReply(target)) return target
  addMembers(database, key, target, union)
  return ok()
}

/** The members of all these keys together. One key's are not copied. */
function unionOf(database: Database, args: Uint8Array[]): ReadonlySet<string> | Reply {
  const union = new Set<string>()
  for (const arg of args) {
    const hll = hllAt(database, text(arg))
    if (hll === null) continue
    if (isReply(hll)) return hll
    if (args.length === 1) return hll.members
    for (const member of hll.members) union.add(member)
  }
  return union
}
