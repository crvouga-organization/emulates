import type { InvokeLambda, SendSqsMessage } from "./interpreter.js"

/** Drop trailing slashes without a regex, which would be quadratic on long runs of "/". */
const trimTrailingSlashes = (value: string): string => {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  return value.slice(0, end)
}

/** Options for the HTTP dispatchers that reach a sibling emulator (or AWS-compatible endpoint). */
export type HttpDispatchOptions = {
  /** Sent as `x-emulates-namespace`; omitted, the sibling answers from its default namespace. */
  namespace?: string
  /** Replace the global `fetch` (tests, proxies). */
  fetch?: typeof fetch
}

const base = (endpoint: string) => trimTrailingSlashes(endpoint)

const parse = (text: string): unknown => {
  if (!text.length) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** AWS writes codes as `Code`, `prefix#Code` or `Code:detail`; keep the bare code. */
const bareCode = (code: string) => code.split("#").at(-1)?.split(":")[0]?.trim() ?? ""

/**
 * The error a non-2xx AWS response stands for, named by its AWS error code so the interpreter
 * maps it to `Lambda.<code>` / `SQS.<code>`. The code comes from the `x-amzn-errortype` header,
 * else the body's `__type`, else its `Type` (Lambda's `User`/`Service` fault class is skipped).
 */
const awsError = (response: Response, body: unknown): Error => {
  const record = isRecord(body) ? body : {}
  const candidates = [
    response.headers.get("x-amzn-errortype"),
    typeof record.__type === "string" ? record.__type : undefined,
    typeof record.Type === "string" && record.Type !== "User" && record.Type !== "Service"
      ? record.Type
      : undefined,
  ]
  const code = candidates.map((each) => (each ? bareCode(each) : "")).find(Boolean)
  const message =
    typeof record.message === "string"
      ? record.message
      : typeof record.Message === "string"
        ? record.Message
        : typeof body === "string" && body
          ? body
          : `HTTP ${response.status} ${response.statusText}`.trim()
  const error = new Error(message)
  if (code) error.name = code
  return error
}

/**
 * An `invokeLambda` dispatcher that calls the Lambda `Invoke` API over HTTP at `endpoint`
 * (the Lambda emulator's URL, or any Lambda-compatible endpoint). The payload comes back parsed
 * from JSON (`undefined` when empty); `X-Amz-Function-Error` becomes `functionError`. A refused
 * invocation (unknown function, bad request) rejects with an Error named by its AWS error code.
 */
export const httpLambdaInvoker =
  (endpoint: string, options: HttpDispatchOptions = {}): InvokeLambda =>
  async ({ functionName, payload, invocationType }) => {
    const doFetch = options.fetch ?? fetch
    const response = await doFetch(
      `${base(endpoint)}/2015-03-31/functions/${encodeURIComponent(functionName)}/invocations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-amz-invocation-type": invocationType ?? "RequestResponse",
          ...(options.namespace ? { "x-emulates-namespace": options.namespace } : {}),
        },
        body: JSON.stringify(payload ?? {}),
      },
    )
    const body = parse(await response.text())
    if (response.status < 200 || response.status >= 300) throw awsError(response, body)
    const functionError = response.headers.get("x-amz-function-error") ?? undefined
    return {
      statusCode: response.status,
      payload: body,
      ...(functionError ? { functionError } : {}),
    }
  }

/**
 * A `sendSqsMessage` dispatcher that calls SQS `SendMessage` over the AWS JSON 1.0 protocol at
 * `endpoint` (the SQS emulator's URL, or any SQS-compatible endpoint). The queue is the one the
 * Task's `QueueUrl` names. A refused send rejects with an Error named by its AWS error code.
 */
export const httpSqsSender =
  (endpoint: string, options: HttpDispatchOptions = {}): SendSqsMessage =>
  async (input) => {
    const doFetch = options.fetch ?? fetch
    const response = await doFetch(`${base(endpoint)}/`, {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": "AmazonSQS.SendMessage",
        ...(options.namespace ? { "x-emulates-namespace": options.namespace } : {}),
      },
      body: JSON.stringify({
        QueueUrl: input.queueUrl,
        MessageBody: input.messageBody,
        ...(input.messageAttributes !== undefined
          ? { MessageAttributes: input.messageAttributes }
          : {}),
        ...(input.messageGroupId !== undefined ? { MessageGroupId: input.messageGroupId } : {}),
        ...(input.messageDeduplicationId !== undefined
          ? { MessageDeduplicationId: input.messageDeduplicationId }
          : {}),
        ...(input.delaySeconds !== undefined ? { DelaySeconds: input.delaySeconds } : {}),
      }),
    })
    const body = parse(await response.text())
    if (response.status < 200 || response.status >= 300) throw awsError(response, body)
    const record = isRecord(body) ? body : {}
    if (typeof record.MessageId !== "string" || typeof record.MD5OfMessageBody !== "string")
      throw new Error(
        `SendMessage answered without MessageId/MD5OfMessageBody: ${JSON.stringify(body)}`,
      )
    return {
      messageId: record.MessageId,
      md5OfMessageBody: record.MD5OfMessageBody,
      ...(typeof record.SequenceNumber === "string"
        ? { sequenceNumber: record.SequenceNumber }
        : {}),
    }
  }
