import { type FontFamily, UNICODE_RANGES } from "./catalog.js"

export type DisplayValue = "auto" | "block" | "swap" | "fallback" | "optional"

export const VALID_DISPLAY_VALUES: ReadonlySet<string> = new Set<DisplayValue>([
  "auto",
  "block",
  "swap",
  "fallback",
  "optional",
])

export type FontVariant = {
  italic: boolean
  weightMin: number
  weightMax: number
}

export type ParsedFamilySpec = {
  name: string
  variants: FontVariant[]
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

const SUPPORTED_AXES = new Set(["ital", "opsz", "wdth", "wght"])

type AxisValue = {
  min: number
  max: number
  isRange: boolean
}

const parseAxisNumber = (axis: string, raw: string): ParseResult<AxisValue> => {
  const rangeParts = raw.split("..")
  if (rangeParts.length > 2) {
    return { ok: false, error: `Invalid range "${raw}" for axis "${axis}"` }
  }
  const parseOne = (s: string): number | null => {
    if (!/^\d+(?:\.\d+)?$/.test(s)) return null
    const n = Number(s)
    return Number.isFinite(n) ? n : null
  }
  if (rangeParts.length === 2) {
    const min = parseOne(rangeParts[0] ?? "")
    const max = parseOne(rangeParts[1] ?? "")
    if (min === null || max === null || min >= max) {
      return { ok: false, error: `Invalid range "${raw}" for axis "${axis}"` }
    }
    if (axis === "ital" && (min !== 0 || max !== 1)) {
      return { ok: false, error: `Invalid ital range "${raw}"` }
    }
    if (
      axis === "wght" &&
      (min < 1 || max > 1000 || !Number.isInteger(min) || !Number.isInteger(max))
    ) {
      return { ok: false, error: `Weight range "${raw}" must be integers between 1 and 1000` }
    }
    return { ok: true, value: { min, max, isRange: true } }
  }
  const val = parseOne(raw)
  if (val === null) {
    return { ok: false, error: `Invalid value "${raw}" for axis "${axis}"` }
  }
  if (axis === "ital" && val !== 0 && val !== 1) {
    return { ok: false, error: `ital value must be 0 or 1, got "${raw}"` }
  }
  if (axis === "wght" && (val < 1 || val > 1000 || !Number.isInteger(val))) {
    return { ok: false, error: `wght value must be an integer between 1 and 1000, got "${raw}"` }
  }
  return { ok: true, value: { min: val, max: val, isRange: false } }
}

/**
 * Compare two parsed tuples lexicographically.
 * Returns -1 if `a < b` (strictly ascending and non-overlapping), 0 or 1 otherwise.
 */
const isStrictlyAscending = (prev: readonly AxisValue[], curr: readonly AxisValue[]): boolean => {
  for (let i = 0; i < prev.length; i++) {
    const p = prev[i]
    const c = curr[i]
    if (!p || !c) return false
    if (p.min === c.min && p.max === c.max) continue
    // On the first differing axis, curr must start strictly after prev ends.
    return p.max < c.min
  }
  // Exact duplicate tuple
  return false
}

/**
 * Parse a single Google Fonts CSS2 `family` query parameter value, such as:
 * - `Inter`
 * - `Inter:wght@400;700`
 * - `Inter:wght@100..900`
 * - `Roboto:ital,wght@0,400;0,700;1,400;1,700`
 */
export const parseCss2Family = (rawSpec: string): ParseResult<ParsedFamilySpec> => {
  const spec = rawSpec.trim()
  if (!spec) return { ok: false, error: "Empty family parameter" }

  const colonIdx = spec.indexOf(":")
  if (colonIdx === -1) {
    return {
      ok: true,
      value: {
        name: spec,
        variants: [{ italic: false, weightMin: 400, weightMax: 400 }],
      },
    }
  }

  const name = spec.slice(0, colonIdx).trim()
  if (!name) return { ok: false, error: "Missing family name before ':'" }

  const axisPart = spec.slice(colonIdx + 1)
  const atIdx = axisPart.indexOf("@")
  if (atIdx === -1) {
    return { ok: false, error: `Missing '@' in axis specification "${axisPart}"` }
  }

  const axisListRaw = axisPart.slice(0, atIdx)
  const tupleListRaw = axisPart.slice(atIdx + 1)
  if (!axisListRaw || !tupleListRaw) {
    return { ok: false, error: `Malformed axis specification "${axisPart}"` }
  }

  const axes = axisListRaw.split(",")
  for (let i = 0; i < axes.length; i++) {
    const axis = axes[i] ?? ""
    if (!SUPPORTED_AXES.has(axis)) {
      return { ok: false, error: `Unsupported axis "${axis}"` }
    }
    if (i > 0 && (axes[i - 1] ?? "") >= axis) {
      return {
        ok: false,
        error: `Axis tags must be unique and sorted alphabetically (got "${axisListRaw}")`,
      }
    }
  }

  const rawTuples = tupleListRaw.split(";")
  const parsedTuples: AxisValue[][] = []
  for (const rawTuple of rawTuples) {
    if (!rawTuple) {
      return { ok: false, error: `Empty axis tuple in "${tupleListRaw}"` }
    }
    const parts = rawTuple.split(",")
    if (parts.length !== axes.length) {
      return {
        ok: false,
        error: `Tuple "${rawTuple}" has ${parts.length} values, expected ${axes.length}`,
      }
    }
    const tuple: AxisValue[] = []
    for (let i = 0; i < axes.length; i++) {
      const parsed = parseAxisNumber(axes[i] ?? "", parts[i] ?? "")
      if (!parsed.ok) return parsed
      tuple.push(parsed.value)
    }
    const prev = parsedTuples[parsedTuples.length - 1]
    if (prev && !isStrictlyAscending(prev, tuple)) {
      return {
        ok: false,
        error: `Axis tuples must be sorted in strictly ascending order (got "${tupleListRaw}")`,
      }
    }
    parsedTuples.push(tuple)
  }

  const italIdx = axes.indexOf("ital")
  const wghtIdx = axes.indexOf("wght")
  const variants: FontVariant[] = []
  for (const tuple of parsedTuples) {
    const italVal = (italIdx === -1 ? undefined : tuple[italIdx]) ?? {
      min: 0,
      max: 0,
      isRange: false,
    }
    const wghtVal = (wghtIdx === -1 ? undefined : tuple[wghtIdx]) ?? {
      min: 400,
      max: 400,
      isRange: false,
    }
    const italics = italVal.isRange ? [false, true] : [italVal.min === 1]
    for (const italic of italics) {
      variants.push({
        italic,
        weightMin: wghtVal.min,
        weightMax: wghtVal.max,
      })
    }
  }

  return { ok: true, value: { name, variants } }
}

const parseCss1Variant = (raw: string): ParseResult<FontVariant> => {
  const token = raw.trim().toLowerCase()
  if (!token || token === "regular" || token === "r") {
    return { ok: true, value: { italic: false, weightMin: 400, weightMax: 400 } }
  }
  if (token === "italic" || token === "i") {
    return { ok: true, value: { italic: true, weightMin: 400, weightMax: 400 } }
  }
  if (token === "bold" || token === "b") {
    return { ok: true, value: { italic: false, weightMin: 700, weightMax: 700 } }
  }
  if (token === "bolditalic" || token === "bi") {
    return { ok: true, value: { italic: true, weightMin: 700, weightMax: 700 } }
  }
  const match = /^(\d{3})(i|italic)?$/.exec(token)
  if (!match) {
    return { ok: false, error: `Invalid CSS v1 variant "${raw}"` }
  }
  const weight = Number(match[1])
  if (weight < 100 || weight > 900) {
    return { ok: false, error: `Invalid CSS v1 weight "${raw}"` }
  }
  return {
    ok: true,
    value: {
      italic: Boolean(match[2]),
      weightMin: weight,
      weightMax: weight,
    },
  }
}

/**
 * Parse a Google Fonts legacy CSS v1 `family` parameter such as
 * `Roboto:400,700|Open Sans:400i,700italic`.
 */
export const parseCss1Family = (rawParam: string): ParseResult<ParsedFamilySpec[]> => {
  const trimmed = rawParam.trim()
  if (!trimmed) return { ok: false, error: "Empty family parameter" }

  const segments = trimmed.split("|")
  const specs: ParsedFamilySpec[] = []
  for (const segment of segments) {
    const seg = segment.trim()
    if (!seg) return { ok: false, error: `Empty family segment in "${rawParam}"` }
    const colonIdx = seg.indexOf(":")
    if (colonIdx === -1) {
      specs.push({
        name: seg,
        variants: [{ italic: false, weightMin: 400, weightMax: 400 }],
      })
      continue
    }
    const name = seg.slice(0, colonIdx).trim()
    if (!name) return { ok: false, error: `Missing family name in "${seg}"` }
    const variantsRaw = seg.slice(colonIdx + 1)
    if (!variantsRaw) {
      specs.push({
        name,
        variants: [{ italic: false, weightMin: 400, weightMax: 400 }],
      })
      continue
    }
    const variants: FontVariant[] = []
    for (const part of variantsRaw.split(",")) {
      const parsed = parseCss1Variant(part)
      if (!parsed.ok) return parsed
      variants.push(parsed.value)
    }
    specs.push({ name, variants })
  }
  return { ok: true, value: specs }
}

export type RenderFontFaceEntry = {
  family: FontFamily
  variants: readonly FontVariant[]
}

export type RenderCssOptions = {
  origin: string
  display?: DisplayValue
  subsetFilter?: readonly string[]
}

const escapeCssString = (value: string): string => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")

/** Render Google Fonts `@font-face` CSS rules for resolved families and variants. */
export const renderFontFaceCss = (
  entries: readonly RenderFontFaceEntry[],
  options: RenderCssOptions,
): string => {
  const baseOrigin = options.origin.replace(/\/$/, "")
  const blocks: string[] = []
  const filterSet =
    options.subsetFilter && options.subsetFilter.length > 0 ? new Set(options.subsetFilter) : null

  for (const { family, variants } of entries) {
    const matchedSubsets = filterSet
      ? family.subsets.filter((s) => filterSet.has(s))
      : family.subsets
    const subsets = matchedSubsets.length > 0 ? matchedSubsets : family.subsets

    for (const variant of variants) {
      const style = variant.italic ? "italic" : "normal"
      const isRange = variant.weightMin !== variant.weightMax
      const weightDecl = isRange
        ? `${variant.weightMin} ${variant.weightMax}`
        : `${variant.weightMin}`
      const weightSlug = isRange
        ? `${variant.weightMin}-${variant.weightMax}`
        : `${variant.weightMin}`

      for (const subset of subsets) {
        const file = `${family.slug}-${subset}-${weightSlug}-${style}.woff2`
        const srcUrl = `${baseOrigin}/s/${family.slug}/${family.version}/${file}`
        const unicodeRange = UNICODE_RANGES[subset] ?? UNICODE_RANGES.latin
        const lines = [
          `/* ${subset} */`,
          "@font-face {",
          `  font-family: '${escapeCssString(family.name)}';`,
          `  font-style: ${style};`,
          `  font-weight: ${weightDecl};`,
          ...(options.display ? [`  font-display: ${options.display};`] : []),
          `  src: url(${srcUrl}) format('woff2');`,
          `  unicode-range: ${unicodeRange};`,
          "}",
        ]
        blocks.push(lines.join("\n"))
      }
    }
  }

  return `${blocks.join("\n")}\n`
}
