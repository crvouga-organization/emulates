/**
 * A minimal, dependency-free PDF text-layer reader.
 *
 * It finds every indirect object by scanning the file (so a damaged or stale xref table does not
 * matter), expands object streams, walks the page tree, and interprets page content streams (and
 * form XObjects) far enough to place each shown glyph: BT/ET, Tf, Td, TD, Tm, T*, Tc, Tw, Tz, TL,
 * Ts, Tj, TJ, ' and ", plus q/Q/cm for the current transformation matrix.
 *
 * Decoding covers simple fonts (WinAnsi/Standard encodings, `/Differences` glyph names, `/Widths`)
 * and composite Type0 fonts (`/W` widths) through `/ToUnicode` CMaps. Glyph widths that a font does
 * not declare are approximated. FlateDecode uses the web-standard `DecompressionStream`, so the
 * reader runs in every runtime the emulator does. There is no OCR, and encrypted PDFs, LZW/DCT/JBIG2
 * content, vertical writing and Type3 glyph matrices are not interpreted.
 */

export type PdfGlyph = {
  text: string
  /** Left and right edge of the glyph's advance, in default user space. */
  x0: number
  x1: number
  /** Baseline height in default user space (y grows upwards). */
  baseline: number
  /** Effective font size in user space. */
  size: number
}
export type PdfPage = {
  /** MediaBox as [llx, lly, urx, ury]. */
  box: [number, number, number, number]
  glyphs: PdfGlyph[]
}
export type PdfDocument = { pages: PdfPage[] }

const isDigit = (code: number) => code >= 48 && code <= 57
const isSpace = (code: number) =>
  code === 32 || code === 9 || code === 10 || code === 12 || code === 13 || code === 11
const isWordChar = (code: number) =>
  isDigit(code) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95

/**
 * Every `<number> <generation> obj` header, in order: what `/(\d+)\s+(\d+)\s+obj\b/g` finds,
 * scanned from each `obj` backwards so it stays linear on long digit or whitespace runs. Setting
 * `cursor.from` resumes the scan there, like moving a global regex's `lastIndex`.
 */
function* objectHeaders(
  text: string,
  cursor: { from: number },
): Generator<{ number: number; end: number }> {
  let consumed = 0
  for (
    let at = text.indexOf("obj");
    at !== -1;
    at = text.indexOf("obj", Math.max(at + 1, cursor.from + 3))
  ) {
    consumed = Math.max(consumed, cursor.from)
    const end = at + 3
    if (end < text.length && isWordChar(text.charCodeAt(end))) continue
    let i = at
    const skip = (test: (code: number) => boolean) => {
      const from = i
      while (i > consumed && test(text.charCodeAt(i - 1))) i--
      return from - i
    }
    if (!skip(isSpace) || !skip(isDigit) || !skip(isSpace)) continue
    const numberEnd = i
    if (!skip(isDigit)) continue
    consumed = end
    cursor.from = end
    yield { number: Number(text.slice(i, numberEnd)), end }
  }
}

class Name {
  constructor(readonly name: string) {}
}
class Ref {
  constructor(
    readonly num: number,
    readonly gen: number,
  ) {}
}
class Keyword {
  constructor(readonly word: string) {}
}
type Dict = { [key: string]: Value }
class Stream {
  constructor(
    readonly dict: Dict,
    readonly raw: Uint8Array,
  ) {}
}
type Value = number | boolean | null | Name | Ref | Uint8Array | Value[] | Dict | Stream
type Token = Value | Keyword | { delim: string }

const WS = new Set([0, 9, 10, 12, 13, 32])
const DELIMS = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37])
const isDelim = (byte: number) => WS.has(byte) || DELIMS.has(byte)

export const latin1 = (bytes: Uint8Array, start = 0, end = bytes.length) => {
  let out = ""
  for (let i = start; i < end; i += 8192)
    out += String.fromCharCode(...bytes.subarray(i, Math.min(end, i + 8192)))
  return out
}

class Lexer {
  constructor(
    readonly bytes: Uint8Array,
    public pos = 0,
  ) {}
  skip() {
    const b = this.bytes
    while (this.pos < b.length) {
      const c = b[this.pos] as number
      if (WS.has(c)) this.pos++
      else if (c === 37) {
        while (this.pos < b.length && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos++
      } else break
    }
  }
  token(): Token | undefined {
    this.skip()
    const b = this.bytes
    if (this.pos >= b.length) return undefined
    const c = b[this.pos] as number
    if (c === 47) {
      let end = ++this.pos
      while (end < b.length && !isDelim(b[end] as number)) end++
      const raw = latin1(b, this.pos, end)
      this.pos = end
      return new Name(
        raw.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))),
      )
    }
    if (c === 40) return this.literal()
    if (c === 60) {
      if (b[this.pos + 1] === 60) {
        this.pos += 2
        return { delim: "<<" }
      }
      return this.hex()
    }
    if (c === 62 && b[this.pos + 1] === 62) {
      this.pos += 2
      return { delim: ">>" }
    }
    if (c === 91 || c === 93 || c === 123 || c === 125) {
      this.pos++
      return { delim: String.fromCharCode(c) }
    }
    let end = this.pos
    while (end < b.length && !isDelim(b[end] as number)) end++
    if (end === this.pos) {
      this.pos++
      return this.token()
    }
    const word = latin1(b, this.pos, end)
    this.pos = end
    if (/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(word)) return Number(word)
    if (word === "true") return true
    if (word === "false") return false
    if (word === "null") return null
    return new Keyword(word)
  }
  private literal(): Uint8Array {
    const b = this.bytes
    const out: number[] = []
    let depth = 0
    this.pos++
    while (this.pos < b.length) {
      const c = b[this.pos++] as number
      if (c === 92) {
        const n = b[this.pos++] as number
        const map: Record<number, number> = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 }
        if (map[n] !== undefined) out.push(map[n])
        else if (n === 13) {
          if (b[this.pos] === 10) this.pos++
        } else if (n === 10) {
          // line continuation
        } else if (n >= 48 && n <= 55) {
          let value = n - 48
          for (
            let k = 0;
            k < 2 && (b[this.pos] as number) >= 48 && (b[this.pos] as number) <= 55;
            k++
          )
            value = value * 8 + ((b[this.pos++] as number) - 48)
          out.push(value & 0xff)
        } else out.push(n)
      } else if (c === 40) {
        depth++
        out.push(c)
      } else if (c === 41) {
        if (depth === 0) break
        depth--
        out.push(c)
      } else out.push(c)
    }
    return Uint8Array.from(out)
  }
  private hex(): Uint8Array {
    const b = this.bytes
    this.pos++
    let digits = ""
    while (this.pos < b.length && b[this.pos] !== 62) {
      const ch = String.fromCharCode(b[this.pos++] as number)
      if (/[0-9a-fA-F]/.test(ch)) digits += ch
    }
    this.pos++
    if (digits.length % 2) digits += "0"
    const out = new Uint8Array(digits.length / 2)
    for (let i = 0; i < out.length; i++) out[i] = parseInt(digits.slice(i * 2, i * 2 + 2), 16)
    return out
  }
  /** Parse one value; `stop` receives a closing delimiter or operator keyword instead. */
  value(first?: Token): Value | Keyword | { delim: string } | undefined {
    const token = first ?? this.token()
    if (token === undefined) return undefined
    if (typeof token === "number" && Number.isInteger(token) && token >= 0) {
      const save = this.pos
      const gen = this.token()
      if (typeof gen === "number" && Number.isInteger(gen)) {
        const r = this.token()
        if (r instanceof Keyword && r.word === "R") return new Ref(token, gen)
      }
      this.pos = save
      return token
    }
    if (token && typeof token === "object" && "delim" in token) {
      if (token.delim === "[") {
        const items: Value[] = []
        for (;;) {
          const item = this.value()
          if (item === undefined) return items
          if (item && typeof item === "object" && "delim" in item) {
            if (item.delim === "]") return items
            continue
          }
          if (item instanceof Keyword) continue
          items.push(item)
        }
      }
      if (token.delim === "<<") {
        const dict: Dict = {}
        for (;;) {
          const key = this.token()
          if (key === undefined) return dict
          if (key && typeof key === "object" && "delim" in key && key.delim === ">>") return dict
          if (!(key instanceof Name)) continue
          const item = this.value()
          if (item === undefined) return dict
          if (item && typeof item === "object" && "delim" in item) {
            if (item.delim === ">>") return dict
            continue
          }
          if (item instanceof Keyword) continue
          dict[key.name] = item
        }
      }
      return token
    }
    return token
  }
}

const isDict = (value: unknown): value is Dict =>
  !!value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !(value instanceof Uint8Array) &&
  !(value instanceof Name) &&
  !(value instanceof Ref) &&
  !(value instanceof Stream) &&
  !(value instanceof Keyword) &&
  !("delim" in value)
const nameOf = (value: unknown) => (value instanceof Name ? value.name : undefined)
const num = (value: unknown, fallback = 0) => (typeof value === "number" ? value : fallback)

const indexOf = (bytes: Uint8Array, needle: string, from: number) => {
  const first = needle.charCodeAt(0)
  outer: for (let i = from; i <= bytes.length - needle.length; i++) {
    if (bytes[i] !== first) continue
    for (let k = 1; k < needle.length; k++)
      if (bytes[i + k] !== needle.charCodeAt(k)) continue outer
    return i
  }
  return -1
}

const inflate = async (data: Uint8Array): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = []
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"))
  const reader = stream.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
  } catch {
    // Truncated or trailing bytes: keep what inflated cleanly.
  }
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}
const asciiHex = (data: Uint8Array) =>
  new Lexer(Uint8Array.from([60, ...data, 62])).token() as Uint8Array
const ascii85 = (data: Uint8Array) => {
  const out: number[] = []
  let group: number[] = []
  for (const c of data) {
    if (c === 126) break
    if (WS.has(c)) continue
    if (c === 122 && group.length === 0) {
      out.push(0, 0, 0, 0)
      continue
    }
    group.push(c - 33)
    if (group.length === 5) {
      const v = group.reduce((acc, d) => acc * 85 + d, 0)
      out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255)
      group = []
    }
  }
  if (group.length) {
    const n = group.length
    while (group.length < 5) group.push(84)
    const v = group.reduce((acc, d) => acc * 85 + d, 0)
    out.push(...[(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].slice(0, n - 1))
  }
  return Uint8Array.from(out)
}

class PdfFile {
  readonly objects = new Map<number, Value>()
  private readonly decoded = new Map<Stream, Promise<Uint8Array | undefined>>()
  root: Dict | undefined
  constructor(readonly bytes: Uint8Array) {}
  resolve(value: Value | undefined, depth = 0): Value | undefined {
    if (value instanceof Ref && depth < 32)
      return this.resolve(this.objects.get(value.num), depth + 1)
    return value
  }
  get(dict: Dict | undefined, key: string) {
    return dict ? this.resolve(dict[key]) : undefined
  }
  decode(stream: Stream): Promise<Uint8Array | undefined> {
    let cached = this.decoded.get(stream)
    if (!cached) {
      cached = this.decodeUncached(stream)
      this.decoded.set(stream, cached)
    }
    return cached
  }
  private async decodeUncached(stream: Stream) {
    const filter = this.get(stream.dict, "Filter")
    const filters = (Array.isArray(filter) ? filter : filter ? [filter] : []).map((f) =>
      nameOf(this.resolve(f)),
    )
    let data: Uint8Array = stream.raw
    for (const name of filters) {
      if (name === "FlateDecode" || name === "Fl") data = await inflate(data)
      else if (name === "ASCIIHexDecode" || name === "AHx") data = asciiHex(data)
      else if (name === "ASCII85Decode" || name === "A85") data = ascii85(data)
      else return undefined
    }
    return data
  }
  async load() {
    const text = latin1(this.bytes)
    const objStreams: Stream[] = []
    const cursor = { from: 0 }
    for (const match of objectHeaders(text, cursor)) {
      const lexer = new Lexer(this.bytes, match.end)
      const value = lexer.value()
      if (
        value === undefined ||
        value instanceof Keyword ||
        (value && typeof value === "object" && "delim" in value)
      )
        continue
      let stored: Value = value
      const save = lexer.pos
      const next = lexer.token()
      if (isDict(value) && next instanceof Keyword && next.word === "stream") {
        let start = lexer.pos
        if (this.bytes[start] === 13) start++
        if (this.bytes[start] === 10) start++
        const declared = value.Length
        let end = -1
        if (typeof declared === "number") {
          const after = new Lexer(this.bytes, start + declared)
          const word = after.token()
          if (word instanceof Keyword && word.word.startsWith("endstream")) end = start + declared
        }
        if (end < 0) {
          end = indexOf(this.bytes, "endstream", start)
          if (end < 0) end = this.bytes.length
          if (this.bytes[end - 1] === 10) end--
          if (this.bytes[end - 1] === 13) end--
        }
        stored = new Stream(value, this.bytes.subarray(start, end))
        cursor.from = end
        if (nameOf(value.Type) === "ObjStm") objStreams.push(stored)
        if (nameOf(value.Type) === "XRef" && value.Root) this.rootRef = value.Root
      } else lexer.pos = save
      this.objects.set(match.number, stored)
    }
    for (const stream of objStreams) await this.expand(stream)
    for (let at = text.indexOf("trailer"); at >= 0; at = text.indexOf("trailer", at + 7)) {
      const trailer = new Lexer(this.bytes, at + 7).value()
      if (isDict(trailer) && trailer.Root) this.rootRef = trailer.Root
    }
    const root = this.resolve(this.rootRef)
    this.root = isDict(root)
      ? root
      : ([...this.objects.values()].find((v) => isDict(v) && nameOf(v.Type) === "Catalog") as
          | Dict
          | undefined)
  }
  private rootRef: Value | undefined
  private async expand(stream: Stream) {
    const data = await this.decode(stream)
    if (!data) return
    const count = num(this.resolve(stream.dict.N))
    const first = num(this.resolve(stream.dict.First))
    const header = new Lexer(data)
    const entries: [number, number][] = []
    for (let i = 0; i < count; i++) {
      const objNum = header.token()
      const offset = header.token()
      if (typeof objNum !== "number" || typeof offset !== "number") break
      entries.push([objNum, offset])
    }
    for (const [objNum, offset] of entries) {
      if (this.objects.has(objNum)) continue
      const value = new Lexer(data, first + offset).value()
      if (
        value === undefined ||
        value instanceof Keyword ||
        (value && typeof value === "object" && "delim" in value)
      )
        continue
      this.objects.set(objNum, value)
    }
  }
}

// ---------------------------------------------------------------- fonts

const WIN_ANSI_HIGH: Record<number, string> = {
  128: "€",
  130: "‚",
  131: "ƒ",
  132: "„",
  133: "…",
  134: "†",
  135: "‡",
  136: "ˆ",
  137: "‰",
  138: "Š",
  139: "‹",
  140: "Œ",
  142: "Ž",
  145: "‘",
  146: "’",
  147: "“",
  148: "”",
  149: "•",
  150: "–",
  151: "—",
  152: "˜",
  153: "™",
  154: "š",
  155: "›",
  156: "œ",
  158: "ž",
  159: "Ÿ",
}
const winAnsi = (code: number) =>
  code >= 0x20 && code < 0x7f
    ? String.fromCharCode(code)
    : code >= 0xa0
      ? String.fromCharCode(code)
      : (WIN_ANSI_HIGH[code] ?? "")
const GLYPH_NAMES: Record<string, string> = {
  space: " ",
  exclam: "!",
  quotedbl: '"',
  numbersign: "#",
  dollar: "$",
  percent: "%",
  ampersand: "&",
  quotesingle: "'",
  quoteright: "’",
  quoteleft: "‘",
  parenleft: "(",
  parenright: ")",
  asterisk: "*",
  plus: "+",
  comma: ",",
  hyphen: "-",
  minus: "−",
  period: ".",
  slash: "/",
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  colon: ":",
  semicolon: ";",
  less: "<",
  equal: "=",
  greater: ">",
  question: "?",
  at: "@",
  bracketleft: "[",
  backslash: "\\",
  bracketright: "]",
  asciicircum: "^",
  underscore: "_",
  grave: "`",
  braceleft: "{",
  bar: "|",
  braceright: "}",
  asciitilde: "~",
  bullet: "•",
  endash: "–",
  emdash: "—",
  ellipsis: "…",
  quotedblleft: "“",
  quotedblright: "”",
  degree: "°",
  plusminus: "±",
  multiply: "×",
  divide: "÷",
  mu: "µ",
  section: "§",
  paragraph: "¶",
  copyright: "©",
  registered: "®",
  trademark: "™",
  fi: "fi",
  fl: "fl",
  ff: "ff",
  ffi: "ffi",
  ffl: "ffl",
  nbspace: " ",
  sterling: "£",
  yen: "¥",
  Euro: "€",
  cent: "¢",
}
const glyphName = (name: string) => {
  if (GLYPH_NAMES[name] !== undefined) return GLYPH_NAMES[name]
  if (/^[A-Za-z]$/.test(name)) return name
  const uni = /^uni([0-9A-Fa-f]{4,})$/.exec(name) ?? /^u([0-9A-Fa-f]{4,6})$/.exec(name)
  if (uni?.[1]) return String.fromCodePoint(parseInt(uni[1].slice(0, 6), 16))
  return ""
}
const utf16be = (bytes: Uint8Array) => {
  const units: number[] = []
  for (let i = 0; i + 1 < bytes.length; i += 2)
    units.push(((bytes[i] as number) << 8) | (bytes[i + 1] as number))
  if (bytes.length % 2) units.push(bytes[bytes.length - 1] as number)
  return String.fromCharCode(...units)
}
const toCode = (bytes: Uint8Array) => bytes.reduce((acc, b) => acc * 256 + b, 0)

type CMap = { map: Map<number, string>; codeLength?: number }
const parseCMap = (data: Uint8Array): CMap => {
  const lexer = new Lexer(data)
  const map = new Map<number, string>()
  let codeLength: number | undefined
  for (let token = lexer.token(); token !== undefined; token = lexer.token()) {
    if (!(token instanceof Keyword)) continue
    if (token.word === "begincodespacerange") {
      const lo = lexer.token()
      if (lo instanceof Uint8Array && codeLength === undefined) codeLength = lo.length
    } else if (token.word === "beginbfchar") {
      for (;;) {
        const src = lexer.token()
        if (!(src instanceof Uint8Array)) break
        const dst = lexer.value()
        if (dst instanceof Uint8Array) map.set(toCode(src), utf16be(dst))
        else if (dst instanceof Name) map.set(toCode(src), glyphName(dst.name))
      }
    } else if (token.word === "beginbfrange") {
      for (;;) {
        const lo = lexer.token()
        if (!(lo instanceof Uint8Array)) break
        const hi = lexer.token()
        const dst = lexer.value()
        if (!(hi instanceof Uint8Array)) break
        const start = toCode(lo)
        const end = Math.min(toCode(hi), start + 65535)
        if (Array.isArray(dst)) {
          dst.forEach((item, i) => {
            if (item instanceof Uint8Array && start + i <= end) map.set(start + i, utf16be(item))
          })
        } else if (dst instanceof Uint8Array && dst.length >= 2) {
          const prefix = dst.subarray(0, dst.length - 2)
          const last = ((dst[dst.length - 2] as number) << 8) | (dst[dst.length - 1] as number)
          for (let code = start; code <= end; code++)
            map.set(code, utf16be(prefix) + String.fromCharCode(last + code - start))
        }
      }
    }
  }
  return codeLength === undefined ? { map } : { map, codeLength }
}

type Font = {
  codes(bytes: Uint8Array): number[]
  text(code: number): string
  /** Advance in thousandths of an em. */
  width(code: number): number
  /** True when single-byte code 32 is a word space (Tw applies). */
  simple: boolean
}

const approximateWidth = (baseFont: string) => {
  // Approximations when a font declares no widths (the standard 14 fonts usually do not).
  if (/courier|mono/i.test(baseFont)) return (_code: number) => 600
  const serif = /times|serif|roman/i.test(baseFont) && !/sans/i.test(baseFont)
  return (code: number) => (code === 32 ? (serif ? 250 : 278) : serif ? 500 : 556)
}

const loadFont = async (pdf: PdfFile, font: Dict): Promise<Font> => {
  const subtype = nameOf(pdf.get(font, "Subtype"))
  const baseFont = nameOf(pdf.get(font, "BaseFont")) ?? ""
  const toUnicodeStream = pdf.get(font, "ToUnicode")
  const toUnicode =
    toUnicodeStream instanceof Stream
      ? await pdf.decode(toUnicodeStream).then((data) => (data ? parseCMap(data) : undefined))
      : undefined
  if (subtype === "Type0") {
    const descendants = pdf.get(font, "DescendantFonts")
    const cid = Array.isArray(descendants) ? pdf.resolve(descendants[0]) : undefined
    const cidFont = isDict(cid) ? cid : undefined
    const dw = num(pdf.get(cidFont, "DW"), 1000)
    const widths = new Map<number, number>()
    const w = pdf.get(cidFont, "W")
    if (Array.isArray(w)) {
      for (let i = 0; i < w.length; ) {
        const first = num(pdf.resolve(w[i]))
        const next = pdf.resolve(w[i + 1])
        if (Array.isArray(next)) {
          next.forEach((value, k) => {
            widths.set(first + k, num(pdf.resolve(value), dw))
          })
          i += 2
        } else {
          const last = num(next)
          const value = num(pdf.resolve(w[i + 2]), dw)
          for (let code = first; code <= last && code - first < 65536; code++)
            widths.set(code, value)
          i += 3
        }
      }
    }
    const length = toUnicode?.codeLength ?? 2
    return {
      simple: false,
      codes: (bytes) => {
        const out: number[] = []
        for (let i = 0; i + length <= bytes.length; i += length)
          out.push(toCode(bytes.subarray(i, i + length)))
        return out
      },
      // Without a ToUnicode CMap a CID is not text: such glyphs advance but carry no characters.
      text: (code) => toUnicode?.map.get(code) ?? "",
      width: (code) => widths.get(code) ?? dw,
    }
  }
  const table: string[] = []
  for (let code = 0; code < 256; code++) table[code] = winAnsi(code)
  const encoding = pdf.get(font, "Encoding")
  if (isDict(encoding)) {
    const differences = pdf.get(encoding, "Differences")
    if (Array.isArray(differences)) {
      let code = 0
      for (const item of differences) {
        const value = pdf.resolve(item)
        if (typeof value === "number") code = value
        else if (value instanceof Name) table[code++] = glyphName(value.name)
      }
    }
  }
  const firstChar = num(pdf.get(font, "FirstChar"))
  const widthsValue = pdf.get(font, "Widths")
  const widths = Array.isArray(widthsValue)
    ? widthsValue.map((v) => num(pdf.resolve(v)))
    : undefined
  const descriptor = pdf.get(font, "FontDescriptor")
  const missing = isDict(descriptor) ? num(pdf.get(descriptor, "MissingWidth"), 0) : 0
  const approximate = approximateWidth(baseFont)
  const matrix = pdf.get(font, "FontMatrix")
  const type3Scale =
    subtype === "Type3" && Array.isArray(matrix) ? num(pdf.resolve(matrix[0]), 0.001) * 1000 : 1
  return {
    simple: true,
    codes: (bytes) => [...bytes],
    text: (code) => toUnicode?.map.get(code) ?? table[code] ?? "",
    width: (code) => {
      const declared = widths?.[code - firstChar]
      if (declared !== undefined && declared > 0) return declared * type3Scale
      return missing > 0 ? missing : approximate(code)
    },
  }
}

// ---------------------------------------------------------------- content interpretation

type Matrix = [number, number, number, number, number, number]
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
]
const apply = (m: Matrix, x: number, y: number): [number, number] => [
  m[0] * x + m[2] * y + m[4],
  m[1] * x + m[3] * y + m[5],
]
const matrixOf = (values: unknown[]): Matrix | undefined =>
  values.length >= 6 && values.slice(0, 6).every((v) => typeof v === "number")
    ? (values.slice(0, 6) as Matrix)
    : undefined

type GraphicsState = {
  ctm: Matrix
  font?: Font | undefined
  fontSize: number
  charSpacing: number
  wordSpacing: number
  scale: number
  leading: number
  rise: number
}

class Interpreter {
  private readonly fonts = new Map<unknown, Promise<Font>>()
  constructor(
    private readonly pdf: PdfFile,
    readonly glyphs: PdfGlyph[],
  ) {}
  private font(resources: Dict | undefined, name: string) {
    const fonts = this.pdf.get(resources, "Font")
    if (!isDict(fonts)) return undefined
    const raw = fonts[name]
    const key = raw instanceof Ref ? raw.num : raw
    const dict = this.pdf.resolve(raw)
    if (!isDict(dict)) return undefined
    let font = this.fonts.get(key)
    if (!font) {
      font = loadFont(this.pdf, dict)
      this.fonts.set(key, font)
    }
    return font
  }
  async run(content: Uint8Array, resources: Dict | undefined, initial: GraphicsState, depth = 0) {
    const lexer = new Lexer(content)
    let gs: GraphicsState = { ...initial }
    const stack: GraphicsState[] = []
    let tm: Matrix = IDENTITY
    let tlm: Matrix = IDENTITY
    let operands: unknown[] = []
    const moveText = (tx: number, ty: number) => {
      tlm = multiply([1, 0, 0, 1, tx, ty], tlm)
      tm = tlm
    }
    const show = (bytes: Uint8Array) => {
      const font = gs.font
      if (!font) return
      for (const code of font.codes(bytes)) {
        const w0 = font.width(code) / 1000
        const trm = multiply(
          multiply([gs.fontSize * gs.scale, 0, 0, gs.fontSize, 0, gs.rise], tm),
          gs.ctm,
        )
        const [x0, y0] = apply(trm, 0, 0)
        const [x1] = apply(trm, w0, 0)
        const [ux, uy] = apply(trm, 0, 1)
        const size = Math.hypot(ux - x0, uy - y0)
        const text = font.text(code)
        if (text)
          this.glyphs.push({ text, x0: Math.min(x0, x1), x1: Math.max(x0, x1), baseline: y0, size })
        const space = font.simple && code === 32 && bytes.length > 0 ? gs.wordSpacing : 0
        const tx = (w0 * gs.fontSize + gs.charSpacing + space) * gs.scale
        tm = multiply([1, 0, 0, 1, tx, 0], tm)
      }
    }
    for (;;) {
      const token = lexer.token()
      if (token === undefined) break
      if (!(token instanceof Keyword)) {
        const value =
          token && typeof token === "object" && "delim" in token ? lexer.value(token) : token
        if (value && typeof value === "object" && "delim" in value) continue
        operands.push(value)
        continue
      }
      const op = token.word
      const args = operands
      operands = []
      switch (op) {
        case "q":
          stack.push({ ...gs })
          break
        case "Q":
          gs = stack.pop() ?? gs
          break
        case "cm": {
          const m = matrixOf(args)
          if (m) gs.ctm = multiply(m, gs.ctm)
          break
        }
        case "BT":
          tm = IDENTITY
          tlm = IDENTITY
          break
        case "Tf": {
          const name = args[0]
          if (name instanceof Name) {
            const font = this.font(resources, name.name)
            gs.font = font ? await font : undefined
          }
          gs.fontSize = num(args[1], gs.fontSize)
          break
        }
        case "Tc":
          gs.charSpacing = num(args[0])
          break
        case "Tw":
          gs.wordSpacing = num(args[0])
          break
        case "Tz":
          gs.scale = num(args[0], 100) / 100
          break
        case "TL":
          gs.leading = num(args[0])
          break
        case "Ts":
          gs.rise = num(args[0])
          break
        case "Td":
          moveText(num(args[0]), num(args[1]))
          break
        case "TD":
          gs.leading = -num(args[1])
          moveText(num(args[0]), num(args[1]))
          break
        case "Tm": {
          const m = matrixOf(args)
          if (m) {
            tm = m
            tlm = m
          }
          break
        }
        case "T*":
          moveText(0, -gs.leading)
          break
        case "Tj":
          if (args[0] instanceof Uint8Array) show(args[0])
          break
        case "'":
          moveText(0, -gs.leading)
          if (args[0] instanceof Uint8Array) show(args[0])
          break
        case '"':
          gs.wordSpacing = num(args[0])
          gs.charSpacing = num(args[1])
          moveText(0, -gs.leading)
          if (args[2] instanceof Uint8Array) show(args[2])
          break
        case "TJ":
          if (Array.isArray(args[0]))
            for (const item of args[0]) {
              if (item instanceof Uint8Array) show(item)
              else if (typeof item === "number")
                tm = multiply([1, 0, 0, 1, (-item / 1000) * gs.fontSize * gs.scale, 0], tm)
            }
          break
        case "Do": {
          if (depth >= 8 || !(args[0] instanceof Name)) break
          const xobjects = this.pdf.get(resources, "XObject")
          const xobject = isDict(xobjects) ? this.pdf.resolve(xobjects[args[0].name]) : undefined
          if (
            !(xobject instanceof Stream) ||
            nameOf(this.pdf.get(xobject.dict, "Subtype")) !== "Form"
          )
            break
          const data = await this.pdf.decode(xobject)
          if (!data) break
          const matrix = this.pdf.get(xobject.dict, "Matrix")
          const m = Array.isArray(matrix)
            ? matrixOf(matrix.map((v) => this.pdf.resolve(v)))
            : undefined
          const inner = this.pdf.get(xobject.dict, "Resources")
          await this.run(
            data,
            isDict(inner) ? inner : resources,
            { ...gs, ctm: m ? multiply(m, gs.ctm) : gs.ctm },
            depth + 1,
          )
          break
        }
        case "ID": {
          // Inline image data: skip to the EI that ends it.
          const b = lexer.bytes
          let at = lexer.pos + 1
          while (at < b.length - 1) {
            if (
              b[at] === 69 &&
              b[at + 1] === 73 &&
              WS.has(b[at - 1] as number) &&
              (at + 2 >= b.length || WS.has(b[at + 2] as number))
            )
              break
            at++
          }
          lexer.pos = at + 2
          break
        }
        default:
          break
      }
    }
  }
}

const boxOf = (
  pdf: PdfFile,
  value: Value | undefined,
): [number, number, number, number] | undefined => {
  const box = pdf.resolve(value)
  if (!Array.isArray(box) || box.length < 4) return undefined
  const [a, b, c, d] = box.slice(0, 4).map((v) => num(pdf.resolve(v)))
  return [
    Math.min(a ?? 0, c ?? 0),
    Math.min(b ?? 0, d ?? 0),
    Math.max(a ?? 0, c ?? 0),
    Math.max(b ?? 0, d ?? 0),
  ]
}

/** True when the bytes carry a `%PDF-` header in their first kilobyte. */
export const isPdf = (bytes: Uint8Array) =>
  latin1(bytes, 0, Math.min(bytes.length, 1024)).includes("%PDF-")

/** Read the page tree and every page's positioned glyphs. Undefined when no page is found. */
export const parsePdf = async (bytes: Uint8Array): Promise<PdfDocument | undefined> => {
  const pdf = new PdfFile(bytes)
  await pdf.load()
  type PageRef = { dict: Dict; resources: Dict | undefined; box: [number, number, number, number] }
  const pages: PageRef[] = []
  const seen = new Set<Dict>()
  const walk = (node: Dict, resources: Dict | undefined, box: PageRef["box"] | undefined) => {
    if (seen.has(node) || pages.length > 10000) return
    seen.add(node)
    const own = pdf.get(node, "Resources")
    const nextResources = isDict(own) ? own : resources
    const nextBox = boxOf(pdf, node.MediaBox) ?? box
    const kids = pdf.get(node, "Kids")
    if (nameOf(pdf.get(node, "Type")) === "Pages" || Array.isArray(kids)) {
      if (Array.isArray(kids))
        for (const kid of kids) {
          const child = pdf.resolve(kid)
          if (isDict(child)) walk(child, nextResources, nextBox)
        }
      return
    }
    pages.push({ dict: node, resources: nextResources, box: nextBox ?? [0, 0, 612, 792] })
  }
  const tree = pdf.get(pdf.root, "Pages")
  if (isDict(tree)) walk(tree, undefined, undefined)
  if (!pages.length)
    for (const value of pdf.objects.values())
      if (isDict(value) && nameOf(value.Type) === "Page")
        pages.push({
          dict: value,
          resources: isDict(pdf.get(value, "Resources"))
            ? (pdf.get(value, "Resources") as Dict)
            : undefined,
          box: boxOf(pdf, value.MediaBox) ?? [0, 0, 612, 792],
        })
  if (!pages.length) return undefined
  const out: PdfPage[] = []
  for (const page of pages) {
    const glyphs: PdfGlyph[] = []
    const contents = pdf.get(page.dict, "Contents")
    const parts = (Array.isArray(contents) ? contents : contents ? [contents] : [])
      .map((part) => pdf.resolve(part))
      .filter((part): part is Stream => part instanceof Stream)
    const decoded = await Promise.all(parts.map((part) => pdf.decode(part)))
    const joined = decoded
      .filter((part): part is Uint8Array => !!part)
      .flatMap((part) => [part, Uint8Array.of(10)])
    const content = new Uint8Array(joined.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of joined) {
      content.set(part, offset)
      offset += part.length
    }
    try {
      await new Interpreter(pdf, glyphs).run(content, page.resources, {
        ctm: IDENTITY,
        fontSize: 0,
        charSpacing: 0,
        wordSpacing: 0,
        scale: 1,
        leading: 0,
        rise: 0,
      })
    } catch {
      // A malformed content stream yields the glyphs read so far.
    }
    out.push({ box: page.box, glyphs })
  }
  return { pages: out }
}
