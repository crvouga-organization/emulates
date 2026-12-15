/// <reference types="node" />
import { deflateSync } from "node:zlib"

/** One page of a generated PDF: a raw content stream, optionally Flate-compressed. */
export type FixturePage = { content: string; compress?: boolean; mediaBox?: number[] }

const escapeText = (text: string) => text.replace(/[\\()]/g, (c) => `\\${c}`)

/** `BT /F1 <size> Tf <x> <y> Td (<text>) Tj ET` for each item: the simplest text layer. */
export const textAt = (items: { x: number; y: number; text: string; size?: number }[]) =>
  items
    .map(
      ({ x, y, text, size = 12 }) => `BT /F1 ${size} Tf ${x} ${y} Td (${escapeText(text)}) Tj ET`,
    )
    .join("\n")

/**
 * Build a small, valid PDF (catalog, page tree, a Helvetica font with WinAnsi encoding, one
 * content stream per page, a correct xref table) entirely in memory.
 */
export const buildPdf = (
  pages: FixturePage[],
  options: { widths?: boolean; type0Alphabet?: string } = {},
) => {
  const objects: (string | Uint8Array)[][] = []
  const add = (...parts: (string | Uint8Array)[]) => {
    objects.push(parts)
    return objects.length
  }
  const catalog = add("") // placeholder, filled below
  const pagesRoot = add("")
  const widths = options.widths
    ? ` /FirstChar 32 /LastChar 126 /Widths [${Array.from({ length: 95 }, (_, i) => (i === 0 ? 278 : 556)).join(" ")}]`
    : ""
  let font: number
  if (options.type0Alphabet) {
    // A composite font whose CIDs 1..n map to the alphabet only through its ToUnicode CMap.
    const chars = [...options.type0Alphabet]
    const cmap = [
      "/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
      "1 begincodespacerange <0000> <FFFF> endcodespacerange",
      `${chars.length} beginbfchar`,
      ...chars.map(
        (c, i) =>
          `<${(i + 1).toString(16).padStart(4, "0")}> <${c.charCodeAt(0).toString(16).padStart(4, "0")}>`,
      ),
      "endbfchar endcmap CMapName currentdict /CMap defineresource pop end end",
    ].join("\n")
    const toUnicode = add(`<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`)
    const descendant = add(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Fixture /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 500 /W [1 [600 600]] >>`,
    )
    font = add(
      `<< /Type /Font /Subtype /Type0 /BaseFont /Fixture /Encoding /Identity-H /DescendantFonts [${descendant} 0 R] /ToUnicode ${toUnicode} 0 R >>`,
    )
  } else
    font = add(
      `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding${widths} >>`,
    )
  const kids: number[] = []
  for (const page of pages) {
    const raw = new TextEncoder().encode(page.content)
    const data = page.compress ? new Uint8Array(deflateSync(raw)) : raw
    const stream = add(
      `<< /Length ${data.length}${page.compress ? " /Filter /FlateDecode" : ""} >>\nstream\n`,
      data,
      "\nendstream",
    )
    kids.push(
      add(
        `<< /Type /Page /Parent ${pagesRoot} 0 R /MediaBox [${(page.mediaBox ?? [0, 0, 612, 792]).join(" ")}] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${stream} 0 R >>`,
      ),
    )
  }
  objects[catalog - 1] = [`<< /Type /Catalog /Pages ${pagesRoot} 0 R >>`]
  objects[pagesRoot - 1] = [
    `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`,
  ]
  const chunks: Uint8Array[] = []
  let length = 0
  const push = (part: string | Uint8Array) => {
    const bytes = typeof part === "string" ? new TextEncoder().encode(part) : part
    chunks.push(bytes)
    length += bytes.length
  }
  push("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
  const offsets: number[] = []
  objects.forEach((parts, index) => {
    offsets.push(length)
    push(`${index + 1} 0 obj\n`)
    for (const part of parts) push(part)
    push("\nendobj\n")
  })
  const xref = length
  push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`)
  for (const offset of offsets) push(`${String(offset).padStart(10, "0")} 00000 n \n`)
  push(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  )
  const out = new Uint8Array(length)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

export const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")

/** Hex string of 2-byte CIDs for text in a `type0Alphabet` font. */
export const cids = (alphabet: string, text: string) =>
  `<${[...text].map((c) => (alphabet.indexOf(c) + 1).toString(16).padStart(4, "0")).join("")}>`
