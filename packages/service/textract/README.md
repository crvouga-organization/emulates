# emulates/textract

> **Amazon Textract emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/textract).

Stateful Amazon Textract emulator for the official SDK v3 client. It models synchronous and asynchronous text detection and document analysis, PAGE/LINE/WORD blocks read from a PDF's text layer, connected block graphs, stable pagination, idempotency, and completion notifications.

## Install

```bash
npm install -D emulates
```

ESM only. Node 22+ or Bun 1.2+.

## Usage

```ts
import { AnalyzeDocumentCommand, TextractClient } from "@aws-sdk/client-textract"
import { createServer } from "emulates/textract/server"

// Test setup: start the emulator with a seeded document and point the SDK's endpoint at it.
const server = await createServer({
  corpora: [
    {
      bucket: "fixtures",
      name: "invoice.pdf",
      pages: 1,
      blocks: [{ id: "line-1", blockType: "LINE", page: 1, text: "Total due 42.00", confidence: 99 }],
    },
  ],
})
const textract = new TextractClient({
  endpoint: server.url,
  region: "us-east-1",
  credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
})

// Application code: the Textract SDK calls it already makes.
const analysis = await textract.send(
  new AnalyzeDocumentCommand({
    Document: { S3Object: { Bucket: "fixtures", Name: "invoice.pdf" } },
    FeatureTypes: ["FORMS"],
  }),
)
console.log(analysis.Blocks?.map((block) => block.Text)) // [ "Total due 42.00" ]

await server.close()
```

Point `TextractClient.endpoint` at `server.url` with fixture SigV4 credentials. Supported operations are DetectDocumentText, AnalyzeDocument, StartDocumentTextDetection, GetDocumentTextDetection, StartDocumentAnalysis, and GetDocumentAnalysis. Block records retain PAGE, LINE, WORD, KEY_VALUE_SET, TABLE, CELL, and SELECTION_ELEMENT graph fields including Geometry, Confidence, EntityTypes, Text, and Relationships.

### Documents read from S3 or bytes

Services do not import each other, so S3 access is injected: pass `readS3Object` and the emulator reads `DocumentLocation.S3Object` / `Document.S3Object` through it (for example from the emulates S3 emulator, or a map of fixture files). `Document.Bytes` is read directly.

```ts
import { readFile } from "node:fs/promises"
import {
  GetDocumentTextDetectionCommand,
  StartDocumentTextDetectionCommand,
  TextractClient,
} from "@aws-sdk/client-textract"
import { createServer } from "emulates/textract/server"

const server = await createServer({
  // Resolve undefined for a missing object: the call answers InvalidS3ObjectException.
  readS3Object: async ({ bucket, key }) =>
    bucket === "labs" ? new Uint8Array(await readFile(`fixtures/${key}`)) : undefined,
  // Jobs report SUCCEEDED once this much mock-clock time has passed (default: admin transition).
  jobDurationMs: 0,
})
const textract = new TextractClient({
  endpoint: server.url,
  region: "us-east-1",
  credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
})
const { JobId } = await textract.send(
  new StartDocumentTextDetectionCommand({
    DocumentLocation: { S3Object: { Bucket: "labs", Name: "report.pdf" } },
  }),
)
const result = await textract.send(new GetDocumentTextDetectionCommand({ JobId }))
console.log(result.Blocks?.filter((block) => block.BlockType === "LINE").map((block) => block.Text))

await server.close()
```

#### Reading from the emulates S3 emulator over HTTP

`httpS3Reader(endpoint, { namespace?, fetch? })` is a ready-made `readS3Object` for an S3-compatible endpoint such as the emulates S3 emulator. It sends an unsigned, path-style `GET {endpoint}/{bucket}/{key}` (each key segment percent-encoded, slashes kept), adds `?versionId=` when `S3Object.Version` is set and `x-emulates-namespace` when `namespace` is given. A 404 (`NoSuchKey`, `NoSuchBucket`, `NoSuchVersion`) resolves `undefined`, so the call answers `InvalidS3ObjectException`; any other failure throws, with the same result. The S3 emulator accepts unsigned requests in its default `lenient` authentication mode; a `strict` one refuses them.

```ts
import { createServer as createS3Server } from "emulates/s3/server"
import { httpS3Reader } from "emulates/textract"
import { createServer } from "emulates/textract/server"

const s3 = await createS3Server()
const textract = await createServer({ readS3Object: httpS3Reader(s3.url), jobDurationMs: 0 })
console.log(textract.url)

await textract.close()
await s3.close()
```

Under `emulates serve` or a fleet, where functions cannot be passed, use the `--s3-endpoint <url>` serve flag or the `EMULATES_S3_ENDPOINT` environment variable (the flag wins) to read documents from a sibling S3 emulator the same way:

```sh
emulates-textract serve --s3-endpoint http://127.0.0.1:8812
EMULATES_S3_ENDPOINT=http://127.0.0.1:8812 emulates-textract serve
```

Where the blocks come from, in order:

1. A seeded corpus for the S3 bucket, key and version (`corpora` or `POST /__admin/corpora`) is a scripted override and wins. Use it for scanned images and PDFs without a text layer.
2. Otherwise the document bytes are parsed. A PDF with a text layer yields, per page, one PAGE block, then its LINE blocks, then its WORD blocks, with Geometry (BoundingBox and a four-point Polygon, normalised 0..1 to the MediaBox), `Confidence: 99`, WORD `TextType: "PRINTED"`, `Page`, and CHILD relationships (PAGE → LINE, LINE → WORD). Ids are UUID-shaped hashes of the document bytes, so the same document always gives the same Ids.
3. A PNG, JPEG or TIFF, or a PDF with no text layer, yields PAGE blocks only (`DocumentMetadata.Pages` still counts every page): an empty but valid result, because there is no OCR.
4. With no corpus and no `readS3Object`, an S3 document answers `InvalidS3ObjectException` whose message says no reader is configured. It never invents text.

With `FeatureTypes` containing `TABLES`, rows of two or more LINEs whose columns overlap the row above form a TABLE with CELL children (`RowIndex`, `ColumnIndex`, spans of 1, CHILD → WORD). `FORMS`, `QUERIES`, `SIGNATURES` and `LAYOUT` add nothing derived; seed a corpus for KEY_VALUE_SET, SELECTION_ELEMENT and other analysis blocks.

The PDF reader is built in and dependency-free: it scans every indirect object (xref tables are not trusted), expands object streams, walks the page tree, inflates FlateDecode (and ASCIIHex/ASCII85) content streams, follows form XObjects, and interprets `BT/ET`, `Tf`, `Td`, `TD`, `Tm`, `T*`, `Tc`, `Tw`, `Tz`, `TL`, `Ts`, `Tj`, `TJ`, `'`, `"`, `q/Q` and `cm`. Text decodes through `/ToUnicode` CMaps, `/Differences` glyph names, or WinAnsi.

### Errors

- `InvalidS3ObjectException`: the reader resolved `undefined` or threw, or no reader and no corpus exist.
- `UnsupportedDocumentException`: the bytes are not PDF, PNG, JPEG or TIFF, or a synchronous call (DetectDocumentText, AnalyzeDocument) got a multi-page document.
- `BadDocumentException`: a `%PDF-` file with no readable page tree.
- `InvalidParameterException`: missing `Document`/`DocumentLocation.S3Object`, both `Bytes` and `S3Object`, bad base64, missing `FeatureTypes`, a foreign `NextToken`, or `MaxResults` below 1. `MaxResults` above 1,000 is capped at 1,000, as the API reference states.
- `InvalidJobIdException`: an unknown JobId, or a text-detection JobId passed to GetDocumentAnalysis (and the reverse).
- `IdempotentParameterMismatchException`: a reused `ClientRequestToken` with different parameters, per Start operation.

### Best guesses, not oracle-verified

These follow the API reference where it speaks and are otherwise best guesses, not oracle-verified against live Textract:

- Block order (PAGE, then its LINEs, then its WORDs, then TABLE and CELL blocks, page by page), and reading order: top to bottom by baseline, then left to right. Multi-column reading order is not modelled.
- Layout thresholds: glyphs within 0.35 em of a baseline share a row, a gap over 0.15 em starts a new WORD, and a gap over 1.2 em starts a new LINE on the same row.
- Glyph boxes span 0.8 em above to 0.2 em below the baseline. Widths come from `/Widths` or `/W`; fonts that declare none (the standard 14 fonts usually do not) are approximated at 0.556 em per glyph (0.5 for serif faces, 0.6 for Courier).
- `Confidence` is a fixed 99, and the model version is `"1.0"`.
- Error messages, and `UnsupportedDocumentException` for multi-page synchronous input.
- Cell geometry is the LINE's box, not the ruled cell.


## Controls

- `GET/POST /__admin/corpora` lists or seeds a block graph by S3 bucket, key, and optional version.
- `GET /__admin/jobs` and `GET /__admin/jobs/:id` inspect exact submitted jobs.
- `POST /__admin/jobs/:id/transition` moves a job to `SUCCEEDED`, `PARTIAL_SUCCESS`, or `FAILED`, with an optional `statusMessage`.
- `jobDurationMs` (runtime option) completes jobs as `SUCCEEDED` that long after they start on the mock clock; without it jobs stay `IN_PROGRESS` until transitioned.
- Corpus fixtures choose `pageSize` to force deterministic page boundaries and can contain low-confidence blocks, malformed relationships, and warnings.
- Fault presets are `throttled`, `throughput_exceeded`, and `unavailable`.

Terminal jobs with a NotificationChannel publish an SNS-compatible Textract status body through the shared webhook hub. The shared runtime also provides reset, clock, journal, metrics, faults, and namespace isolation.

## API

- `TextractAPI`, `TextractAPIOptions`, `TextractNotification`: handler and notification contract.
- `TextractS3Reader`: `(input: { bucket: string; key: string; version?: string }) => Promise<Uint8Array | undefined>`, the `readS3Object` option.
- `httpS3Reader`, `HttpS3ReaderOptions`: `httpS3Reader(endpoint: string, options?: { namespace?: string; fetch?: typeof fetch }): TextractS3Reader`, a reader that GETs objects from an S3 endpoint over HTTP.
- `deriveDocument`, `detectFormat`, `DerivedDocument`, `DocumentFormat`, `TEXT_LAYER_CONFIDENCE`: the document-to-blocks derivation on its own.
- `TextractBlock`, `TextractCorpus`, `TextractJob`, `TextractJobApi`, `TextractJobStatus`: fixtures and durable state.
- `createRuntime`, `TextractRuntime`, `TextractRuntimeOptions`: full emulates runtime and webhook hub.
- `TEXTRACT_NAMESPACE`, `TEXTRACT_PRESETS`, `accessKeyCredential`: constants and fault controls.
- `document`, `operationIds`, `supportedOperationIds`: generated OpenAPI metadata.
- `createServer`, `TextractServerOptions`, `DEFAULT_PORT`, `serveTarget` from `./server`: Node HTTP adapter and CLI integration.

## Deliberately not modelled

OCR of images or scanned pages, handwriting (`TextType: "HANDWRITING"`), rotated or vertical text, page `/Rotate`, encrypted PDFs, LZW/DCT/JBIG2 content streams, Type3 glyph procedures, CID fonts without a ToUnicode CMap, derived KEY_VALUE_SET/SELECTION_ELEMENT/QUERY/SIGNATURE/LAYOUT blocks, merged cells, table titles and headers, signed S3 access (`readS3Object` and `httpS3Reader` read through your code or unsigned HTTP), IAM evaluation, adapters, `OutputConfig` delivery, document size and page limits, billing, dashboards, and Textract operations outside the documented subset (expense, lending, ID analysis, adapters) are not modelled.

Official oracle: [Amazon Textract API Reference](https://docs.aws.amazon.com/textract/latest/dg/API_Reference.html).
