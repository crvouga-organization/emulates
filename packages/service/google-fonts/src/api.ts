import {
  type APIOptions,
  bootSqlite,
  Collection,
  createService,
  defineOperations,
} from "@crvouga/emulates-service"
import {
  createStandInFamily,
  DEFAULT_FONT_FAMILIES,
  DEFAULT_SETTINGS,
  type FontFamily,
  type FontFamilyInput,
  type GoogleFontsSettings,
  normalizeFamilyInput,
  slugifyFamily,
} from "./catalog.js"
import { document, type SupportedOperationId } from "./generated/openapi.js"
import {
  type DisplayValue,
  type ParsedFamilySpec,
  parseCss1Family,
  parseCss2Family,
  type RenderFontFaceEntry,
  renderFontFaceCss,
  VALID_DISPLAY_VALUES,
} from "./parser.js"
import { MINIMAL_WOFF2 } from "./woff2.js"

export const GOOGLE_FONTS_NAMESPACE = "google-fonts"

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "timing-allow-origin": "*",
}

const cssResponse = (body: string, status = 200): Response =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/css; charset=utf-8",
      "cache-control": status === 200 ? "private, max-age=86400" : "no-store",
      ...CORS_HEADERS,
    },
  })

const cssError = (status: number, message: string): Response =>
  cssResponse(`/* Google Fonts error (${status}): ${message} */\n`, status)

const textError = (status: number, message: string): Response =>
  new Response(message, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      ...CORS_HEADERS,
    },
  })

const putRecord = <T>(collection: Collection<T>, id: string, value: T): void => {
  if (collection.has(id)) collection.update(id, value)
  else collection.insert(id, value)
}

export type GoogleFontsAPIOptions = APIOptions & {
  settings?: Partial<GoogleFontsSettings>
  families?: readonly FontFamilyInput[]
}

export class GoogleFontsAPI {
  readonly families: Collection<FontFamily>
  readonly settings: Collection<GoogleFontsSettings>
  private readonly initialSettings: GoogleFontsSettings
  private readonly initialFamilies: FontFamily[]
  private readonly service: ReturnType<typeof createService>

  constructor(options: GoogleFontsAPIOptions = {}) {
    const sqlite = bootSqlite(options.sqlite)
    const namespace = options.namespace ?? GOOGLE_FONTS_NAMESPACE
    this.initialSettings = {
      ...DEFAULT_SETTINGS,
      ...options.settings,
    }
    this.initialFamilies = [
      ...DEFAULT_FONT_FAMILIES.map((f) => ({
        ...f,
        weights: [...f.weights],
        subsets: [...f.subsets],
      })),
      ...(options.families ?? []).map(normalizeFamilyInput),
    ]

    this.families = new Collection(sqlite, namespace, "families")
    this.settings = new Collection(sqlite, namespace, "settings")
    this.seedDefaults()

    this.service = createService({
      document,
      sqlite,
      namespace,
      now: options.now,
      notFound: () => textError(404, "Not found"),
      onError: () => textError(500, "Internal error"),
      handlers: defineOperations<SupportedOperationId>({
        GetCss2: ({ request }) => {
          const url = new URL(request.url)
          const rawFamilies = url.searchParams.getAll("family")
          if (rawFamilies.length === 0) {
            return cssError(400, "Missing required query parameter: family")
          }
          const display = this.parseDisplay(url)
          if (display instanceof Response) return display
          const subsetFilter = this.parseSubsets(url)

          const specs: ParsedFamilySpec[] = []
          for (const raw of rawFamilies) {
            const parsed = parseCss2Family(raw)
            if (!parsed.ok) return cssError(400, parsed.error)
            specs.push(parsed.value)
          }

          return this.renderSpecs(request, specs, display, subsetFilter)
        },
        GetCss: ({ request }) => {
          const url = new URL(request.url)
          const rawFamilies = url.searchParams.getAll("family")
          if (rawFamilies.length === 0) {
            return cssError(400, "Missing required query parameter: family")
          }
          const display = this.parseDisplay(url)
          if (display instanceof Response) return display
          const subsetFilter = this.parseSubsets(url)

          const specs: ParsedFamilySpec[] = []
          for (const raw of rawFamilies) {
            const parsed = parseCss1Family(raw)
            if (!parsed.ok) return cssError(400, parsed.error)
            specs.push(...parsed.value)
          }

          return this.renderSpecs(request, specs, display, subsetFilter)
        },
        GetFontFile: ({ params }) => {
          const familySlug = (params.family ?? "").toLowerCase()
          const version = params.version ?? ""
          const file = params.file ?? ""
          if (!familySlug || !version || !file.endsWith(".woff2")) {
            return textError(404, "Font file not found")
          }
          const currentSettings = this.currentSettings()
          const known = this.families.get(familySlug)
          if (!known && !currentSettings.allowStandIns) {
            return textError(404, `Unknown font family "${familySlug}"`)
          }
          return new Response(MINIMAL_WOFF2.slice(), {
            status: 200,
            headers: {
              "content-type": "font/woff2",
              "cache-control": "public, max-age=31536000, immutable",
              ...CORS_HEADERS,
            },
          })
        },
      }),
    })
  }

  private seedDefaults(): void {
    if (!this.settings.get("default")) {
      this.settings.insert("default", { ...this.initialSettings })
    }
    if (this.families.count() === 0) {
      for (const fam of this.initialFamilies) {
        putRecord(this.families, fam.slug, {
          ...fam,
          weights: [...fam.weights],
          subsets: [...fam.subsets],
        })
      }
    }
  }

  private parseDisplay(url: URL): DisplayValue | undefined | Response {
    const raw = url.searchParams.get("display")
    if (raw === null || raw === "") return undefined
    if (!VALID_DISPLAY_VALUES.has(raw)) {
      return cssError(400, `Invalid display value "${raw}"`)
    }
    return raw as DisplayValue
  }

  private parseSubsets(url: URL): string[] | undefined {
    const raw = url.searchParams.get("subset")
    if (!raw) return undefined
    const list = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    return list.length > 0 ? list : undefined
  }

  private renderSpecs(
    request: Request,
    specs: readonly ParsedFamilySpec[],
    display: DisplayValue | undefined,
    subsetFilter: readonly string[] | undefined,
  ): Response {
    const currentSettings = this.currentSettings()
    const entries: RenderFontFaceEntry[] = []

    for (const spec of specs) {
      const slug = slugifyFamily(spec.name)
      const known = slug ? this.families.get(slug) : undefined
      if (known) {
        entries.push({ family: known, variants: spec.variants })
      } else if (currentSettings.allowStandIns) {
        entries.push({ family: createStandInFamily(spec.name), variants: spec.variants })
      } else {
        return cssError(400, `Unknown font family "${spec.name}"`)
      }
    }

    const origin = currentSettings.staticBaseUrl ?? new URL(request.url).origin
    const css = renderFontFaceCss(entries, {
      origin,
      ...(display ? { display } : {}),
      ...(subsetFilter ? { subsetFilter } : {}),
    })
    return cssResponse(css, 200)
  }

  currentSettings(): GoogleFontsSettings {
    return this.settings.get("default") ?? { ...this.initialSettings }
  }

  updateSettings(patch: Partial<GoogleFontsSettings>): GoogleFontsSettings {
    const next: GoogleFontsSettings = {
      ...this.currentSettings(),
      ...patch,
    }
    putRecord(this.settings, "default", next)
    return next
  }

  listFamilies(): FontFamily[] {
    return this.families.list({ order: "oldest" }).map((row) => row.value)
  }

  upsertFamily(input: FontFamilyInput): FontFamily {
    const normalized = normalizeFamilyInput(input)
    putRecord(this.families, normalized.slug, normalized)
    return normalized
  }

  removeFamily(slug: string): boolean {
    const key = slugifyFamily(slug)
    const existing = this.families.get(key)
    if (!existing) return false
    this.families.delete(key)
    return true
  }

  fetch(request: Request): Promise<Response> {
    return this.service.fetch(request)
  }

  async reset(): Promise<void> {
    await this.service.reset()
    this.seedDefaults()
  }
}
