import { describe, expect, test } from "bun:test"
import type { TextractS3Reader } from "./src/index.js"
import { createRuntime } from "./src/runtime.js"
import { base64, buildPdf, cids, textAt } from "./test/pdf.js"

type Block = {
  Id: string
  BlockType: string
  Text?: string
  Page?: number
  Confidence?: number
  TextType?: string
  RowIndex?: number
  ColumnIndex?: number
  Geometry?: {
    BoundingBox: { Width: number; Height: number; Left: number; Top: number }
    Polygon: { X: number; Y: number }[]
  }
  Relationships?: { Type: string; Ids: string[] }[]
}
type Body = Record<string, unknown> & {
  __type?: string
  JobId?: string
  JobStatus?: string
  NextToken?: string
  Blocks?: Block[]
  DocumentMetadata?: { Pages: number }
}

const call = async (
  runtime: ReturnType<typeof createRuntime>,
  operation: string,
  body: Record<string, unknown>,
) => {
  const response = await runtime.fetch(
    new Request("http://mock/", {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": `Textract.${operation}`,
      },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, body: (await response.json()) as Body }
}

// Page 1: an uncompressed content stream; page 2: a FlateDecode stream using TJ, T*, ' and Tm.
const labReport = buildPdf([
  {
    content: textAt([
      { x: 72, y: 720, text: "Lab Report" },
      { x: 72, y: 700, text: "Patient: Jane Doe" },
    ]),
  },
  {
    compress: true,
    content: [
      "BT /F1 10 Tf 14 TL 1 0 0 1 72 650 Tm [(Glu)-20(cose)] TJ T* (Sodium) Tj (Potassium) ' ET",
      "BT /F1 10 Tf 300 650 Td (95 mg/dL) Tj ET",
    ].join("\n"),
  },
])
const s3 =
  (objects: Record<string, Uint8Array>): TextractS3Reader =>
  async ({ bucket, key }) =>
    objects[`${bucket}/${key}`]
const lines = (blocks: Block[]) => blocks.filter((b) => b.BlockType === "LINE").map((b) => b.Text)

describe("Textract text detection and document-derived blocks (#1275)", () => {
  test("StartDocumentTextDetection / GetDocumentTextDetection share the job, token and pagination model", async () => {
    const runtime = createRuntime({ readS3Object: s3({ "docs/lab.pdf": labReport }) })
    const request = {
      DocumentLocation: { S3Object: { Bucket: "docs", Name: "lab.pdf" } },
      ClientRequestToken: "lab-1",
      JobTag: "lab",
    }
    const started = await call(runtime, "StartDocumentTextDetection", request)
    expect(started.status).toBe(200)
    const jobId = started.body.JobId as string
    expect((await call(runtime, "StartDocumentTextDetection", request)).body.JobId).toBe(jobId)
    expect(
      (await call(runtime, "StartDocumentTextDetection", { ...request, JobTag: "other" })).body
        .__type,
    ).toBe("IdempotentParameterMismatchException")
    expect((await call(runtime, "GetDocumentTextDetection", { JobId: jobId })).body).toEqual({
      JobStatus: "IN_PROGRESS",
    })
    // A text-detection job is not a document-analysis job.
    expect((await call(runtime, "GetDocumentAnalysis", { JobId: jobId })).body.__type).toBe(
      "InvalidJobIdException",
    )
    runtime.instance("default").transition(jobId, "SUCCEEDED")
    const seen: Block[] = []
    let token: string | undefined
    let calls = 0
    do {
      const page = await call(runtime, "GetDocumentTextDetection", {
        JobId: jobId,
        MaxResults: 4,
        ...(token ? { NextToken: token } : {}),
      })
      calls++
      expect(page.body.JobStatus).toBe("SUCCEEDED")
      expect(page.body.DocumentMetadata).toEqual({ Pages: 2 })
      expect(page.body.DetectDocumentTextModelVersion).toBe("1.0")
      expect(page.body.Blocks?.length).toBeLessThanOrEqual(4)
      seen.push(...(page.body.Blocks ?? []))
      token = page.body.NextToken
    } while (token)
    expect(calls).toBeGreaterThan(1)
    expect(lines(seen)).toEqual([
      "Lab Report",
      "Patient: Jane Doe",
      "Glucose",
      "95 mg/dL",
      "Sodium",
      "Potassium",
    ])
    const all = await call(runtime, "GetDocumentTextDetection", { JobId: jobId, MaxResults: 5000 })
    expect(all.body.Blocks).toEqual(seen)
    expect(all.body.NextToken).toBeUndefined()

    const sync = await call(runtime, "DetectDocumentText", {
      Document: {
        Bytes: base64(buildPdf([{ content: textAt([{ x: 72, y: 700, text: "One page" }]) }])),
      },
    })
    expect(sync.status).toBe(200)
    expect(sync.body.DocumentMetadata).toEqual({ Pages: 1 })
    expect(lines(sync.body.Blocks ?? [])).toEqual(["One page"])
    // Synchronous operations take single-page documents only.
    expect(
      (await call(runtime, "DetectDocumentText", { Document: { Bytes: base64(labReport) } })).body
        .__type,
    ).toBe("UnsupportedDocumentException")
  })

  test("documents come from Document.Bytes or an injected S3 reader, with AWS errors when absent", async () => {
    const single = buildPdf([{ content: textAt([{ x: 72, y: 700, text: "From S3" }]) }])
    const reads: unknown[] = []
    const runtime = createRuntime({
      readS3Object: async (input) => {
        reads.push(input)
        return input.key === "present.pdf" ? single : undefined
      },
    })
    const fromS3 = await call(runtime, "DetectDocumentText", {
      Document: { S3Object: { Bucket: "docs", Name: "present.pdf", Version: "v7" } },
    })
    expect(lines(fromS3.body.Blocks ?? [])).toEqual(["From S3"])
    expect(reads).toEqual([{ bucket: "docs", key: "present.pdf", version: "v7" }])
    const fromBytes = await call(runtime, "AnalyzeDocument", {
      Document: { Bytes: base64(single) },
      FeatureTypes: ["TABLES"],
    })
    expect(lines(fromBytes.body.Blocks ?? [])).toEqual(["From S3"])
    expect(fromBytes.body.AnalyzeDocumentModelVersion).toBe("1.0")
    for (const operation of ["DetectDocumentText", "AnalyzeDocument"]) {
      const missing = await call(runtime, operation, {
        Document: { S3Object: { Bucket: "docs", Name: "missing.pdf" } },
        FeatureTypes: ["FORMS"],
      })
      expect(missing).toMatchObject({ status: 400, body: { __type: "InvalidS3ObjectException" } })
    }
    expect(
      (
        await call(runtime, "StartDocumentTextDetection", {
          DocumentLocation: { S3Object: { Bucket: "docs", Name: "missing.pdf" } },
        })
      ).body.__type,
    ).toBe("InvalidS3ObjectException")
    expect(
      (
        await call(runtime, "DetectDocumentText", {
          Document: { Bytes: base64(new TextEncoder().encode("plain text, not a document")) },
        })
      ).body.__type,
    ).toBe("UnsupportedDocumentException")

    // No reader configured and no scripted corpus: a deterministic error, never invented text.
    const bare = createRuntime()
    const noReader = await call(bare, "StartDocumentTextDetection", {
      DocumentLocation: { S3Object: { Bucket: "docs", Name: "present.pdf" } },
    })
    expect(noReader.status).toBe(400)
    expect(noReader.body.__type).toBe("InvalidS3ObjectException")
    expect(String(noReader.body.message)).toContain("no readS3Object is configured")
  })

  test("PDF text layers become PAGE, LINE and WORD blocks with geometry and CHILD relationships", async () => {
    const runtime = createRuntime({ readS3Object: s3({ "docs/lab.pdf": labReport }) })
    const start = await call(runtime, "StartDocumentTextDetection", {
      DocumentLocation: { S3Object: { Bucket: "docs", Name: "lab.pdf" } },
    })
    runtime.instance("default").transition(start.body.JobId as string, "SUCCEEDED")
    const { body } = await call(runtime, "GetDocumentTextDetection", { JobId: start.body.JobId })
    const blocks = body.Blocks ?? []
    const byId = new Map(blocks.map((b) => [b.Id, b]))
    expect(blocks.map((b) => `${b.Page}:${b.BlockType}`)).toEqual([
      "1:PAGE",
      "1:LINE",
      "1:LINE",
      ...Array(5).fill("1:WORD"),
      "2:PAGE",
      ...Array(4).fill("2:LINE"),
      ...Array(5).fill("2:WORD"),
    ])
    for (const page of blocks.filter((b) => b.BlockType === "PAGE")) {
      expect(page.Geometry?.BoundingBox).toEqual({ Width: 1, Height: 1, Left: 0, Top: 0 })
      for (const id of page.Relationships?.[0]?.Ids ?? [])
        expect(byId.get(id)).toMatchObject({ BlockType: "LINE", Page: page.Page })
    }
    for (const line of blocks.filter((b) => b.BlockType === "LINE")) {
      expect(line.Confidence).toBe(99)
      const words = (line.Relationships?.[0]?.Ids ?? []).map((id) => byId.get(id))
      expect(words.map((w) => w?.Text).join(" ")).toBe(line.Text as string)
      expect(words.every((w) => w?.BlockType === "WORD" && w.TextType === "PRINTED")).toBe(true)
    }
    for (const block of blocks) {
      const box = block.Geometry?.BoundingBox
      expect(box).toBeDefined()
      for (const value of [box?.Left, box?.Top, box?.Width, box?.Height])
        expect(value).toBeGreaterThanOrEqual(0)
      expect((box?.Left ?? 0) + (box?.Width ?? 0)).toBeLessThanOrEqual(1)
      expect(block.Geometry?.Polygon).toHaveLength(4)
    }
    // Geometry follows the glyphs: "Lab Report" starts at x=72 of 612 and sits above line two.
    const [title, patient] = blocks.filter((b) => b.BlockType === "LINE")
    expect(title?.Geometry?.BoundingBox.Left).toBeCloseTo(72 / 612, 4)
    expect(title?.Geometry?.BoundingBox.Top).toBeCloseTo((792 - 720 - 12 * 0.8) / 792, 4)
    expect(title?.Geometry?.BoundingBox.Top).toBeLessThan(patient?.Geometry?.BoundingBox.Top ?? 0)
    // Deterministic: the same bytes give the same Ids.
    const again = await call(runtime, "DetectDocumentText", {
      Document: {
        Bytes: base64(buildPdf([{ content: textAt([{ x: 72, y: 700, text: "Same" }]) }])),
      },
    })
    const twice = await call(runtime, "DetectDocumentText", {
      Document: {
        Bytes: base64(buildPdf([{ content: textAt([{ x: 72, y: 700, text: "Same" }]) }])),
      },
    })
    expect(again.body.Blocks).toEqual(twice.body.Blocks)
    expect(again.body.Blocks?.[0]?.Id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    // Composite fonts decode through their ToUnicode CMap.
    const alphabet = "HbA1c 5.4%"
    const type0 = buildPdf(
      [{ content: `BT /F1 12 Tf 72 700 Td ${cids(alphabet, "HbA1c 5.4%")} Tj ET` }],
      { type0Alphabet: alphabet },
    )
    const decoded = await call(runtime, "DetectDocumentText", {
      Document: { Bytes: base64(type0) },
    })
    expect(lines(decoded.body.Blocks ?? [])).toEqual(["HbA1c 5.4%"])
  })

  test("scripted corpora override derivation; images and text-less PDFs give PAGE blocks only", async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const blank = buildPdf([{ content: "0 0 m 100 100 l S" }, { content: "", compress: true }])
    const runtime = createRuntime({
      readS3Object: s3({
        "docs/scan.png": png,
        "docs/blank.pdf": blank,
        "docs/lab.pdf": labReport,
      }),
      corpora: [
        {
          bucket: "docs",
          name: "scan.png",
          blocks: [
            { id: "p", blockType: "PAGE", page: 1 },
            { id: "l", blockType: "LINE", page: 1, text: "Scripted OCR", confidence: 91 },
          ],
        },
      ],
    })
    const scripted = await call(runtime, "DetectDocumentText", {
      Document: { S3Object: { Bucket: "docs", Name: "scan.png" } },
    })
    expect(lines(scripted.body.Blocks ?? [])).toEqual(["Scripted OCR"])
    const image = await call(runtime, "DetectDocumentText", { Document: { Bytes: base64(png) } })
    expect(image.status).toBe(200)
    expect(image.body.DocumentMetadata).toEqual({ Pages: 1 })
    expect(image.body.Blocks?.map((b) => b.BlockType)).toEqual(["PAGE"])
    const start = await call(runtime, "StartDocumentTextDetection", {
      DocumentLocation: { S3Object: { Bucket: "docs", Name: "blank.pdf" } },
    })
    runtime.instance("default").transition(start.body.JobId as string, "SUCCEEDED")
    const empty = await call(runtime, "GetDocumentTextDetection", { JobId: start.body.JobId })
    expect(empty.body.DocumentMetadata).toEqual({ Pages: 2 })
    expect(empty.body.Blocks?.map((b) => `${b.Page}:${b.BlockType}`)).toEqual(["1:PAGE", "2:PAGE"])
  })

  test("AnalyzeDocument TABLES derives TABLE and CELL blocks from column-aligned rows", async () => {
    const runtime = createRuntime({ jobDurationMs: 0 })
    const results = buildPdf(
      [
        {
          compress: true,
          content: textAt([
            { x: 72, y: 720, text: "Results", size: 14 },
            { x: 72, y: 690, text: "Test" },
            { x: 250, y: 690, text: "Value" },
            { x: 400, y: 690, text: "Range" },
            { x: 72, y: 674, text: "Glucose" },
            { x: 250, y: 674, text: "95 mg/dL" },
            { x: 400, y: 674, text: "70-99" },
            { x: 72, y: 658, text: "Sodium" },
            { x: 250, y: 658, text: "140 mmol/L" },
            { x: 400, y: 658, text: "135-145" },
          ]),
        },
      ],
      { widths: true },
    )
    const analyzed = await call(runtime, "AnalyzeDocument", {
      Document: { Bytes: base64(results) },
      FeatureTypes: ["TABLES"],
    })
    const blocks = analyzed.body.Blocks ?? []
    const byId = new Map(blocks.map((b) => [b.Id, b]))
    const tables = blocks.filter((b) => b.BlockType === "TABLE")
    expect(tables).toHaveLength(1)
    const page = blocks.find((b) => b.BlockType === "PAGE")
    expect(page?.Relationships?.[0]?.Ids).toContain(tables[0]?.Id as string)
    const cells = (tables[0]?.Relationships?.[0]?.Ids ?? []).map((id) => byId.get(id) as Block)
    const grid = cells.map((cell) => [
      cell.RowIndex,
      cell.ColumnIndex,
      (cell.Relationships?.[0]?.Ids ?? []).map((id) => byId.get(id)?.Text).join(" "),
    ])
    expect(grid).toEqual([
      [1, 1, "Test"],
      [1, 2, "Value"],
      [1, 3, "Range"],
      [2, 1, "Glucose"],
      [2, 2, "95 mg/dL"],
      [2, 3, "70-99"],
      [3, 1, "Sodium"],
      [3, 2, "140 mmol/L"],
      [3, 3, "135-145"],
    ])
    // Text detection never adds tables; jobDurationMs completes jobs without a manual transition.
    const detected = await call(runtime, "DetectDocumentText", {
      Document: { Bytes: base64(results) },
    })
    expect(detected.body.Blocks?.some((b) => b.BlockType === "TABLE")).toBe(false)
    const forms = await call(runtime, "AnalyzeDocument", {
      Document: { Bytes: base64(results) },
      FeatureTypes: ["FORMS"],
    })
    expect(forms.body.Blocks?.some((b) => b.BlockType === "TABLE")).toBe(false)
  })
})
