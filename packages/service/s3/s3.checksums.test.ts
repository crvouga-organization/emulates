/** The additional checksums, against their published check values and a loop that goes bit by bit. */
import { describe, expect, test } from "bun:test"
import { type ChecksumAlgorithm, checksum } from "./src/checksums.js"

/** width, reflected polynomial, and the CRC of "123456789" that catalogues of CRCs give. */
const CRCS: [ChecksumAlgorithm, number, bigint, bigint][] = [
  ["crc32", 4, 0xedb88320n, 0xcbf43926n],
  ["crc32c", 4, 0x82f63b78n, 0xe3069283n],
  ["crc64nvme", 8, 0x9a6c9329ac4bc9b5n, 0xae8b14860a799888n],
]

const base64 = (value: bigint, bytes: number) =>
  Buffer.from(value.toString(16).padStart(bytes * 2, "0"), "hex").toString("base64")

const bitByBit = (bytes: Uint8Array, width: number, polynomial: bigint) => {
  const ones = (1n << BigInt(width * 8)) - 1n
  let crc = ones
  for (const byte of bytes) {
    crc ^= BigInt(byte)
    for (let bit = 0; bit < 8; bit++) crc = crc & 1n ? (crc >> 1n) ^ polynomial : crc >> 1n
  }
  return crc ^ ones
}

describe("checksum", () => {
  for (const [algorithm, width, polynomial, check] of CRCS) {
    test(`${algorithm} of "123456789" is the published value`, async () => {
      const digest = await checksum(algorithm, new TextEncoder().encode("123456789"))
      expect(digest).toBe(base64(check, width))
    })

    test(`${algorithm} agrees with a bit by bit loop at every length and offset`, async () => {
      const all = crypto.getRandomValues(new Uint8Array(80))
      for (let length = 0; length <= 64; length++) {
        // Not only at the start of the buffer: the loop reads whole words.
        const bytes = all.subarray(length % 9, (length % 9) + length)
        expect(await checksum(algorithm, bytes)).toBe(
          base64(bitByBit(bytes, width, polynomial), width),
        )
      }
    })
  }
})
