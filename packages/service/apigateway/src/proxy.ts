import type { ApiKey } from "./model.js"
import type { RouteMatch } from "./routing.js"

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const pad = (value: number) => String(value).padStart(2, "0")

/** `$context.requestTime`: `04/Mar/2020:19:15:17 +0000`. */
export const requestTime = (epochMs: number) => {
  const date = new Date(epochMs)
  return `${pad(date.getUTCDate())}/${MONTHS[date.getUTCMonth()]}/${date.getUTCFullYear()}:${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`
}

export const toBase64 = (bytes: Uint8Array) => {
  let binary = ""
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  return btoa(binary)
}

const fromBase64 = (value: string): Uint8Array | undefined => {
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    return bytes
  } catch {
    return undefined
  }
}

/** Whether `contentType` matches one of the API's binary media types (`*\/*`, `image/*`, exact). */
export const isBinaryMediaType = (contentType: string | null, binaryMediaTypes: string[]) => {
  if (!contentType) return false
  const type = (contentType.split(";")[0] ?? "").trim().toLowerCase()
  return binaryMediaTypes.some((given) => {
    const pattern = given.trim().toLowerCase()
    if (pattern === "*/*") return true
    if (pattern.endsWith("/*")) return type.startsWith(pattern.slice(0, -1))
    return pattern === type
  })
}

export type EventContext = {
  request: Request
  url: URL
  /** The path below the stage, `/pets/7`. */
  path: string
  restApiId: string
  stage: string
  stageVariables: Record<string, string> | undefined
  accountId: string
  region: string
  match: RouteMatch
  binaryMediaTypes: string[]
  requestId: string
  extendedRequestId: string
  now: number
  apiKey: ApiKey | undefined
}

/** The Lambda proxy integration input event (REST API, payload format 1.0). */
export const proxyEvent = async (context: EventContext) => {
  const { request, url, match } = context
  const headers: Record<string, string> = {}
  const multiValueHeaders: Record<string, string[]> = {}
  for (const [name, value] of request.headers) {
    if (name.startsWith("x-emulates-")) continue
    if (name === "set-cookie") continue
    headers[name] = value
    multiValueHeaders[name] = [value]
  }
  const cookies = request.headers.getSetCookie?.() ?? []
  if (cookies.length) {
    headers["set-cookie"] = cookies.at(-1) as string
    multiValueHeaders["set-cookie"] = cookies
  }
  const query: Record<string, string> = {}
  const multiQuery: Record<string, string[]> = {}
  for (const [name, value] of url.searchParams) {
    query[name] = value
    multiQuery[name] = [...(multiQuery[name] ?? []), value]
  }
  const raw =
    request.method === "GET" || request.method === "HEAD"
      ? new Uint8Array()
      : new Uint8Array(await request.arrayBuffer())
  const binary = isBinaryMediaType(request.headers.get("content-type"), context.binaryMediaTypes)
  const body = raw.length === 0 ? null : binary ? toBase64(raw) : new TextDecoder().decode(raw)
  const domainName = `${context.restApiId}.execute-api.${context.region}.amazonaws.com`
  const forwarded = request.headers.get("x-forwarded-for")
  return {
    resource: match.resource.path,
    path: context.path,
    httpMethod: request.method,
    headers: Object.keys(headers).length ? headers : null,
    multiValueHeaders: Object.keys(multiValueHeaders).length ? multiValueHeaders : null,
    queryStringParameters: Object.keys(query).length ? query : null,
    multiValueQueryStringParameters: Object.keys(multiQuery).length ? multiQuery : null,
    pathParameters: match.pathParameters,
    stageVariables:
      context.stageVariables && Object.keys(context.stageVariables).length
        ? context.stageVariables
        : null,
    requestContext: {
      resourceId: match.resource.id,
      resourcePath: match.resource.path,
      httpMethod: request.method,
      extendedRequestId: context.extendedRequestId,
      requestTime: requestTime(context.now),
      path: `/${context.stage}${context.path}`,
      accountId: context.accountId,
      protocol: "HTTP/1.1",
      stage: context.stage,
      domainPrefix: context.restApiId,
      requestTimeEpoch: context.now,
      requestId: context.requestId,
      identity: {
        cognitoIdentityPoolId: null,
        accountId: null,
        cognitoIdentityId: null,
        caller: null,
        apiKey: context.apiKey?.value ?? null,
        apiKeyId: context.apiKey?.id ?? null,
        sourceIp: forwarded?.split(",")[0]?.trim() || "127.0.0.1",
        principalOrgId: null,
        accessKey: null,
        cognitoAuthenticationType: null,
        cognitoAuthenticationProvider: null,
        userArn: null,
        userAgent: request.headers.get("user-agent"),
        user: null,
      },
      domainName,
      apiId: context.restApiId,
    },
    body,
    isBase64Encoded: body !== null && binary,
  }
}

const scalar = (value: unknown) =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean"

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

/**
 * Map a Lambda proxy result back to the HTTP response, or return why it is malformed (the
 * caller answers 502). `payload` is the function's result already parsed from JSON, as
 * `lambdaInvoker` hands it over; raw bytes are parsed here. A string is what a function that
 * returned a JSON string (for example `JSON.stringify(result)`) produces, and is malformed.
 */
export const proxyResponse = (
  payload: unknown,
  requestId: string,
): { response: Response } | { malformed: string } => {
  let value = payload
  if (value instanceof Uint8Array) {
    try {
      value = JSON.parse(new TextDecoder().decode(value))
    } catch {
      return { malformed: "the integration response is not JSON" }
    }
  }
  const result = record(value)
  if (!result) return { malformed: "the integration response is not a JSON object" }
  const status =
    typeof result.statusCode === "number"
      ? result.statusCode
      : typeof result.statusCode === "string" && /^\d+$/.test(result.statusCode)
        ? Number(result.statusCode)
        : Number.NaN
  if (!Number.isInteger(status) || status < 100 || status > 599)
    return { malformed: "statusCode is missing or not an HTTP status" }
  if (result.body !== undefined && result.body !== null && typeof result.body !== "string")
    return { malformed: "body is not a string" }
  if (result.isBase64Encoded !== undefined && typeof result.isBase64Encoded !== "boolean")
    return { malformed: "isBase64Encoded is not a boolean" }
  const single =
    result.headers === undefined || result.headers === null ? {} : record(result.headers)
  if (!single || !Object.values(single).every(scalar))
    return { malformed: "headers is not a map of strings" }
  const multi =
    result.multiValueHeaders === undefined || result.multiValueHeaders === null
      ? {}
      : record(result.multiValueHeaders)
  if (
    !multi ||
    !Object.values(multi).every((values) => Array.isArray(values) && values.every(scalar))
  )
    return { malformed: "multiValueHeaders is not a map of string lists" }
  const text = typeof result.body === "string" ? result.body : ""
  let body: Uint8Array | string = text
  if (result.isBase64Encoded === true) {
    const bytes = fromBase64(text)
    if (!bytes) return { malformed: "body is not valid base64" }
    body = bytes
  }
  const headers = new Headers()
  const multiNames = new Set(Object.keys(multi).map((name) => name.toLowerCase()))
  try {
    for (const [name, given] of Object.entries(single))
      if (!multiNames.has(name.toLowerCase())) headers.set(name, String(given))
    for (const [name, values] of Object.entries(multi))
      for (const given of values as unknown[]) headers.append(name, String(given))
  } catch {
    return { malformed: "a header name or value is not valid HTTP" }
  }
  if (!headers.has("content-type")) headers.set("content-type", "application/json")
  headers.set("x-amzn-requestid", requestId)
  const empty = status === 204 || status === 304 || (status >= 100 && status < 200)
  return {
    response: new Response(empty ? null : (body as BodyInit), { status, headers }),
  }
}
