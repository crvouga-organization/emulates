/**
 * Consumer client mirroring `@ai-sdk/gateway@3.0.83` (`ai@6` LanguageModelV3 protocol)
 * and the OpenAI-compatible `/v1/chat/completions` surface.
 */

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly type: string,
  ) {
    super(message)
    this.name = "GatewayError"
  }
}

export class GatewayAuthenticationError extends GatewayError {
  constructor(message: string, status = 401) {
    super(message, status, "authentication_error")
    this.name = "GatewayAuthenticationError"
  }
}

export class GatewayModelNotFoundError extends GatewayError {
  constructor(message: string, status = 404) {
    super(message, status, "model_not_found")
    this.name = "GatewayModelNotFoundError"
  }
}

export class GatewayRateLimitError extends GatewayError {
  constructor(
    message: string,
    status = 429,
    readonly retryAfter?: string | null,
  ) {
    super(message, status, "rate_limit_exceeded")
    this.name = "GatewayRateLimitError"
  }
}

export class StructuredOutputParseError extends Error {
  constructor(
    message: string,
    readonly rawText: string,
  ) {
    super(message)
    this.name = "StructuredOutputParseError"
  }
}

export type PromptMessage = {
  role: "system" | "user" | "assistant" | "tool"
  content: string | Array<{ type: "text"; text: string }>
}

export type LanguageModelUsage = {
  inputTokens: { total: number; noCache?: number; cacheRead?: number; cacheWrite?: number }
  outputTokens: { total: number; text?: number; reasoning?: number }
}

export type GenerateTextResult = {
  text: string
  finishReason: string
  usage: LanguageModelUsage
  warnings: unknown[]
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type GatewayClientOptions = {
  baseURL: string
  apiKey?: string | undefined
  authMethod?: "api-key" | "oidc" | undefined
  fetch?: FetchLike | undefined
  maxRetries?: number | undefined
}

async function toGatewayError(res: Response): Promise<GatewayError> {
  const payload = (await res.json().catch(() => null)) as {
    error?: { message?: string; type?: string }
  } | null
  const type = payload?.error?.type ?? "unknown_error"
  const message = payload?.error?.message ?? `Gateway request failed with HTTP ${res.status}`
  if (type === "authentication_error") return new GatewayAuthenticationError(message, res.status)
  if (type === "model_not_found") return new GatewayModelNotFoundError(message, res.status)
  if (type === "rate_limit_exceeded") {
    return new GatewayRateLimitError(message, res.status, res.headers.get("retry-after"))
  }
  return new GatewayError(message, res.status, type)
}

export function createGatewayClient(options: GatewayClientOptions) {
  const fetchFn = options.fetch ?? fetch
  const baseURL = options.baseURL.replace(/\/$/, "")
  const maxRetries = options.maxRetries ?? 2

  async function requestWithRetry(input: string, init: RequestInit): Promise<Response> {
    let attempt = 0
    while (true) {
      const res = await fetchFn(input, init)
      if (res.ok) return res
      const err = await toGatewayError(res)
      const retryable = res.status === 429 || res.status >= 500
      if (!retryable || attempt >= maxRetries) throw err
      attempt++
    }
  }

  function authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "ai-gateway-protocol-version": "0.0.1",
      "ai-language-model-specification-version": "3",
      "ai-gateway-auth-method": options.authMethod ?? "api-key",
    }
    if (options.apiKey !== undefined) {
      headers.authorization = `Bearer ${options.apiKey}`
    }
    return headers
  }

  return {
    async generateText(params: {
      model: string
      prompt: PromptMessage[]
      responseFormat?:
        | { type: "text" }
        | { type: "json"; schema?: Record<string, unknown>; name?: string }
      maxOutputTokens?: number
      temperature?: number
    }): Promise<GenerateTextResult> {
      const res = await requestWithRetry(`${baseURL}/v3/ai/language-model`, {
        method: "POST",
        headers: {
          ...authHeaders(),
          "ai-language-model-id": params.model,
          "ai-language-model-streaming": "false",
        },
        body: JSON.stringify({
          prompt: params.prompt,
          ...(params.responseFormat === undefined ? {} : { responseFormat: params.responseFormat }),
          ...(params.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: params.maxOutputTokens }),
          ...(params.temperature === undefined ? {} : { temperature: params.temperature }),
        }),
      })
      const json = (await res.json()) as {
        content: Array<{ type: string; text?: string }>
        finishReason: { unified: string }
        usage: LanguageModelUsage
        warnings: unknown[]
      }
      const text = json.content
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text ?? "")
        .join("")
      return {
        text,
        finishReason: json.finishReason.unified,
        usage: json.usage,
        warnings: json.warnings,
      }
    },

    async generateObject<T = unknown>(params: {
      model: string
      prompt: PromptMessage[]
      schema: Record<string, unknown>
      name?: string
    }): Promise<{ object: T; finishReason: string; usage: LanguageModelUsage }> {
      const result = await this.generateText({
        model: params.model,
        prompt: params.prompt,
        responseFormat: {
          type: "json",
          schema: params.schema,
          ...(params.name === undefined ? {} : { name: params.name }),
        },
      })
      try {
        const object = JSON.parse(result.text) as T
        return { object, finishReason: result.finishReason, usage: result.usage }
      } catch {
        throw new StructuredOutputParseError(
          "No object generated: could not parse the response as JSON.",
          result.text,
        )
      }
    },

    async streamText(params: {
      model: string
      prompt: PromptMessage[]
      maxOutputTokens?: number
      temperature?: number
    }): Promise<{
      deltas: string[]
      text: string
      finishReason: string
      usage: LanguageModelUsage | null
      eventTypes: string[]
    }> {
      const res = await requestWithRetry(`${baseURL}/v3/ai/language-model`, {
        method: "POST",
        headers: {
          ...authHeaders(),
          "ai-language-model-id": params.model,
          "ai-language-model-streaming": "true",
        },
        body: JSON.stringify({
          prompt: params.prompt,
          ...(params.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: params.maxOutputTokens }),
          ...(params.temperature === undefined ? {} : { temperature: params.temperature }),
        }),
      })
      const raw = await res.text()
      const deltas: string[] = []
      const eventTypes: string[] = []
      let finishReason = "other"
      let usage: LanguageModelUsage | null = null
      for (const block of raw.split("\n\n")) {
        const line = block.split("\n").find((l) => l.startsWith("data: "))
        if (!line) continue
        const data = line.slice(6).trim()
        if (!data || data === "[DONE]") continue
        const part = JSON.parse(data) as {
          type: string
          delta?: string
          finishReason?: { unified?: string }
          usage?: LanguageModelUsage
        }
        eventTypes.push(part.type)
        if (part.type === "text-delta" && typeof part.delta === "string") {
          deltas.push(part.delta)
        }
        if (part.type === "finish") {
          finishReason = part.finishReason?.unified ?? "other"
          usage = part.usage ?? null
        }
      }
      return { deltas, text: deltas.join(""), finishReason, usage, eventTypes }
    },

    async chatCompletions(params: {
      model: string
      messages: Array<{ role: string; content: string }>
      stream?: boolean
      response_format?: Record<string, unknown>
    }) {
      const headers: Record<string, string> = { "content-type": "application/json" }
      if (options.apiKey !== undefined) {
        headers.authorization = `Bearer ${options.apiKey}`
      }
      const res = await requestWithRetry(`${baseURL}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(params),
      })
      if (params.stream) {
        const raw = await res.text()
        const chunks: string[] = []
        let done = false
        for (const block of raw.split("\n\n")) {
          const line = block.split("\n").find((l) => l.startsWith("data: "))
          if (!line) continue
          const data = line.slice(6).trim()
          if (data === "[DONE]") {
            done = true
            continue
          }
          const parsed = JSON.parse(data) as {
            choices?: Array<{ delta?: { content?: string } }>
          }
          const content = parsed.choices?.[0]?.delta?.content
          if (typeof content === "string" && content.length > 0) chunks.push(content)
        }
        return { text: chunks.join(""), chunks, done }
      }
      return (await res.json()) as {
        id: string
        object: string
        model: string
        choices: Array<{
          index: number
          message: { role: string; content: string }
          finish_reason: string
        }>
        usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
      }
    },
  }
}
