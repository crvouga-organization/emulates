/** The byte helpers every emulator shares, against Node's own. */
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { fcParameters } from "@crvouga/emulates-testing"
import fc from "fast-check"
import { awsMd5, compareUtf8, fromBase64, toBase64, toHex } from "./src/index.js"

const params = fcParameters(process.env)
const md5 = (bytes: Uint8Array | string) => createHash("md5").update(bytes).digest("hex")

describe("awsMd5", () => {
  test("agrees with Node for every length around the block size", () => {
    const bytes = crypto.getRandomValues(new Uint8Array(300))
    for (let length = 0; length <= bytes.length; length++)
      expect(awsMd5(bytes.subarray(0, length))).toBe(md5(bytes.subarray(0, length)))
  })

  test("agrees with Node for text and for views into a larger buffer", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: "binary" }),
        fc.uint8Array(),
        fc.nat(9),
        (text, bytes, from) => {
          expect(awsMd5(text)).toBe(md5(text))
          expect(awsMd5(bytes.subarray(from))).toBe(md5(bytes.subarray(from)))
        },
      ),
      params,
    )
  })
})

describe("base64 and hex", () => {
  /** Run `check` as it is, and again as in an engine without base64 of its own. */
  const inBothEngines = (check: () => void) => {
    check()
    const own = [
      [Uint8Array.prototype, "toBase64"],
      [Uint8Array, "fromBase64"],
    ] as const
    const kept = own.map(([on, name]) => Object.getOwnPropertyDescriptor(on, name))
    try {
      for (const [on, name] of own) Reflect.deleteProperty(on, name)
      for (const [on, name] of own) expect(name in on).toBe(false)
      check()
    } finally {
      for (const [at, [on, name]] of own.entries())
        if (kept[at]) Object.defineProperty(on, name, kept[at])
    }
  }

  test("agree with Node, with and without the engine's own encoder", () => {
    inBothEngines(() =>
      fc.assert(
        fc.property(fc.uint8Array({ maxLength: 40 }), fc.nat(5), (all, from) => {
          const bytes = all.subarray(from)
          const buffer = Buffer.from(bytes)
          expect(toBase64(bytes)).toBe(buffer.toString("base64"))
          expect(toBase64(Uint8Array.from(bytes).buffer)).toBe(buffer.toString("base64"))
          expect(fromBase64(buffer.toString("base64"))).toEqual(Uint8Array.from(bytes))
          expect(toHex(bytes)).toBe(buffer.toString("hex"))
        }),
        params,
      ),
    )
  })

  test("fromBase64 takes and refuses what atob does", () => {
    const decoded = (text: string) => {
      try {
        return Array.from(atob(text), (char) => char.charCodeAt(0))
      } catch {
        return "refused"
      }
    }
    inBothEngines(() => {
      for (const text of [
        "",
        "YQ==",
        "YQ",
        "YWI=",
        "YW I\n=",
        "YR==",
        "Y",
        "YQ=",
        "=",
        "Y-_x",
        "é",
      ]) {
        let got: number[] | string
        try {
          got = [...fromBase64(text)]
        } catch {
          got = "refused"
        }
        expect([text, got]).toEqual([text, decoded(text)])
      }
    })
  })
})

test("compareUtf8 orders text as its UTF-8 bytes do", () => {
  // Whole characters, since a lone surrogate has no UTF-8 form.
  const text = fc.string({ unit: "binary", maxLength: 6 })
  const edges = fc.constantFrom("a", "\ud7ff", "\ue000", "\uffff", "\u{10000}", "\u{10ffff}")
  const near = fc.string({ unit: edges, maxLength: 4 })
  fc.assert(
    fc.property(fc.oneof(text, near), fc.oneof(text, near), (left, right) => {
      expect(Math.sign(compareUtf8(left, right))).toBe(
        Buffer.compare(Buffer.from(left), Buffer.from(right)),
      )
    }),
    params,
  )
})
