/**
 * Port of `botid@1.5.11` consumer logic (`checkBotId` + client challenge loader)
 * used as the acceptance oracle for `emulates/vercel-botid`.
 */

export type CheckBotIdOptions = {
  baseUrl: string
  vercelOidcToken?: string
  method?: string
  path?: string
  url?: string
  headers?: Record<string, string>
  checkLevel?: "basic" | "deepAnalysis"
  extraAllowedHosts?: string[]
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

export type BotIdVerificationResult = {
  isHuman: boolean
  isBot: boolean
  isVerifiedBot: boolean
  verifiedBotName?: string
  verifiedBotCategory?: string
  bypassed: boolean
  classificationReason?: string
  responseHeadersToSet?: Record<string, string>
}

export class BotIdError extends Error {
  readonly status: number
  readonly code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = "BotIdError"
    this.status = status
    if (code !== undefined) this.code = code
  }
}

export const checkBotId = async (options: CheckBotIdOptions): Promise<BotIdVerificationResult> => {
  const fetcher = options.fetch ?? fetch
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (options.vercelOidcToken !== undefined) {
    headers["x-vercel-oidc-token"] = options.vercelOidcToken
  }
  const base = options.baseUrl.replace(/\/+$/, "")
  const response = await fetcher(`${base}/v1/is-bot?v=3`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      method: options.method ?? "POST",
      ...(options.path === undefined ? {} : { path: options.path }),
      ...(options.url === undefined ? {} : { url: options.url }),
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...(options.checkLevel === undefined ? {} : { checkLevel: options.checkLevel }),
      ...(options.extraAllowedHosts === undefined
        ? {}
        : { extraAllowedHosts: options.extraAllowedHosts }),
    }),
  })
  if (!response.ok) {
    const errBody = (await response.json().catch(() => null)) as {
      error?: { code?: string; message?: string }
    } | null
    throw new BotIdError(
      response.status,
      errBody?.error?.message ?? `BotID check failed with status ${response.status}`,
      errBody?.error?.code,
    )
  }
  const data = (await response.json()) as {
    isBot: boolean
    isVerifiedBot: boolean
    verifiedBotName?: string
    verifiedBotCategory?: string
    bypassed?: boolean
    classificationReason?: string
    responseHeadersToSet?: Record<string, string>
  }
  return {
    isHuman: !data.isBot,
    isBot: data.isBot,
    isVerifiedBot: data.isVerifiedBot,
    ...(data.verifiedBotName === undefined ? {} : { verifiedBotName: data.verifiedBotName }),
    ...(data.verifiedBotCategory === undefined
      ? {}
      : { verifiedBotCategory: data.verifiedBotCategory }),
    bypassed: data.bypassed ?? false,
    ...(data.classificationReason === undefined
      ? {}
      : { classificationReason: data.classificationReason }),
    ...(data.responseHeadersToSet === undefined
      ? {}
      : { responseHeadersToSet: data.responseHeadersToSet }),
  }
}

/**
 * Fetch `GET /v1/challenge` and evaluate it inside an isolated browser-like global object,
 * returning the wrapped `fetch` and challenge metadata.
 */
export const runChallengeScript = async (
  baseUrl: string,
  fetcher: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = fetch,
): Promise<{
  completed: boolean
  token: string
  headers: Record<string, string>
  capturedHeadersFromFetch: () => Promise<Record<string, string>>
}> => {
  const base = baseUrl.replace(/\/+$/, "")
  const response = await fetcher(`${base}/v1/challenge`)
  if (!response.ok) {
    throw new Error(`Challenge script failed with status ${response.status}`)
  }
  const script = await response.text()
  let lastHeaders: Record<string, string> = {}
  const sandbox: Record<string, unknown> = {
    Headers,
    Request,
    fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers)
      lastHeaders = Object.fromEntries(h.entries())
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  }
  const fn = new Function("globalThis", "window", "Headers", "Request", script)
  fn(sandbox, sandbox, Headers, Request)

  const state = sandbox.__botidChallenge as
    | { completed: boolean; token: string; headers: Record<string, string> }
    | undefined
  if (!state?.completed) {
    throw new Error("Challenge script did not complete")
  }
  const wrappedFetch = sandbox.fetch as (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>

  return {
    completed: state.completed,
    token: state.token,
    headers: state.headers,
    capturedHeadersFromFetch: async () => {
      await wrappedFetch("https://app.example.test/api/protected", { method: "POST" })
      return lastHeaders
    },
  }
}
