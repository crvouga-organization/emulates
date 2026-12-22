/** The additional checksum algorithms S3 verifies (`x-amz-checksum-<algorithm>`, base64 of the digest). */
import { toBase64 } from "@crvouga/emulates-service"

/**
 * Eight lookup tables in one, so the loops below can take eight bytes at once: table `n` holds
 * what a byte does to a CRC once `n` more bytes have followed it. SDKs send a CRC with every
 * upload.
 */
type Tables = Int32Array

/** The tables of a reflected polynomial. It and they are in 32-bit halves. */
const tablesOf = (high: number, low: number): { high: Tables; low: Tables } => {
  const tables = { high: new Int32Array(8 * 256), low: new Int32Array(8 * 256) }
  for (let byte = 0; byte < 256; byte++) {
    let [hi, lo] = [0, byte]
    for (let table = 0; table < 8; table++) {
      for (let bit = 0; bit < 8; bit++) {
        const odd = lo & 1
        lo = (lo >>> 1) | (hi << 31)
        hi >>>= 1
        if (odd) {
          hi ^= high
          lo ^= low
        }
      }
      tables.high[table * 256 + byte] = hi
      tables.low[table * 256 + byte] = lo
    }
  }
  return tables
}

/** A 32-bit CRC, or the half of a 64-bit one that `tables` holds, after these eight bytes. */
const step = (tables: Tables, first: number, second: number): number =>
  (tables[1792 + (first & 255)] as number) ^
  (tables[1536 + ((first >>> 8) & 255)] as number) ^
  (tables[1280 + ((first >>> 16) & 255)] as number) ^
  (tables[1024 + (first >>> 24)] as number) ^
  (tables[768 + (second & 255)] as number) ^
  (tables[512 + ((second >>> 8) & 255)] as number) ^
  (tables[256 + ((second >>> 16) & 255)] as number) ^
  (tables[second >>> 24] as number)

const crc32 = (bytes: Uint8Array, { low }: { low: Tables }): number[] => {
  const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let crc = -1
  let at = 0
  for (; at + 8 <= bytes.length; at += 8)
    crc = step(low, crc ^ words.getInt32(at, true), words.getInt32(at + 4, true))
  for (; at < bytes.length; at++)
    crc = (low[(crc ^ (bytes[at] as number)) & 255] as number) ^ (crc >>> 8)
  return [~crc]
}

const crc64 = (bytes: Uint8Array, { high, low }: { high: Tables; low: Tables }): number[] => {
  const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let [hi, lo] = [-1, -1]
  let at = 0
  for (; at + 8 <= bytes.length; at += 8) {
    const first = lo ^ words.getInt32(at, true)
    const second = hi ^ words.getInt32(at + 4, true)
    hi = step(high, first, second)
    lo = step(low, first, second)
  }
  for (; at < bytes.length; at++) {
    const slot = (lo ^ (bytes[at] as number)) & 255
    lo = ((lo >>> 8) | (hi << 24)) ^ (low[slot] as number)
    hi = (hi >>> 8) ^ (high[slot] as number)
  }
  return [~hi, ~lo]
}

/** The base64 digest of a CRC whose tables are made when the first one is asked for. */
const crc = <T>(run: (bytes: Uint8Array, tables: T) => number[], make: () => T) => {
  let tables: T | undefined
  return (bytes: Uint8Array): string => {
    tables ??= make()
    const words = run(bytes, tables)
    const digest = new DataView(new ArrayBuffer(words.length * 4))
    words.forEach((word, index) => {
      digest.setInt32(index * 4, word)
    })
    return toBase64(digest.buffer)
  }
}
const CRC32 = crc(crc32, () => tablesOf(0, 0xedb88320))
const CRC32C = crc(crc32, () => tablesOf(0, 0x82f63b78))
const CRC64NVME = crc(crc64, () => tablesOf(0x9a6c9329, 0xac4bc9b5))

const subtle = (algorithm: "SHA-1" | "SHA-256", bytes: Uint8Array) =>
  crypto.subtle.digest(algorithm, bytes as BufferSource)

export const CHECKSUM_ALGORITHMS = ["crc32", "crc32c", "crc64nvme", "sha1", "sha256"] as const
export type ChecksumAlgorithm = (typeof CHECKSUM_ALGORITHMS)[number]

/** The base64 digest S3 would report for `bytes`. */
export const checksum = async (algorithm: ChecksumAlgorithm, bytes: Uint8Array) => {
  switch (algorithm) {
    case "crc32":
      return CRC32(bytes)
    case "crc32c":
      return CRC32C(bytes)
    case "crc64nvme":
      return CRC64NVME(bytes)
    case "sha1":
      return toBase64(await subtle("SHA-1", bytes))
    case "sha256":
      return toBase64(await subtle("SHA-256", bytes))
  }
}

/** A request's checksum as MinIO's `hash.GetContentChecksum` reads it. */
export type RequestChecksum = {
  algorithm: ChecksumAlgorithm
  /** The base64 digest to verify; `""` while it is still to come in a trailer. */
  value: string
  /** `x-amz-checksum-type: FULL_OBJECT` (CRC only), or a `-<parts>` suffix (COMPOSITE). */
  type: "FULL_OBJECT" | "COMPOSITE"
  /** The `-<parts>` suffix of a composite value. */
  parts?: number
  trailing: boolean
}

const RAW_LENGTH: Record<ChecksumAlgorithm, number> = {
  crc32: 4,
  crc32c: 4,
  crc64nvme: 8,
  sha1: 20,
  sha256: 32,
}
/** MinIO's `BaseChecksumTypes` order, which decides which of several headers is seen first. */
const HEADER_ORDER: readonly ChecksumAlgorithm[] = [
  "sha256",
  "sha1",
  "crc32",
  "crc64nvme",
  "crc32c",
]
const CAN_MERGE = new Set<ChecksumAlgorithm>(["crc32", "crc32c", "crc64nvme"])

const decodedLength = (value: string): number | undefined => {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return undefined
  try {
    return atob(value).length
  } catch {
    return undefined
  }
}

/** The invalid-checksum signal: the caller answers `InvalidChecksum`. */
export class InvalidChecksumError extends Error {}

const withValue = (algorithm: ChecksumAlgorithm, raw: string, full: boolean): RequestChecksum => {
  let value = raw
  let parts: number | undefined
  if (raw.includes("-")) {
    const split = raw.split("-")
    if (split.length !== 2 || !/^[+-]?\d+$/.test(split[1] as string))
      throw new InvalidChecksumError()
    value = split[0] as string
    parts = Number(split[1])
  }
  if (decodedLength(value) !== RAW_LENGTH[algorithm]) throw new InvalidChecksumError()
  return {
    algorithm,
    value,
    type: parts !== undefined && !full && algorithm !== "crc64nvme" ? "COMPOSITE" : "FULL_OBJECT",
    ...(parts !== undefined ? { parts } : {}),
    trailing: false,
  }
}

/**
 * The checksum a PUT carries (`x-amz-trailer`, `x-amz-checksum-algorithm` or one
 * `x-amz-checksum-<algorithm>` header), `undefined` for none. Throws InvalidChecksumError where
 * MinIO answers InvalidChecksum.
 */
export const requestChecksum = (headers: Headers): RequestChecksum | undefined => {
  const type = headers.get("x-amz-checksum-type") ?? ""
  const trailer = headers.get("x-amz-trailer")
  if (trailer) {
    let found: ChecksumAlgorithm | undefined
    for (const name of trailer.split(",").map((part) => part.trim())) {
      const algorithm = HEADER_ORDER.find(
        (candidate) => `x-amz-checksum-${candidate}` === name.toLowerCase(),
      )
      if (!algorithm) continue
      if (found) throw new InvalidChecksumError()
      found = algorithm
    }
    if (found) {
      if (type === "FULL_OBJECT" && !CAN_MERGE.has(found)) throw new InvalidChecksumError()
      if (type !== "" && type !== "FULL_OBJECT" && type !== "COMPOSITE")
        throw new InvalidChecksumError()
      return { algorithm: found, value: "", type: "FULL_OBJECT", trailing: true }
    }
  }
  const named = headers.get("x-amz-checksum-algorithm")
  if (named) {
    const algorithm = named.toLowerCase() as ChecksumAlgorithm
    if (!CHECKSUM_ALGORITHMS.includes(algorithm)) throw new InvalidChecksumError()
    if (type !== "" && type !== "FULL_OBJECT" && type !== "COMPOSITE")
      throw new InvalidChecksumError()
    if (type === "FULL_OBJECT" && !CAN_MERGE.has(algorithm)) throw new InvalidChecksumError()
    const value = headers.get(`x-amz-checksum-${algorithm}`) ?? ""
    if (!value) return undefined
    return withValue(algorithm, value, type === "FULL_OBJECT")
  }
  let found: [ChecksumAlgorithm, string] | undefined
  for (const algorithm of HEADER_ORDER) {
    const value = headers.get(`x-amz-checksum-${algorithm}`)
    if (!value) continue
    if (found) throw new InvalidChecksumError()
    found = [algorithm, value]
  }
  if (!found) return undefined
  if (type === "FULL_OBJECT" && !CAN_MERGE.has(found[0])) throw new InvalidChecksumError()
  return withValue(found[0], found[1], type === "FULL_OBJECT")
}
