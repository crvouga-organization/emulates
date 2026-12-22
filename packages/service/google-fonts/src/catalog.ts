export type FontFamily = {
  name: string
  slug: string
  version: string
  weights: number[]
  minWeight: number
  maxWeight: number
  italic: boolean
  variable: boolean
  subsets: string[]
}

export type FontFamilyInput = {
  name: string
  version?: string
  weights?: number[]
  minWeight?: number
  maxWeight?: number
  italic?: boolean
  variable?: boolean
  subsets?: string[]
}

export type GoogleFontsSettings = {
  /** When true, unknown font families receive a generated stand-in font instead of 400. */
  allowStandIns: boolean
  /** Optional override for the origin used in generated `@font-face` `src` URLs. */
  staticBaseUrl: string | null
}

export const DEFAULT_SETTINGS: GoogleFontsSettings = {
  allowStandIns: false,
  staticBaseUrl: null,
}

export const UNICODE_RANGES: Record<string, string> = {
  "latin-ext":
    "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF",
  latin:
    "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD",
  cyrillic: "U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116",
  greek: "U+0370-0377, U+037A-037F, U+0384-038A, U+038C, U+038E-03A1, U+03A3-03FF",
}

export const slugifyFamily = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")

const ALL_WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900]
const DEFAULT_SUBSETS = ["latin-ext", "latin"]

const family = (
  name: string,
  version: string,
  weights: number[],
  options: { italic?: boolean; variable?: boolean; subsets?: string[] } = {},
): FontFamily => ({
  name,
  slug: slugifyFamily(name),
  version,
  weights,
  minWeight: weights[0] ?? 400,
  maxWeight: weights[weights.length - 1] ?? 400,
  italic: options.italic ?? true,
  variable: options.variable ?? true,
  subsets: options.subsets ?? [...DEFAULT_SUBSETS],
})

/** Built-in catalog of popular open-license Google Fonts families. */
export const DEFAULT_FONT_FAMILIES: readonly FontFamily[] = [
  family("Inter", "v18", ALL_WEIGHTS),
  family("Roboto", "v47", [100, 300, 400, 500, 700, 900]),
  family("Open Sans", "v40", [300, 400, 500, 600, 700, 800]),
  family("Lato", "v24", [100, 300, 400, 700, 900], { variable: false }),
  family("Montserrat", "v29", ALL_WEIGHTS),
  family("Poppins", "v22", ALL_WEIGHTS, { variable: false }),
  family("Source Sans 3", "v15", [200, 300, 400, 500, 600, 700, 800, 900]),
  family("Merriweather", "v30", [300, 400, 700, 900], { variable: false }),
  family("JetBrains Mono", "v20", [100, 200, 300, 400, 500, 600, 700, 800]),
  family("Fira Code", "v22", [300, 400, 500, 600, 700], { italic: false }),
  family("Playfair Display", "v37", [400, 500, 600, 700, 800, 900]),
  family("Nunito", "v26", [200, 300, 400, 500, 600, 700, 800, 900, 1000]),
  family("DM Sans", "v15", [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]),
  family("Plus Jakarta Sans", "v8", [200, 300, 400, 500, 600, 700, 800]),
  family("Geist", "v1", ALL_WEIGHTS, { italic: false }),
  family("Geist Mono", "v1", ALL_WEIGHTS, { italic: false }),
]

/** Build a stand-in FontFamily record for any requested family name when stand-in mode is enabled. */
export const createStandInFamily = (name: string): FontFamily => {
  const trimmed = name.trim()
  return {
    name: trimmed,
    slug: slugifyFamily(trimmed) || "standin",
    version: "v1",
    weights: [...ALL_WEIGHTS],
    minWeight: 100,
    maxWeight: 900,
    italic: true,
    variable: true,
    subsets: [...DEFAULT_SUBSETS],
  }
}

export const normalizeFamilyInput = (input: FontFamilyInput): FontFamily => {
  const name = input.name.trim()
  if (!name) throw new Error("family name must be non-empty")
  const slug = slugifyFamily(name)
  if (!slug) throw new Error("family name must contain at least one letter or digit")
  const weights =
    input.weights && input.weights.length > 0
      ? [...new Set(input.weights)].sort((a, b) => a - b)
      : [...ALL_WEIGHTS]
  const minWeight = input.minWeight ?? weights[0] ?? 400
  const maxWeight = input.maxWeight ?? weights[weights.length - 1] ?? 400
  const subsets =
    input.subsets && input.subsets.length > 0 ? [...input.subsets] : [...DEFAULT_SUBSETS]
  return {
    name,
    slug,
    version: input.version?.trim() || "v1",
    weights,
    minWeight,
    maxWeight,
    italic: input.italic ?? true,
    variable: input.variable ?? true,
    subsets,
  }
}
