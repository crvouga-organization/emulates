import { type APIOptions, bootSqlite, sigV4AccessKeyId } from "@crvouga/emulates-service"
import { clearNamespace } from "@crvouga/emulates-sqlite"
import { deriveDocument } from "./document.js"
import { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
import {
  type TextractBlock,
  type TextractCorpus,
  type TextractJob,
  type TextractJobApi,
  type TextractJobStatus,
  TextractState,
} from "./state.js"

export type { DerivedDocument, DocumentFormat } from "./document.js"
export { deriveDocument, detectFormat, TEXT_LAYER_CONFIDENCE } from "./document.js"
export type { TextractRuntime, TextractRuntimeOptions } from "./runtime.js"
export { createRuntime, TEXTRACT_PRESETS } from "./runtime.js"
export { type HttpS3ReaderOptions, httpS3Reader } from "./s3-reader.js"
export type {
  TextractBlock,
  TextractCorpus,
  TextractJob,
  TextractJobApi,
  TextractJobStatus,
} from "./state.js"
export { document, operationIds, supportedOperationIds }
export const TEXTRACT_NAMESPACE = "textract"
export const accessKeyCredential = sigV4AccessKeyId
export type TextractNotification = {
  JobId: string
  Status: TextractJobStatus
  API: TextractJobApi
  JobTag?: string
  Timestamp: number
  DocumentLocation: { S3ObjectName: string; S3Bucket: string }
}
/**
 * Reads an object from S3 (typically the emulates S3 emulator) for `DocumentLocation.S3Object` and
 * `Document.S3Object`. Resolve `undefined` when the object does not exist.
 */
export type TextractS3Reader = (input: {
  bucket: string
  key: string
  version?: string
}) => Promise<Uint8Array | undefined>
export type TextractAPIOptions = APIOptions & {
  corpora?: readonly TextractCorpus[]
  onNotification?: (notification: TextractNotification) => void
  /** Reads S3 documents. Without it only seeded corpora and `Document.Bytes` can be analysed. */
  readS3Object?: TextractS3Reader
  /** When set, a job reports SUCCEEDED once this many mock-clock ms have passed since it started. */
  jobDurationMs?: number
}
const MODEL_VERSION = "1.0"
type Source = {
  location?: { bucket: string; name: string; version?: string }
  blocks: TextractBlock[]
  pages: number
  warnings?: Record<string, unknown>[]
  modelVersion: string
  pageSize?: number
}
const decodeBytes = (value: unknown): Uint8Array | undefined => {
  if (value instanceof Uint8Array) return value
  if (Array.isArray(value) && value.every((b) => Number.isInteger(b))) return Uint8Array.from(value)
  if (typeof value !== "string") return undefined
  try {
    const binary = atob(value.replace(/\s+/g, ""))
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out
  } catch {
    return undefined
  }
}
type Input = Record<string, unknown>
const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`
  if (value && typeof value === "object")
    return `{${Object.entries(value as Input)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`
  return JSON.stringify(value)
}
const copy = <T>(value: T): T => structuredClone(value)
const read = (input: Input, name: string) =>
  input[name] ??
  input[`${name[0]?.toUpperCase()}${name.slice(1)}`] ??
  Object.entries(input).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
const wire = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(wire)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value as Input).map(([key, item]) => [
      `${key[0]?.toUpperCase()}${key.slice(1)}`,
      wire(item),
    ]),
  )
}

export class TextractAPI {
  readonly state: TextractState
  private readonly sqlite
  private readonly namespace: string
  private readonly now: () => number
  constructor(private readonly options: TextractAPIOptions = {}) {
    this.sqlite = bootSqlite(options.sqlite)
    this.namespace = options.namespace ?? TEXTRACT_NAMESPACE
    this.now = options.now ?? Date.now
    this.state = new TextractState(this.sqlite, this.namespace)
    this.seed()
  }
  private seed() {
    for (const corpus of this.options.corpora ?? []) this.putCorpus(corpus)
  }
  async reset() {
    clearNamespace(this.sqlite, this.namespace)
    this.seed()
  }
  putCorpus(corpus: TextractCorpus) {
    const value = copy(corpus)
    this.state.corpora.insert(
      this.state.corpusId(corpus.bucket, corpus.name, corpus.version),
      value,
    )
    return value
  }
  private response(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amzn-requestid": this.state.ids.next("req-", 20),
      },
    })
  }
  private error(type: string, message: string) {
    return this.response({ __type: type, message }, 400)
  }
  private s3(input: unknown) {
    if (!input || typeof input !== "object") return undefined
    const object = read(input as Input, "s3Object")
    if (!object || typeof object !== "object") return undefined
    const value = object as Input
    const bucket = read(value, "bucket")
    const name = read(value, "name")
    const version = read(value, "version")
    if (typeof bucket !== "string" || typeof name !== "string") return undefined
    return {
      bucket,
      name,
      ...(typeof version === "string" ? { version } : {}),
    }
  }
  /**
   * The blocks for a document: a seeded corpus for the S3 location wins (the scripted override),
   * otherwise the bytes (inline, or read through `readS3Object`) are parsed.
   */
  private async source(
    documentInput: unknown,
    options: { tables: boolean; allowBytes: boolean; singlePage: boolean },
  ): Promise<Source | Response> {
    if (!documentInput || typeof documentInput !== "object")
      return this.error(
        "InvalidParameterException",
        options.allowBytes ? "Document is required" : "DocumentLocation.S3Object is required",
      )
    const rawBytes = options.allowBytes ? read(documentInput as Input, "bytes") : undefined
    const location = this.s3(documentInput)
    if (rawBytes !== undefined && location)
      return this.error(
        "InvalidParameterException",
        "Document must contain exactly one of Bytes or S3Object",
      )
    let bytes: Uint8Array | undefined
    if (rawBytes !== undefined) {
      bytes = decodeBytes(rawBytes)
      if (!bytes?.length)
        return this.error(
          "InvalidParameterException",
          "Document.Bytes must be base64-encoded bytes",
        )
    } else if (location) {
      const corpus = this.state.corpora.get(
        this.state.corpusId(location.bucket, location.name, location.version),
      )
      if (corpus)
        return {
          location,
          blocks: copy(corpus.blocks),
          pages:
            corpus.pages ?? Math.max(1, corpus.blocks.filter((b) => b.blockType === "PAGE").length),
          ...(corpus.warnings ? { warnings: copy(corpus.warnings) } : {}),
          modelVersion: corpus.modelVersion ?? MODEL_VERSION,
          ...(corpus.pageSize ? { pageSize: corpus.pageSize } : {}),
        }
      const reader = this.options.readS3Object
      if (!reader)
        return this.error(
          "InvalidS3ObjectException",
          `Unable to get object metadata from S3. emulates: no readS3Object is configured and no corpus is seeded for s3://${location.bucket}/${location.name}`,
        )
      bytes = await reader({
        bucket: location.bucket,
        key: location.name,
        ...(location.version ? { version: location.version } : {}),
      }).catch(() => undefined)
      if (!bytes)
        return this.error(
          "InvalidS3ObjectException",
          "Unable to get object metadata from S3. Check object key, region and/or access permissions.",
        )
    } else
      return this.error(
        "InvalidParameterException",
        options.allowBytes
          ? "Document must contain Bytes or S3Object"
          : "DocumentLocation.S3Object is required",
      )
    const derived = await deriveDocument(bytes, { tables: options.tables })
    if ("error" in derived) return this.error(derived.error, derived.message)
    if (options.singlePage && derived.pages > 1)
      return this.error(
        "UnsupportedDocumentException",
        "Request has unsupported document format: synchronous operations accept single-page documents",
      )
    return {
      ...(location ? { location } : {}),
      blocks: derived.blocks,
      pages: derived.pages,
      modelVersion: MODEL_VERSION,
    }
  }
  private notify(job: TextractJob) {
    if (job.status === "IN_PROGRESS" || !job.notificationChannel?.snsTopicArn) return
    this.options.onNotification?.({
      JobId: job.id,
      Status: job.status,
      API: job.api ?? "StartDocumentAnalysis",
      ...(job.jobTag ? { JobTag: job.jobTag } : {}),
      Timestamp: this.now(),
      DocumentLocation: {
        S3ObjectName: job.document.name,
        S3Bucket: job.document.bucket,
      },
    })
  }
  transition(
    id: string,
    status: Exclude<TextractJobStatus, "IN_PROGRESS">,
    statusMessage?: string,
  ) {
    const current = this.state.jobs.get(id)
    if (current?.status !== "IN_PROGRESS") return undefined
    const next: TextractJob = {
      ...current,
      status,
      ...(statusMessage ? { statusMessage } : {}),
    }
    this.state.jobs.insert(id, next)
    this.notify(next)
    return next
  }
  private result(
    api: TextractJobApi,
    input: {
      blocks: TextractBlock[]
      pages: number
      warnings?: Record<string, unknown>[]
      modelVersion: string
    },
  ) {
    return {
      DocumentMetadata: { Pages: input.pages },
      Blocks: wire(copy(input.blocks)),
      [api === "StartDocumentTextDetection"
        ? "DetectDocumentTextModelVersion"
        : "AnalyzeDocumentModelVersion"]: input.modelVersion,
      ...(input.warnings?.length ? { Warnings: wire(copy(input.warnings)) } : {}),
    }
  }
  private token(jobId: string, offset: number) {
    return btoa(JSON.stringify({ jobId, offset }))
  }
  private parseToken(token: unknown, jobId: string) {
    if (token === undefined) return 0
    if (typeof token !== "string") return undefined
    try {
      const decoded = JSON.parse(atob(token)) as { jobId?: unknown; offset?: unknown }
      return decoded.jobId === jobId &&
        Number.isInteger(decoded.offset) &&
        Number(decoded.offset) >= 0
        ? Number(decoded.offset)
        : undefined
    } catch {
      return undefined
    }
  }
  private featureTypes(input: Input) {
    const value = read(input, "featureTypes")
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : []
  }
  private async start(api: TextractJobApi, input: Input): Promise<Response> {
    const documentLocation = read(input, "documentLocation")
    const featureTypes = api === "StartDocumentAnalysis" ? this.featureTypes(input) : []
    if (!this.s3(documentLocation))
      return this.error("InvalidParameterException", "DocumentLocation.S3Object is required")
    if (api === "StartDocumentAnalysis" && !featureTypes.length)
      return this.error("InvalidParameterException", "FeatureTypes is required")
    const requestShape = {
      api,
      documentLocation,
      featureTypes: api === "StartDocumentAnalysis" ? read(input, "featureTypes") : undefined,
      jobTag: read(input, "jobTag"),
      notificationChannel: read(input, "notificationChannel"),
      outputConfig: read(input, "outputConfig"),
      kmsKeyId: read(input, "kmsKeyId"),
      adaptersConfig: read(input, "adaptersConfig"),
    }
    const fingerprint = stable(requestShape)
    const clientRequestToken =
      typeof read(input, "clientRequestToken") === "string"
        ? (read(input, "clientRequestToken") as string)
        : undefined
    const prior = clientRequestToken
      ? this.state.jobs
          .list({
            where: (job) =>
              job.clientRequestToken === clientRequestToken &&
              (job.api ?? "StartDocumentAnalysis") === api,
          })
          .map(({ value }) => value)[0]
      : undefined
    if (prior)
      return prior.requestFingerprint === fingerprint
        ? this.response({ JobId: prior.id })
        : this.error(
            "IdempotentParameterMismatchException",
            "Parameters differ from the previous request with this ClientRequestToken",
          )
    const source = await this.source(documentLocation, {
      tables: featureTypes.includes("TABLES"),
      allowBytes: false,
      singlePage: false,
    })
    if (source instanceof Response) return source
    const location = this.s3(documentLocation) as NonNullable<ReturnType<TextractAPI["s3"]>>
    const id = this.state.ids.next("job-", 48)
    const notification =
      read(input, "notificationChannel") && typeof read(input, "notificationChannel") === "object"
        ? (read(input, "notificationChannel") as Input)
        : undefined
    const job: TextractJob = {
      id,
      api,
      status: "IN_PROGRESS",
      document: location,
      featureTypes,
      requestFingerprint: fingerprint,
      blocks: source.blocks,
      pages: source.pages,
      ...(source.warnings ? { warnings: source.warnings } : {}),
      modelVersion: source.modelVersion,
      ...(source.pageSize ? { pageSize: source.pageSize } : {}),
      ...(clientRequestToken ? { clientRequestToken } : {}),
      ...(typeof read(input, "jobTag") === "string"
        ? { jobTag: read(input, "jobTag") as string }
        : {}),
      ...(notification
        ? {
            notificationChannel: {
              ...(typeof read(notification, "roleArn") === "string"
                ? { roleArn: read(notification, "roleArn") as string }
                : {}),
              ...(typeof read(notification, "snsTopicArn") === "string"
                ? { snsTopicArn: read(notification, "snsTopicArn") as string }
                : {}),
            },
          }
        : {}),
      createdAt: this.now(),
    }
    this.state.jobs.insert(id, job)
    return this.response({ JobId: id })
  }
  private get(api: TextractJobApi, input: Input): Response {
    const jobId = read(input, "jobId")
    if (typeof jobId !== "string")
      return this.error("InvalidParameterException", "JobId is required")
    let job = this.state.jobs.get(jobId)
    if (!job || (job.api ?? "StartDocumentAnalysis") !== api)
      return this.error("InvalidJobIdException", "The specified JobId is invalid")
    const duration = this.options.jobDurationMs
    if (
      job.status === "IN_PROGRESS" &&
      duration !== undefined &&
      this.now() >= job.createdAt + duration
    )
      job = this.transition(job.id, "SUCCEEDED") ?? job
    if (job.status === "IN_PROGRESS") return this.response({ JobStatus: job.status })
    const offset = this.parseToken(read(input, "nextToken"), job.id)
    if (offset === undefined)
      return this.error("InvalidParameterException", "NextToken is invalid for this job")
    const requested = Number(read(input, "maxResults") ?? job.pageSize ?? 1000)
    if (!Number.isInteger(requested) || requested < 1)
      return this.error("InvalidParameterException", "MaxResults must be a positive integer")
    // Textract caps MaxResults at 1,000 rather than rejecting larger values.
    const limit = Math.min(requested, 1000)
    const blocks = job.status === "FAILED" ? [] : job.blocks.slice(offset, offset + limit)
    const nextOffset = offset + blocks.length
    return this.response({
      JobStatus: job.status,
      ...(job.statusMessage ? { StatusMessage: job.statusMessage } : {}),
      ...this.result(api, {
        blocks,
        pages: job.pages,
        ...(job.warnings ? { warnings: job.warnings } : {}),
        modelVersion: job.modelVersion,
      }),
      ...(job.status !== "FAILED" && nextOffset < job.blocks.length
        ? { NextToken: this.token(job.id, nextOffset) }
        : {}),
    })
  }
  private async detect(api: TextractJobApi, input: Input): Promise<Response> {
    const featureTypes = this.featureTypes(input)
    if (api === "StartDocumentAnalysis" && !featureTypes.length)
      return this.error("InvalidParameterException", "FeatureTypes is required")
    const source = await this.source(read(input, "document"), {
      tables: featureTypes.includes("TABLES"),
      allowBytes: true,
      singlePage: true,
    })
    if (source instanceof Response) return source
    return this.response(this.result(api, source))
  }
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST")
      return this.error("InvalidParameterException", "Only POST is supported")
    const operation = (request.headers.get("x-amz-target") ?? "").split(".").at(-1) ?? ""
    const input = (await request.json().catch(() => ({}))) as Input
    switch (operation) {
      case "AnalyzeDocument":
        return this.detect("StartDocumentAnalysis", input)
      case "DetectDocumentText":
        return this.detect("StartDocumentTextDetection", input)
      case "StartDocumentAnalysis":
      case "StartDocumentTextDetection":
        return this.start(operation, input)
      case "GetDocumentAnalysis":
        return this.get("StartDocumentAnalysis", input)
      case "GetDocumentTextDetection":
        return this.get("StartDocumentTextDetection", input)
      default:
        return this.error("InvalidParameterException", `Unknown operation ${operation}`)
    }
  }
}
