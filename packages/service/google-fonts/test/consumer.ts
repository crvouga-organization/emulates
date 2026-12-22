/**
 * Faithful port of a consuming app / browser / `next/font/google` client that loads
 * Google Fonts stylesheets and downloads every referenced WOFF2 font file.
 */
export type ParsedFontFaceRule = {
  family: string
  style: string
  weight: string
  display?: string
  srcUrl: string
  unicodeRange?: string
}

export type LoadedStylesheet = {
  status: number
  contentType: string
  corsOrigin: string | null
  css: string
  rules: ParsedFontFaceRule[]
}

export type LoadedFontFile = {
  url: string
  status: number
  contentType: string
  corsOrigin: string | null
  bytes: Uint8Array
  isWoff2: boolean
}

/** Extract `@font-face` blocks from a Google Fonts CSS stylesheet. */
export const parseFontFaceRules = (css: string): ParsedFontFaceRule[] => {
  const rules: ParsedFontFaceRule[] = []
  const blockRe = /@font-face\s*\{([^}]*)\}/g
  for (const match of css.matchAll(blockRe)) {
    const body = match[1] ?? ""
    const get = (prop: string): string | undefined => {
      const m = new RegExp(`${prop}\\s*:\\s*([^;]+);`).exec(body)
      return m?.[1]?.trim()
    }
    const rawFamily = get("font-family") ?? ""
    const family = rawFamily.replace(/^['"]|['"]$/g, "")
    const style = get("font-style") ?? ""
    const weight = get("font-weight") ?? ""
    const display = get("font-display")
    const src = get("src") ?? ""
    const urlMatch = /url\(([^)]+)\)/.exec(src)
    const srcUrl = (urlMatch?.[1] ?? "").replace(/^['"]|['"]$/g, "")
    const unicodeRange = get("unicode-range")
    rules.push({
      family,
      style,
      weight,
      ...(display ? { display } : {}),
      srcUrl,
      ...(unicodeRange ? { unicodeRange } : {}),
    })
  }
  return rules
}

export const hasWoff2Signature = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= 48 &&
  bytes[0] === 0x77 &&
  bytes[1] === 0x4f &&
  bytes[2] === 0x46 &&
  bytes[3] === 0x32

export type FontConsumerOptions = {
  baseUrl: string
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  headers?: Record<string, string>
}

export class FontConsumer {
  private readonly baseUrl: string
  private readonly doFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  private readonly defaultHeaders: Record<string, string>

  constructor(options: FontConsumerOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "")
    this.doFetch = options.fetch ?? globalThis.fetch
    this.defaultHeaders = options.headers ?? {}
  }

  async loadCss2(
    families: readonly string[],
    options: { display?: string; subset?: string } = {},
  ): Promise<LoadedStylesheet> {
    const params = new URLSearchParams()
    for (const fam of families) params.append("family", fam)
    if (options.display) params.set("display", options.display)
    if (options.subset) params.set("subset", options.subset)
    const res = await this.doFetch(`${this.baseUrl}/css2?${params.toString()}`, {
      headers: this.defaultHeaders,
    })
    const css = await res.text()
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      corsOrigin: res.headers.get("access-control-allow-origin"),
      css,
      rules: res.ok ? parseFontFaceRules(css) : [],
    }
  }

  async loadCss1(
    familyParam: string,
    options: { display?: string; subset?: string } = {},
  ): Promise<LoadedStylesheet> {
    const params = new URLSearchParams({ family: familyParam })
    if (options.display) params.set("display", options.display)
    if (options.subset) params.set("subset", options.subset)
    const res = await this.doFetch(`${this.baseUrl}/css?${params.toString()}`, {
      headers: this.defaultHeaders,
    })
    const css = await res.text()
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      corsOrigin: res.headers.get("access-control-allow-origin"),
      css,
      rules: res.ok ? parseFontFaceRules(css) : [],
    }
  }

  async fetchFontFile(url: string): Promise<LoadedFontFile> {
    const res = await this.doFetch(url, { headers: this.defaultHeaders })
    const bytes = new Uint8Array(await res.arrayBuffer())
    return {
      url,
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      corsOrigin: res.headers.get("access-control-allow-origin"),
      bytes,
      isWoff2: hasWoff2Signature(bytes),
    }
  }
}
