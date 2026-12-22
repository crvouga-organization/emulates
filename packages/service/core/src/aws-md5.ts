import { toHex } from "./signing.js"

/** The constant each of the 64 steps adds. */
const STEP = Int32Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32),
)
/** The word of the block each step reads. */
const WORD = Uint8Array.from(
  { length: 64 },
  (_, i) => (i < 16 ? i : i < 32 ? 5 * i + 1 : i < 48 ? 3 * i + 5 : 7 * i) & 15,
)
const turn = (sum: number, by: number, add: number): number =>
  (((sum << by) | (sum >>> (32 - by))) + add) | 0

/**
 * Portable MD5 for AWS wire checksums (not a security primitive), as lowercase hex.
 *
 * WebCrypto has no MD5, and S3 needs one of every object's bytes, so the loops are written for
 * speed: four steps at a time, so that `a`, `b`, `c` and `d` never have to change places.
 */
export const awsMd5 = (value: string | Uint8Array): string => {
  const source = typeof value === "string" ? new TextEncoder().encode(value) : value
  // The message, a 1 bit, zeros, and the message's length in bits, in blocks of 64 bytes.
  const bytes = new Uint8Array(Math.ceil((source.length + 9) / 64) * 64)
  bytes.set(source)
  bytes[source.length] = 0x80
  const view = new DataView(bytes.buffer)
  view.setUint32(bytes.length - 8, source.length << 3, true)
  view.setUint32(bytes.length - 4, Math.floor(source.length / 2 ** 29), true)
  const words = new Int32Array(bytes.length / 4)
  for (let i = 0; i < words.length; i++) words[i] = view.getInt32(i * 4, true)
  const add = (at: number, step: number) =>
    (words[at + (WORD[step] as number)] as number) + (STEP[step] as number)

  let a0 = 0x67452301
  let b0 = 0xefcdab89 | 0
  let c0 = 0x98badcfe | 0
  let d0 = 0x10325476
  for (let at = 0; at < words.length; at += 16) {
    let a = a0
    let b = b0
    let c = c0
    let d = d0
    let i = 0
    for (; i < 16; i += 4) {
      a = turn((a + (d ^ (b & (c ^ d))) + add(at, i)) | 0, 7, b)
      d = turn((d + (c ^ (a & (b ^ c))) + add(at, i + 1)) | 0, 12, a)
      c = turn((c + (b ^ (d & (a ^ b))) + add(at, i + 2)) | 0, 17, d)
      b = turn((b + (a ^ (c & (d ^ a))) + add(at, i + 3)) | 0, 22, c)
    }
    for (; i < 32; i += 4) {
      a = turn((a + (c ^ (d & (b ^ c))) + add(at, i)) | 0, 5, b)
      d = turn((d + (b ^ (c & (a ^ b))) + add(at, i + 1)) | 0, 9, a)
      c = turn((c + (a ^ (b & (d ^ a))) + add(at, i + 2)) | 0, 14, d)
      b = turn((b + (d ^ (a & (c ^ d))) + add(at, i + 3)) | 0, 20, c)
    }
    for (; i < 48; i += 4) {
      a = turn((a + (b ^ c ^ d) + add(at, i)) | 0, 4, b)
      d = turn((d + (a ^ b ^ c) + add(at, i + 1)) | 0, 11, a)
      c = turn((c + (d ^ a ^ b) + add(at, i + 2)) | 0, 16, d)
      b = turn((b + (c ^ d ^ a) + add(at, i + 3)) | 0, 23, c)
    }
    for (; i < 64; i += 4) {
      a = turn((a + (c ^ (b | ~d)) + add(at, i)) | 0, 6, b)
      d = turn((d + (b ^ (a | ~c)) + add(at, i + 1)) | 0, 10, a)
      c = turn((c + (a ^ (d | ~b)) + add(at, i + 2)) | 0, 15, d)
      b = turn((b + (d ^ (c | ~a)) + add(at, i + 3)) | 0, 21, c)
    }
    a0 = (a0 + a) | 0
    b0 = (b0 + b) | 0
    c0 = (c0 + c) | 0
    d0 = (d0 + d) | 0
  }
  for (const [i, word] of [a0, b0, c0, d0].entries()) view.setInt32(i * 4, word, true)
  return toHex(bytes.subarray(0, 16))
}
