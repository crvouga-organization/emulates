import type { TextractS3Reader } from "./index.js"

/** Drop trailing slashes without a regex, which would be quadratic on long runs of "/". */
const trimTrailingSlashes = (value: string): string => {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  return value.slice(0, end)
}

export type HttpS3ReaderOptions = {
  /** Sent as `x-emulates-namespace`, to read from one namespace of a shared S3 emulator. */
  namespace?: string
  /** The fetch to use. Default: the global `fetch`. */
  fetch?: typeof fetch
}

const NOT_FOUND = new Set(["NoSuchKey", "NoSuchBucket", "NoSuchVersion"])

/**
 * A `readS3Object` that reads documents from an S3-compatible endpoint over HTTP, such as the
 * emulates S3 emulator: a path-style, unsigned `GET {endpoint}/{bucket}/{key}` (plus `versionId`).
 * The S3 emulator accepts unsigned requests in its default `lenient` authentication mode. A
 * missing bucket, key or version resolves `undefined`; any other failure throws.
 */
export const httpS3Reader = (
  endpoint: string,
  options: HttpS3ReaderOptions = {},
): TextractS3Reader => {
  const base = trimTrailingSlashes(endpoint)
  const fetcher = options.fetch ?? fetch
  return async ({ bucket, key, version }) => {
    const path = key.split("/").map(encodeURIComponent).join("/")
    const query = version !== undefined ? `?versionId=${encodeURIComponent(version)}` : ""
    const response = await fetcher(`${base}/${encodeURIComponent(bucket)}/${path}${query}`, {
      method: "GET",
      headers: options.namespace ? { "x-emulates-namespace": options.namespace } : {},
    })
    if (response.ok) return new Uint8Array(await response.arrayBuffer())
    const text = await response.text().catch(() => "")
    const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1]
    if (response.status === 404 && (code === undefined || NOT_FOUND.has(code))) return undefined
    throw new Error(
      `S3 GetObject s3://${bucket}/${key} at ${base} failed: ${response.status}${code ? ` ${code}` : ""}`,
    )
  }
}
