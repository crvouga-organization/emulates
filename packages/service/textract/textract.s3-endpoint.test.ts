import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { httpS3Reader } from "./src/index.js"
import { createRuntime } from "./src/runtime.js"
import { serveTarget } from "./src/server.js"
import { buildPdf, textAt } from "./test/pdf.js"

/**
 * A path-style S3 stand-in that answers like the emulates S3 emulator does to unsigned GETs:
 * object bytes, `x-amz-version-id`, and S3's XML errors. (Services do not import each other, so
 * the real S3 emulator is not started here.)
 */
type Seen = { path: string; versionId: string | null; namespace: string | null; auth: boolean }
const objects = new Map<string, { version: string; body: Uint8Array<ArrayBuffer> }[]>()
const seen: Seen[] = []
const xmlError = (status: number, code: string) =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code><Message>${code}</Message></Error>`,
    { status, headers: { "content-type": "application/xml" } },
  )
let s3: ReturnType<typeof Bun.serve>
let endpoint: string
beforeAll(() => {
  s3 = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url)
      seen.push({
        path: url.pathname,
        versionId: url.searchParams.get("versionId"),
        namespace: request.headers.get("x-emulates-namespace"),
        auth: request.headers.has("authorization"),
      })
      const [, bucket = "", ...rest] = url.pathname.split("/")
      if (bucket === "broken") return xmlError(500, "InternalError")
      if (bucket === "locked") return xmlError(403, "AccessDenied")
      const key = rest.map(decodeURIComponent).join("/")
      const versions = objects.get(`${decodeURIComponent(bucket)}/${key}`)
      if (!versions)
        return xmlError(
          404,
          [...objects.keys()].some((k) => k.startsWith(`${bucket}/`))
            ? "NoSuchKey"
            : "NoSuchBucket",
        )
      const wanted = url.searchParams.get("versionId")
      const object = wanted ? versions.find((v) => v.version === wanted) : versions.at(-1)
      if (!object) return xmlError(404, "NoSuchVersion")
      return new Response(object.body, { headers: { "x-amz-version-id": object.version } })
    },
  })
  endpoint = `http://127.0.0.1:${s3.port}`
})
afterAll(() => s3.stop(true))
afterEach(() => {
  objects.clear()
  seen.length = 0
})

const put = (bucket: string, key: string, version: string, body: Uint8Array) =>
  objects.set(`${bucket}/${key}`, [
    ...(objects.get(`${bucket}/${key}`) ?? []),
    { version, body: new Uint8Array(body) },
  ])
const pdf = (text: string) => buildPdf([{ content: textAt([{ x: 72, y: 700, text }]) }])

type Runtime = Awaited<ReturnType<typeof serveTarget.create>>
const call = async (runtime: Runtime, operation: string, body: Record<string, unknown>) => {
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
  return {
    status: response.status,
    body: (await response.json()) as {
      __type?: string
      JobId?: string
      JobStatus?: string
      Blocks?: { BlockType: string; Text?: string }[]
    },
  }
}
const detect = async (runtime: Runtime, S3Object: Record<string, string>) => {
  const started = await call(runtime, "StartDocumentTextDetection", {
    DocumentLocation: { S3Object },
  })
  if (started.status !== 200) return started
  await runtime.fetch(
    new Request(`http://mock/__admin/jobs/${started.body.JobId}/transition`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "SUCCEEDED" }),
    }),
  )
  return call(runtime, "GetDocumentTextDetection", { JobId: started.body.JobId })
}
const lines = (result: Awaited<ReturnType<typeof detect>>) =>
  (result.body.Blocks ?? []).filter((b) => b.BlockType === "LINE").map((b) => b.Text)
const COMMON = { adminKey: undefined, seed: undefined, onLog: undefined }

describe("reading S3Object documents from an S3 endpoint over HTTP", () => {
  test("StartDocumentTextDetection reads the PDF with an unsigned path-style GET and yields its LINEs", async () => {
    put("lab-docs", "reports/2026/blood work+1.pdf", "v1", pdf("Glucose 95 mg/dL"))
    const runtime = createRuntime({ readS3Object: httpS3Reader(`${endpoint}/`) })
    const result = await detect(runtime, {
      Bucket: "lab-docs",
      Name: "reports/2026/blood work+1.pdf",
    })
    expect(result.body.JobStatus).toBe("SUCCEEDED")
    expect(lines(result)).toEqual(["Glucose 95 mg/dL"])
    // Each key segment is encoded, the slashes kept; no version, namespace or signature is sent.
    expect(seen).toEqual([
      {
        path: "/lab-docs/reports/2026/blood%20work%2B1.pdf",
        versionId: null,
        namespace: null,
        auth: false,
      },
    ])
  })

  test("a missing key or bucket answers InvalidS3ObjectException", async () => {
    put("lab-docs", "present.pdf", "v1", pdf("Present"))
    const runtime = createRuntime({ readS3Object: httpS3Reader(endpoint) })
    for (const S3Object of [
      { Bucket: "lab-docs", Name: "missing.pdf" },
      { Bucket: "no-bucket", Name: "present.pdf" },
    ]) {
      const missing = await detect(runtime, S3Object)
      expect(missing).toMatchObject({ status: 400, body: { __type: "InvalidS3ObjectException" } })
    }
  })

  test("S3Object.Version is passed through as versionId", async () => {
    put("lab-docs", "lab.pdf", "v1", pdf("First draft"))
    put("lab-docs", "lab.pdf", "v2", pdf("Final"))
    const runtime = createRuntime({ readS3Object: httpS3Reader(endpoint) })
    expect(
      lines(await detect(runtime, { Bucket: "lab-docs", Name: "lab.pdf", Version: "v1" })),
    ).toEqual(["First draft"])
    expect(lines(await detect(runtime, { Bucket: "lab-docs", Name: "lab.pdf" }))).toEqual(["Final"])
    expect(seen.map((s) => s.versionId)).toEqual(["v1", null])
  })

  test("the reader sends the namespace, resolves undefined on 404 and throws on other failures", async () => {
    put("lab-docs", "a.pdf", "v1", pdf("A"))
    const read = httpS3Reader(endpoint, { namespace: "tenant-a" })
    expect(await read({ bucket: "lab-docs", key: "a.pdf" })).toBeInstanceOf(Uint8Array)
    expect(await read({ bucket: "lab-docs", key: "a.pdf", version: "v9" })).toBeUndefined()
    expect(await read({ bucket: "lab-docs", key: "gone.pdf" })).toBeUndefined()
    expect(seen.map((s) => s.namespace)).toEqual(["tenant-a", "tenant-a", "tenant-a"])
    await expect(read({ bucket: "broken", key: "a.pdf" })).rejects.toThrow("500 InternalError")
    await expect(read({ bucket: "locked", key: "a.pdf" })).rejects.toThrow("403 AccessDenied")
    // A custom fetch is used instead of the global one.
    const urls: string[] = []
    const custom = httpS3Reader("http://s3.test", {
      fetch: (async (input: string | URL | Request) => {
        urls.push(String(input))
        return new Response(new Uint8Array([1, 2]))
      }) as typeof fetch,
    })
    expect(await custom({ bucket: "b", key: "x/y z", version: "v 1" })).toEqual(
      new Uint8Array([1, 2]),
    )
    expect(urls).toEqual(["http://s3.test/b/x/y%20z?versionId=v%201"])
  })
})

describe("serveTarget --s3-endpoint / EMULATES_S3_ENDPOINT", () => {
  const saved = process.env.EMULATES_S3_ENDPOINT
  afterEach(() => {
    if (saved === undefined) delete process.env.EMULATES_S3_ENDPOINT
    else process.env.EMULATES_S3_ENDPOINT = saved
  })

  test("declares the flag", () => {
    expect(serveTarget.options?.["s3-endpoint"]).toMatchObject({ type: "string", value: "<url>" })
  })

  test("the flag wires an HTTP reader into the served runtime", async () => {
    delete process.env.EMULATES_S3_ENDPOINT
    put("lab-docs", "lab.pdf", "v1", pdf("From the flag"))
    const runtime = await serveTarget.create({ "s3-endpoint": endpoint }, COMMON)
    expect(lines(await detect(runtime, { Bucket: "lab-docs", Name: "lab.pdf" }))).toEqual([
      "From the flag",
    ])
  })

  test("the env var is the fallback, and the flag wins over it", async () => {
    put("lab-docs", "lab.pdf", "v1", pdf("From the env"))
    process.env.EMULATES_S3_ENDPOINT = endpoint
    const fromEnv = await serveTarget.create({}, COMMON)
    expect(lines(await detect(fromEnv, { Bucket: "lab-docs", Name: "lab.pdf" }))).toEqual([
      "From the env",
    ])
    process.env.EMULATES_S3_ENDPOINT = "http://127.0.0.1:1"
    const flagWins = await serveTarget.create({ "s3-endpoint": endpoint }, COMMON)
    expect(lines(await detect(flagWins, { Bucket: "lab-docs", Name: "lab.pdf" }))).toEqual([
      "From the env",
    ])
  })

  test("without either, S3 documents still answer the no-reader error", async () => {
    delete process.env.EMULATES_S3_ENDPOINT
    const runtime = await serveTarget.create({}, COMMON)
    const result = await detect(runtime, { Bucket: "lab-docs", Name: "lab.pdf" })
    expect(result.body.__type).toBe("InvalidS3ObjectException")
    expect(JSON.stringify(result.body)).toContain("no readS3Object is configured")
  })
})
