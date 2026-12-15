import type { InvokeLambda } from "./model.js"

/** Drop trailing slashes without a regex, which would be quadratic on long runs of "/". */
const trimTrailingSlashes = (value: string): string => {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  return value.slice(0, end)
}

export type HttpLambdaInvokerOptions = {
  /** Sent as `x-emulates-namespace`. Default: none, so the Lambda emulator's default namespace. */
  namespace?: string
  /** The `fetch` the Invoke call goes through. Default: the global `fetch`. */
  fetch?: typeof fetch
}

/** `x-amzn-errortype: Code:http://...` and `__type: "namespace#Code"` both carry the bare code. */
const errorCode = (raw: string) => {
  const code = raw.split(":")[0] ?? raw
  return code.slice(code.lastIndexOf("#") + 1)
}

/**
 * An `invokeLambda` callback that calls the Lambda `Invoke` API over HTTP: point it at a Lambda
 * emulator (`emulates serve lambda`, a fleet sibling) or any Lambda-compatible endpoint.
 * `POST {endpoint}/2015-03-31/functions/{functionName}/invocations` with the event as JSON; the
 * function ARN from the integration uri is accepted as the name. The payload comes back parsed from
 * JSON (`undefined` when empty) and `X-Amz-Function-Error` as `functionError`. A non-2xx answer
 * (unknown function, throttling) rejects with an `Error` whose `name` is the AWS error code.
 */
export const httpLambdaInvoker = (
  endpoint: string,
  options: HttpLambdaInvokerOptions = {},
): InvokeLambda => {
  const base = trimTrailingSlashes(endpoint)
  const send = options.fetch ?? fetch
  return async ({ functionName, payload, invocationType }) => {
    const response = await send(
      `${base}/2015-03-31/functions/${encodeURIComponent(functionName)}/invocations`,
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
    const text = await response.text()
    let parsed: unknown
    if (text.length) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = text
      }
    }
    if (response.status < 200 || response.status > 299) {
      const body = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>
      const typed = (key: string) => (typeof body[key] === "string" ? body[key] : undefined)
      const code =
        response.headers.get("x-amzn-errortype") ??
        typed("__type") ??
        typed("code") ??
        typed("Type") ??
        "ServiceException"
      const message =
        typed("message") ??
        typed("Message") ??
        (typeof parsed === "string" ? parsed : undefined) ??
        `Lambda Invoke answered ${response.status}`
      const error = new Error(message)
      error.name = errorCode(code)
      throw error
    }
    const functionError = response.headers.get("x-amz-function-error")
    return {
      statusCode: response.status,
      payload: parsed,
      ...(functionError ? { functionError } : {}),
    }
  }
}
