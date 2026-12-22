export const DEFAULT_API_KEY = "fake-gateway-key"

export const DEFAULT_MODELS: readonly string[] = [
  "openai/gpt-4o",
  "openai/gpt-4o-mini",
  "openai/gpt-4.1",
  "openai/gpt-4.1-mini",
  "openai/gpt-5",
  "openai/o3-mini",
  "anthropic/claude-3-5-sonnet",
  "anthropic/claude-3-7-sonnet",
  "anthropic/claude-sonnet-4",
  "anthropic/claude-haiku-3-5",
  "google/gemini-2.0-flash",
  "google/gemini-2.5-flash",
  "google/gemini-2.5-pro",
  "xai/grok-3",
  "meta/llama-3.3-70b",
]

export type GatewayFinishReason =
  | "stop"
  | "length"
  | "content-filter"
  | "tool-calls"
  | "error"
  | "other"

export type GatewayErrorType =
  | "authentication_error"
  | "model_not_found"
  | "rate_limit_exceeded"
  | "invalid_request_error"
  | "internal_server_error"
  | "service_unavailable"

export type ScriptedAnswerInput = {
  /** Match a specific model id (e.g. "openai/gpt-4o"). Omit to match any model. */
  modelId?: string
  /** Substring match against the flattened prompt text. Omit to match any prompt. */
  promptIncludes?: string
  /** Response text to return verbatim (may be intentionally malformed JSON). */
  text: string
  /** Unified finish reason (default: "stop"). */
  finishReason?: GatewayFinishReason
  /** Optional token usage overrides. */
  usage?: {
    inputTokens?: number
    outputTokens?: number
  }
  /** Optional gateway warnings array. */
  warnings?: Array<Record<string, unknown>>
  /** Consume the scripted answer after one match (default: true). */
  once?: boolean
}

export type ScriptedAnswer = ScriptedAnswerInput & {
  id: string
  once: boolean
  consumed: boolean
}

export type RecordedCall = {
  id: string
  endpoint: "/v3/ai/language-model" | "/v1/chat/completions"
  modelId: string
  streaming: boolean
  authMethod: string
  protocolVersion: string | null
  prompt: unknown
  promptText: string
  responseFormat: unknown
  maxOutputTokens: number | null
  temperature: number | null
  scriptId: string | null
  status: number
  timestamp: string
}

export type RegisteredModel = {
  id: string
}

export function extractPromptText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt
  if (!Array.isArray(prompt)) return ""
  const parts: string[] = []
  for (const message of prompt) {
    if (typeof message !== "object" || message === null) continue
    const content = (message as { content?: unknown }).content
    if (typeof content === "string") {
      parts.push(content)
    } else if (Array.isArray(content)) {
      for (const item of content) {
        if (typeof item === "string") {
          parts.push(item)
        } else if (typeof item === "object" && item !== null) {
          const text = (item as { text?: unknown }).text
          if (typeof text === "string") parts.push(text)
        }
      }
    }
  }
  return parts.join("\n")
}

export function estimateTokens(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) return 1
  return Math.max(1, Math.ceil(trimmed.length / 4))
}

export function chunkText(text: string): string[] {
  if (!text) return [""]
  const size = Math.max(1, Math.ceil(text.length / 3))
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size))
  }
  return chunks
}

export function toOpenAIFinishReason(
  reason: GatewayFinishReason,
): "stop" | "length" | "content_filter" | "tool_calls" {
  switch (reason) {
    case "length":
      return "length"
    case "content-filter":
      return "content_filter"
    case "tool-calls":
      return "tool_calls"
    default:
      return "stop"
  }
}
