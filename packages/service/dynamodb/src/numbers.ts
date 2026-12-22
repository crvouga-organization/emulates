/**
 * DynamoDB's numbers: decimals of up to 38 digits, sent as text. A JavaScript number holds about 16
 * of them, so nanosecond timestamps and money sums need the digits themselves.
 * https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.NamingRulesDataTypes.html#HowItWorks.DataTypes.Number
 */

/** `digits` × 10^`exponent`. */
type Decimal = { digits: bigint; exponent: number }

const parse = (text: string): Decimal | undefined => {
  // Far more room than DynamoDB gives, and still little enough to count with.
  const [, sign, whole = "", fraction = "", exponent = "0"] =
    /^([+-]?)(?=\.?\d)(\d{0,400})\.?(\d{0,400})(?:[eE]([+-]?\d{1,3}))?$/.exec(text) ?? []
  if (sign === undefined) return undefined
  const digits = BigInt(whole + fraction)
  return {
    digits: sign === "-" ? -digits : digits,
    exponent: Number(exponent) - fraction.length,
  }
}

const decimal = (text: string): Decimal => {
  const parsed = parse(text)
  if (parsed) return parsed
  throw new SyntaxError(`The parameter cannot be converted to a numeric value: ${text}`)
}

/** Both numbers counted in the same unit. */
const aligned = (a: Decimal, b: Decimal) => {
  const exponent = Math.min(a.exponent, b.exponent)
  const digits = (each: Decimal) => each.digits * 10n ** BigInt(each.exponent - exponent)
  return { left: digits(a), right: digits(b), exponent }
}

/** A number written out in full, without zeros that say nothing. */
const written = ({ digits, exponent }: Decimal): string => {
  const text = String(digits < 0n ? -digits : digits).padStart(1 - exponent, "0")
  const point = text.length + Math.min(exponent, 0)
  const fraction = text.slice(point).replace(/0+$/, "")
  return [
    digits < 0n ? "-" : "",
    digits === 0n ? "0" : text.slice(0, point) + "0".repeat(Math.max(exponent, 0)),
    fraction && `.${fraction}`,
  ].join("")
}

/** A number to put in order with others. */
export class DynamoNumber {
  private readonly rough: number
  constructor(private readonly text: string) {
    this.rough = Number(text)
  }
  compare(other: DynamoNumber): number {
    const difference = this.rough - other.rough
    // Different as JavaScript numbers is different; equal may just be too close together.
    if (difference !== 0 || this.text === other.text) return difference
    const [a, b] = [parse(this.text), parse(other.text)]
    if (!a || !b) return 0
    const { left, right } = aligned(a, b)
    return left < right ? -1 : left > right ? 1 : 0
  }
}

export const sameNumber = (left: string, right: string): boolean =>
  new DynamoNumber(left).compare(new DynamoNumber(right)) === 0

export const addNumbers = (left: string, right: string): string => {
  const exact = aligned(decimal(left), decimal(right))
  return written({ digits: exact.left + exact.right, exponent: exact.exponent })
}

export const subtractNumbers = (left: string, right: string): string => {
  const exact = aligned(decimal(left), decimal(right))
  return written({ digits: exact.left - exact.right, exponent: exact.exponent })
}

/** The one way to write a number: `1`, `1.0` and `1e0` are the same key. */
export const plainNumber = (text: string): string =>
  /^-?[1-9]\d*$/.test(text) ? text : written(decimal(text))
