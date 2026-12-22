import { describe, expect, test } from "bun:test"
import { fcParameters } from "@crvouga/emulates-testing"
import fc from "fast-check"
import {
  addNumbers,
  DynamoNumber,
  plainNumber,
  sameNumber,
  subtractNumbers,
} from "./src/numbers.js"

const params = fcParameters(process.env)

/** A number of up to 38 digits, and what it is in units of 10^-20. */
const numbers = fc
  .record({
    digits: fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }),
    places: fc.integer({ min: 0, max: 20 }),
    style: fc.constantFrom("plain", "exponent", "zeros"),
  })
  .map(({ digits, places, style }) => {
    const units = digits * 10n ** BigInt(20 - places)
    if (style === "exponent") return { text: `${digits}e-${places}`, units }
    const size = String(digits < 0n ? -digits : digits).padStart(places + 1, "0")
    const [whole, fraction] = [
      size.slice(0, size.length - places),
      size.slice(size.length - places),
    ]
    const zeros = style === "zeros" ? "00" : ""
    return {
      text: `${digits < 0n ? "-" : ""}${zeros}${whole}${places ? `.${fraction}${zeros}` : ""}`,
      units,
    }
  })

const units = (text: string) => {
  const [whole = "", fraction = ""] = text.replace("-", "").split(".")
  const size = BigInt(whole + fraction.padEnd(20, "0"))
  return text.startsWith("-") ? -size : size
}

describe("DynamoDB numbers", () => {
  test("sums, differences and order are exact", () => {
    fc.assert(
      fc.property(numbers, numbers, (left, right) => {
        expect(units(addNumbers(left.text, right.text))).toBe(left.units + right.units)
        expect(units(subtractNumbers(left.text, right.text))).toBe(left.units - right.units)
        const order = new DynamoNumber(left.text).compare(new DynamoNumber(right.text))
        expect(Math.sign(order)).toBe(
          left.units < right.units ? -1 : left.units > right.units ? 1 : 0,
        )
        expect(sameNumber(left.text, right.text)).toBe(left.units === right.units)
      }),
      params,
    )
  })

  test("there is one way to write a number", () => {
    fc.assert(
      fc.property(numbers, ({ text, units: size }) => {
        const plain = plainNumber(text)
        expect(plain).toMatch(/^(0|-?(0|[1-9]\d*)(\.\d*[1-9])?)$/)
        expect(units(plain)).toBe(size)
        expect(plainNumber(plain)).toBe(plain)
      }),
      params,
    )
    expect(["1.0", "1e0", "+1", "01", "10e-1"].map(plainNumber)).toEqual(Array(5).fill("1"))
    expect(["0", "-0", "0.000", "0e9"].map(plainNumber)).toEqual(Array(4).fill("0"))
    expect(["1e21", "1.5e3", "25e-4", "-.5"].map(plainNumber)).toEqual([
      "1000000000000000000000",
      "1500",
      "0.0025",
      "-0.5",
    ])
  })

  test("what is no number is refused, and has no order", () => {
    for (const text of ["", "abc", "0x10", " 1", "1_0", "NaN", "Infinity", "1e9999", "."])
      expect(() => plainNumber(text)).toThrow("cannot be converted to a numeric value")
    expect(new DynamoNumber("1e-999999999").compare(new DynamoNumber("0"))).toBe(0)
  })
})
