/**
 * Turn the bytes of a submitted document into Textract blocks.
 *
 * PDFs with a text layer yield PAGE, LINE and WORD blocks (and TABLE/CELL blocks for aligned rows
 * when TABLES is requested) placed from the glyph positions. Images, and PDFs without a text layer,
 * yield PAGE blocks only: the emulator does no OCR. Everything is deterministic: the same bytes
 * produce the same blocks and Ids.
 */
import { isPdf, type PdfGlyph, type PdfPage, parsePdf } from "./pdf.js"
import type { TextractBlock } from "./state.js"

export type DocumentFormat = "PDF" | "PNG" | "JPEG" | "TIFF"
export type DerivedDocument = { format: DocumentFormat; pages: number; blocks: TextractBlock[] }
export type DeriveError = {
  error: "UnsupportedDocumentException" | "BadDocumentException"
  message: string
}

/** Fixed confidence for text read from a PDF text layer (best guess, not oracle-verified). */
export const TEXT_LAYER_CONFIDENCE = 99

export const detectFormat = (bytes: Uint8Array): DocumentFormat | undefined => {
  if (isPdf(bytes)) return "PDF"
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "PNG"
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "JPEG"
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a)
  )
    return "TIFF"
  return undefined
}

const tiffPages = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const little = bytes[0] === 0x49
  let offset = view.getUint32(4, little)
  let pages = 0
  const seen = new Set<number>()
  while (offset > 0 && offset + 2 <= bytes.length && !seen.has(offset) && pages < 10000) {
    seen.add(offset)
    pages++
    const entries = view.getUint16(offset, little)
    const next = offset + 2 + entries * 12
    if (next + 4 > bytes.length) break
    offset = view.getUint32(next, little)
  }
  return Math.max(1, pages)
}

// FNV-1a, four lanes, shaped as a UUID so Ids look like Textract's.
const fnv = (text: string, seed: number) => {
  let hash = seed >>> 0
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash
}
const digest = (bytes: Uint8Array) => {
  let hash = 0x811c9dc5
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${hash.toString(16)}:${bytes.length}`
}
const uuid = (key: string) => {
  const hex = [0x811c9dc5, 0x2c9277b5, 0x5bd1e995, 0x9e3779b1]
    .map((seed) => fnv(key, seed).toString(16).padStart(8, "0"))
    .join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16] ?? "0", 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

type Box = { left: number; top: number; right: number; bottom: number }
const union = (boxes: Box[]): Box => ({
  left: Math.min(...boxes.map((b) => b.left)),
  top: Math.min(...boxes.map((b) => b.top)),
  right: Math.max(...boxes.map((b) => b.right)),
  bottom: Math.max(...boxes.map((b) => b.bottom)),
})
const clamp = (value: number) => Math.min(1, Math.max(0, value))
const round = (value: number) => Math.round(value * 1e6) / 1e6
const geometry = (box: Box) => {
  const left = round(clamp(box.left))
  const top = round(clamp(box.top))
  const right = round(clamp(box.right))
  const bottom = round(clamp(box.bottom))
  return {
    boundingBox: { width: round(right - left), height: round(bottom - top), left, top },
    polygon: [
      { x: left, y: top },
      { x: right, y: top },
      { x: right, y: bottom },
      { x: left, y: bottom },
    ],
  }
}
const FULL_PAGE: Box = { left: 0, top: 0, right: 1, bottom: 1 }

type Word = { text: string; box: Box; size: number; x0: number; x1: number; id?: string }
type Line = { words: Word[]; box: Box; id?: string }

// Layout thresholds in ems (best guess, not oracle-verified).
const SAME_BASELINE = 0.35
const WORD_GAP = 0.15
const LINE_GAP = 1.2

const layout = (page: PdfPage): Line[][] => {
  const [llx, lly, urx, ury] = page.box
  const width = urx - llx || 1
  const height = ury - lly || 1
  const glyphs = page.glyphs
    .filter((glyph) => glyph.size > 0)
    .sort((a, b) => b.baseline - a.baseline || a.x0 - b.x0)
  const rows: PdfGlyph[][] = []
  for (const glyph of glyphs) {
    const row = rows.at(-1)
    const anchor = row?.[0]
    if (
      row &&
      anchor &&
      Math.abs(anchor.baseline - glyph.baseline) <=
        SAME_BASELINE * Math.max(anchor.size, glyph.size)
    )
      row.push(glyph)
    else rows.push([glyph])
  }
  const boxOf = (glyph: PdfGlyph): Box => ({
    left: (glyph.x0 - llx) / width,
    right: (glyph.x1 - llx) / width,
    top: (ury - (glyph.baseline + 0.8 * glyph.size)) / height,
    bottom: (ury - (glyph.baseline - 0.2 * glyph.size)) / height,
  })
  return rows.map((row) => {
    row.sort((a, b) => a.x0 - b.x0)
    const words: Word[] = []
    let current: PdfGlyph[] = []
    const flush = () => {
      if (!current.length) return
      words.push({
        text: current.map((g) => g.text).join(""),
        box: union(current.map(boxOf)),
        size: Math.max(...current.map((g) => g.size)),
        x0: Math.min(...current.map((g) => g.x0)),
        x1: Math.max(...current.map((g) => g.x1)),
      })
      current = []
    }
    for (const glyph of row) {
      if (/^\s+$/u.test(glyph.text)) {
        flush()
        continue
      }
      const previous = current.at(-1)
      if (previous && glyph.x0 - previous.x1 > WORD_GAP * Math.max(previous.size, glyph.size))
        flush()
      current.push({ ...glyph, text: glyph.text.replace(/\s+/gu, "") })
    }
    flush()
    const lines: Line[] = []
    for (const word of words) {
      const line = lines.at(-1)
      const last = line?.words.at(-1)
      if (line && last && word.x0 - last.x1 <= LINE_GAP * Math.max(last.size, word.size)) {
        line.words.push(word)
        line.box = union([line.box, word.box])
      } else lines.push({ words: [word], box: word.box })
    }
    return lines
  })
}

type Table = { rows: Line[][] }
/**
 * Rows of two or more LINEs whose columns overlap the row above, column by column, form a table.
 * Best guess, not oracle-verified: Textract's table model also uses ruling lines, spans, headers
 * and titles, none of which this models.
 */
const tables = (rows: Line[][]): Table[] => {
  const found: Table[] = []
  let run: Line[][] = []
  const aligned = (a: Line[], b: Line[]) =>
    a.length === b.length &&
    a.every((line, i) => {
      const other = b[i] as Line
      return line.box.left < other.box.right && other.box.left < line.box.right
    })
  const close = () => {
    if (run.length >= 2) found.push({ rows: run })
    run = []
  }
  for (const row of rows) {
    if (row.length < 2) {
      close()
      continue
    }
    const previous = run.at(-1)
    if (previous && !aligned(previous, row)) close()
    run.push(row)
  }
  close()
  return found
}

const textBlocks = (
  pages: PdfPage[],
  options: { key: string; tables: boolean },
): TextractBlock[] => {
  const blocks: TextractBlock[] = []
  pages.forEach((pdfPage, index) => {
    const page = index + 1
    const rows = layout(pdfPage)
    const lines = rows.flat()
    let lineIndex = 0
    let wordIndex = 0
    for (const line of lines) {
      line.id = uuid(`${options.key}:line:${page}:${lineIndex++}`)
      for (const word of line.words) word.id = uuid(`${options.key}:word:${page}:${wordIndex++}`)
    }
    const found = options.tables ? tables(rows) : []
    const tableBlocks: TextractBlock[] = []
    found.forEach((table, tableIndex) => {
      const tableId = uuid(`${options.key}:table:${page}:${tableIndex}`)
      const cells: TextractBlock[] = []
      table.rows.forEach((row, rowIndex) => {
        row.forEach((line, columnIndex) => {
          cells.push({
            id: uuid(`${options.key}:cell:${page}:${tableIndex}:${rowIndex}:${columnIndex}`),
            blockType: "CELL",
            confidence: TEXT_LAYER_CONFIDENCE,
            rowIndex: rowIndex + 1,
            columnIndex: columnIndex + 1,
            rowSpan: 1,
            columnSpan: 1,
            geometry: geometry(line.box),
            relationships: [{ type: "CHILD", ids: line.words.map((w) => w.id as string) }],
            page,
          })
        })
      })
      tableBlocks.push(
        {
          id: tableId,
          blockType: "TABLE",
          confidence: TEXT_LAYER_CONFIDENCE,
          geometry: geometry(union(table.rows.flat().map((line) => line.box))),
          relationships: [{ type: "CHILD", ids: cells.map((cell) => cell.id) }],
          page,
        },
        ...cells,
      )
    })
    const children = [
      ...lines.map((line) => line.id as string),
      ...tableBlocks.filter((b) => b.blockType === "TABLE").map((b) => b.id),
    ]
    blocks.push({
      id: uuid(`${options.key}:page:${page}`),
      blockType: "PAGE",
      geometry: geometry(FULL_PAGE),
      ...(children.length ? { relationships: [{ type: "CHILD", ids: children }] } : {}),
      page,
    })
    for (const line of lines)
      blocks.push({
        id: line.id as string,
        blockType: "LINE",
        confidence: TEXT_LAYER_CONFIDENCE,
        text: line.words.map((w) => w.text).join(" "),
        geometry: geometry(line.box),
        relationships: [{ type: "CHILD", ids: line.words.map((w) => w.id as string) }],
        page,
      })
    for (const line of lines)
      for (const word of line.words)
        blocks.push({
          id: word.id as string,
          blockType: "WORD",
          confidence: TEXT_LAYER_CONFIDENCE,
          text: word.text,
          textType: "PRINTED",
          geometry: geometry(word.box),
          page,
        })
    blocks.push(...tableBlocks)
  })
  return blocks
}

const pageBlocks = (pages: number, key: string): TextractBlock[] =>
  Array.from({ length: pages }, (_, index) => ({
    id: uuid(`${key}:page:${index + 1}`),
    blockType: "PAGE",
    geometry: geometry(FULL_PAGE),
    page: index + 1,
  }))

/** Derive blocks from document bytes, or say why the document cannot be read. */
export const deriveDocument = async (
  bytes: Uint8Array,
  options: { tables?: boolean } = {},
): Promise<DerivedDocument | DeriveError> => {
  const format = detectFormat(bytes)
  if (!format)
    return {
      error: "UnsupportedDocumentException",
      message: "Request has unsupported document format",
    }
  const key = digest(bytes)
  if (format === "PDF") {
    const pdf = await parsePdf(bytes).catch(() => undefined)
    if (!pdf) return { error: "BadDocumentException", message: "Request has invalid document" }
    return {
      format,
      pages: pdf.pages.length,
      blocks: textBlocks(pdf.pages, { key, tables: options.tables ?? false }),
    }
  }
  const pages = format === "TIFF" ? tiffPages(bytes) : 1
  return { format, pages, blocks: pageBlocks(pages, key) }
}
