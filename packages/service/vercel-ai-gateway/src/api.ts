import {
  type APIOptions,
  annotateResponse,
  bearerToken,
  bodyIssues,
  bootSqlite,
  Collection,
  createService,
  defineOperations,
  IdSequence,
  type OperationContext,
  unsupportedMediaType,
} from "@crvouga/emulates-service"
import { document, type SupportedOperationId } from "./generated/openapi.js"
import { synthesizeFromSchema } from "./schema.js"
import {
  chunkText,
  DEFAULT_API_KEY,
  DEFAULT_MODELS,
  estimateTokens,
  extractPromptText,
  type GatewayErrorType,
  type GatewayFinishReason,
  type RecordedCall,
  type RegisteredModel,
  type ScriptedAnswer,
  type ScriptedAnswerInput,
  toOpenAIFinishReason,
} from "./state.js"

const encoder = new TextEncoder()

export type VercelAIGatewayAPIOptions = APIOptions & {
  /** Accepted Bearer tokens (default: `["fake-gateway-key"]`). */
  apiKeys?: readonly string[]
  /** Known model IDs (default: common Vercel AI Gateway provider/model IDs). */
  models?: readonly string[]
  /** Initial scripted answers seeded at boot. */
  scripts?: readonly ScriptedAnswerInput[]
}

export const gatewayError = (
  status: number,
  type: GatewayErrorType,
  message: string,
  param: string | null = null,
): Response =>
  Response.json(
    {
      error: {
        message,
        type,
        param,
        code: type,
      },
    },
    { status },
  )

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const sseResponse = (frames: string[]): Response =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(frame))
        }
        controller.close()
      },
    }),
    {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      },
    },
  )

const VALID_FINISH_REASONS = new Set<GatewayFinishReason>([
  "stop",
  "length",
  "content-filter",
  "tool-calls",
  "error",
  "other",
])

export class VercelAIGatewayAPI {
  readonly scripts: Collection<ScriptedAnswer>
  readonly calls: Collection<RecordedCall>
  readonly models: Collection<RegisteredModel>
  private readonly ids: IdSequence
  private readonly apiKeys: readonly string[]
  private readonly initialModels: readonly string[]
  private readonly initialScripts: readonly ScriptedAnswerInput[]
  private readonly service: ReturnType<typeof createService>

  constructor(options: VercelAIGatewayAPIOptions = {}) {
    const sqlite = bootSqlite(options.sqlite)
    const namespace = options.namespace ?? "vercel-ai-gateway"
    this.apiKeys = options.apiKeys ?? [DEFAULT_API_KEY]
    this.initialModels = options.models ?? DEFAULT_MODELS
    this.initialScripts = options.scripts ?? []
    this.ids = new IdSequence(sqlite, namespace)
    this.scripts = new Collection(sqlite, namespace, "scripts")
    this.calls = new Collection(sqlite, namespace, "calls")
    this.models = new Collection(sqlite, namespace, "models")

    this.seedDefaults()

    this.service = createService({
      document,
      sqlite,
      namespace,
      now: options.now,
      notFound: () => gatewayError(404, "invalid_request_error", "Not found."),
      onError: () => gatewayError(500, "internal_server_error", "Internal gateway error."),
      handlers: defineOperations<SupportedOperationId>({
        GenerateLanguageModel: (ctx) => this.handleGenerateLanguageModel(ctx),
        CreateChatCompletion: (ctx) => this.handleCreateChatCompletion(ctx),
      }),
    })
  }

  fetch(request: Request): Promise<Response> {
    return this.service.fetch(request)
  }

  async reset(): Promise<void> {
    await this.service.reset()
    this.seedDefaults()
  }

  addScript(input: ScriptedAnswerInput): ScriptedAnswer {
    if (typeof input.text !== "string") {
      throw new Error("Scripted answer requires a string `text`.")
    }
    if (input.modelId !== undefined && typeof input.modelId !== "string") {
      throw new Error("`modelId` must be a string.")
    }
    if (input.promptIncludes !== undefined && typeof input.promptIncludes !== "string") {
      throw new Error("`promptIncludes` must be a string.")
    }
    if (input.finishReason !== undefined && !VALID_FINISH_REASONS.has(input.finishReason)) {
      throw new Error(`Invalid finishReason: ${String(input.finishReason)}`)
    }
    const id = this.ids.next("script")
    const entry: ScriptedAnswer = {
      id,
      text: input.text,
      once: input.once ?? true,
      consumed: false,
      ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
      ...(input.promptIncludes === undefined ? {} : { promptIncludes: input.promptIncludes }),
      ...(input.finishReason === undefined ? {} : { finishReason: input.finishReason }),
      ...(input.usage === undefined ? {} : { usage: input.usage }),
      ...(input.warnings === undefined ? {} : { warnings: input.warnings }),
    }
    this.scripts.insert(id, entry)
    return entry
  }

  clearScripts(): void {
    for (const row of this.scripts.list()) {
      this.scripts.delete(row.id)
    }
  }

  clearCalls(): void {
    for (const row of this.calls.list()) {
      this.calls.delete(row.id)
    }
  }

  registerModel(modelId: string): RegisteredModel {
    const trimmed = modelId.trim()
    if (!trimmed) throw new Error("Model ID must be a non-empty string.")
    const entry: RegisteredModel = { id: trimmed }
    if (this.models.has(trimmed)) {
      this.models.update(trimmed, entry)
    } else {
      this.models.insert(trimmed, entry)
    }
    return entry
  }

  private seedDefaults(): void {
    if (this.models.count() === 0) {
      for (const modelId of this.initialModels) {
        if (!this.models.has(modelId)) {
          this.models.insert(modelId, { id: modelId })
        }
      }
    }
    if (this.scripts.count() === 0) {
      for (const script of this.initialScripts) {
        this.addScript(script)
      }
    }
  }

  private authenticate(request: Request): Response | undefined {
    const token = bearerToken(request)
    if (!token || !this.apiKeys.includes(token)) {
      return gatewayError(
        401,
        "authentication_error",
        "Invalid or missing Vercel AI Gateway API key.",
      )
    }
    return undefined
  }

  private hasModel(modelId: string): boolean {
    return this.models.get(modelId) !== undefined
  }

  private matchScript(modelId: string, promptText: string): ScriptedAnswer | undefined {
    for (const row of this.scripts.list({ order: "oldest" })) {
      const script = row.value
      if (script.consumed) continue
      if (script.modelId !== undefined && script.modelId !== modelId) continue
      if (script.promptIncludes !== undefined && !promptText.includes(script.promptIncludes)) {
        continue
      }
      if (script.once) {
        this.scripts.update(row.id, { ...script, consumed: true })
      }
      return script
    }
    return undefined
  }

  private synthesizeDefaultText(
    modelId: string,
    promptText: string,
    jsonSchema: Record<string, unknown> | undefined,
    wantsJson: boolean,
  ): string {
    if (jsonSchema) {
      return JSON.stringify(synthesizeFromSchema(jsonSchema))
    }
    if (wantsJson) {
      return JSON.stringify({ ok: true, model: modelId })
    }
    const snippet = promptText.trim().slice(0, 60)
    return snippet
      ? `Deterministic response from ${modelId} for: ${snippet}`
      : `Deterministic response from ${modelId}.`
  }

  private handleGenerateLanguageModel(ctx: OperationContext): Response {
    const authErr = this.authenticate(ctx.request)
    if (authErr) return authErr

    if (unsupportedMediaType(ctx)) {
      return gatewayError(415, "invalid_request_error", "Content-Type must be application/json.")
    }

    const modelId = ctx.request.headers.get("ai-language-model-id")?.trim() ?? ""
    if (!modelId) {
      return gatewayError(
        400,
        "invalid_request_error",
        "Missing required header 'ai-language-model-id'.",
        "ai-language-model-id",
      )
    }

    const issues = bodyIssues(ctx)
    if (issues.length > 0 || ctx.body.kind !== "json" || !isRecord(ctx.body.value)) {
      return gatewayError(
        400,
        "invalid_request_error",
        issues[0]?.message ?? "Invalid language-model request body.",
        issues[0]?.path ?? null,
      )
    }

    const body = ctx.body.value
    const prompt = body.prompt
    if (!Array.isArray(prompt) || prompt.length === 0) {
      return gatewayError(
        400,
        "invalid_request_error",
        "Field 'prompt' must be a non-empty array.",
        "prompt",
      )
    }

    const streaming = ctx.request.headers.get("ai-language-model-streaming") === "true"
    const authMethod = ctx.request.headers.get("ai-gateway-auth-method") ?? "api-key"
    const protocolVersion = ctx.request.headers.get("ai-gateway-protocol-version")
    const promptText = extractPromptText(prompt)
    const responseFormat = isRecord(body.responseFormat) ? body.responseFormat : undefined
    const maxOutputTokens = typeof body.maxOutputTokens === "number" ? body.maxOutputTokens : null
    const temperature = typeof body.temperature === "number" ? body.temperature : null
    const timestamp = new Date(ctx.now()).toISOString()

    if (!this.hasModel(modelId)) {
      const callId = this.ids.next("call")
      this.calls.insert(callId, {
        id: callId,
        endpoint: "/v3/ai/language-model",
        modelId,
        streaming,
        authMethod,
        protocolVersion,
        prompt,
        promptText,
        responseFormat: responseFormat ?? null,
        maxOutputTokens,
        temperature,
        scriptId: null,
        status: 404,
        timestamp,
      })
      return gatewayError(
        404,
        "model_not_found",
        `Model '${modelId}' not found.`,
        "ai-language-model-id",
      )
    }

    const matched = this.matchScript(modelId, promptText)
    const wantsJson = responseFormat?.type === "json"
    const jsonSchema =
      wantsJson && isRecord(responseFormat?.schema) ? responseFormat.schema : undefined
    const text = matched
      ? matched.text
      : this.synthesizeDefaultText(modelId, promptText, jsonSchema, wantsJson)
    const finishReason: GatewayFinishReason = matched?.finishReason ?? "stop"
    const inputCount = matched?.usage?.inputTokens ?? estimateTokens(promptText)
    const outputCount = matched?.usage?.outputTokens ?? estimateTokens(text)
    const warnings = matched?.warnings ?? []

    const responseId = this.ids.next("gw_resp")
    const callId = this.ids.next("call")
    this.calls.insert(callId, {
      id: callId,
      endpoint: "/v3/ai/language-model",
      modelId,
      streaming,
      authMethod,
      protocolVersion,
      prompt,
      promptText,
      responseFormat: responseFormat ?? null,
      maxOutputTokens,
      temperature,
      scriptId: matched?.id ?? null,
      status: 200,
      timestamp,
    })

    const usage = {
      inputTokens: {
        total: inputCount,
        noCache: inputCount,
        cacheRead: 0,
        cacheWrite: 0,
      },
      outputTokens: {
        total: outputCount,
        text: outputCount,
        reasoning: 0,
      },
    }
    const finishReasonObj = { unified: finishReason, raw: finishReason }

    if (streaming) {
      const textPartId = "txt_1"
      const events: unknown[] = [
        { type: "stream-start", warnings },
        { type: "response-metadata", id: responseId, timestamp, modelId },
        { type: "text-start", id: textPartId },
        ...chunkText(text).map((delta) => ({ type: "text-delta", id: textPartId, delta })),
        { type: "text-end", id: textPartId },
        { type: "finish", finishReason: finishReasonObj, usage },
      ]
      const frames = events.map((event) => `data: ${JSON.stringify(event)}\n\n`)
      return annotateResponse(sseResponse(frames), { ids: { response: responseId } })
    }

    return annotateResponse(
      Response.json({
        content: [{ type: "text", text }],
        finishReason: finishReasonObj,
        usage,
        warnings,
        response: {
          id: responseId,
          timestamp,
          modelId,
        },
      }),
      { ids: { response: responseId } },
    )
  }

  private handleCreateChatCompletion(ctx: OperationContext): Response {
    const authErr = this.authenticate(ctx.request)
    if (authErr) return authErr

    if (unsupportedMediaType(ctx)) {
      return gatewayError(415, "invalid_request_error", "Content-Type must be application/json.")
    }

    const issues = bodyIssues(ctx)
    if (issues.length > 0 || ctx.body.kind !== "json" || !isRecord(ctx.body.value)) {
      return gatewayError(
        400,
        "invalid_request_error",
        issues[0]?.message ?? "Invalid chat completion request body.",
        issues[0]?.path ?? null,
      )
    }

    const body = ctx.body.value
    const modelId = typeof body.model === "string" ? body.model.trim() : ""
    const messages = body.messages
    if (!modelId) {
      return gatewayError(400, "invalid_request_error", "Field 'model' is required.", "model")
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return gatewayError(
        400,
        "invalid_request_error",
        "Field 'messages' must be a non-empty array.",
        "messages",
      )
    }

    const streaming = body.stream === true
    const authMethod = ctx.request.headers.get("ai-gateway-auth-method") ?? "api-key"
    const protocolVersion = ctx.request.headers.get("ai-gateway-protocol-version")
    const promptText = extractPromptText(messages)
    const responseFormat = isRecord(body.response_format) ? body.response_format : undefined
    const maxOutputTokens =
      typeof body.max_completion_tokens === "number"
        ? body.max_completion_tokens
        : typeof body.max_tokens === "number"
          ? body.max_tokens
          : null
    const temperature = typeof body.temperature === "number" ? body.temperature : null
    const nowMs = ctx.now()
    const created = Math.floor(nowMs / 1000)
    const timestamp = new Date(nowMs).toISOString()

    if (!this.hasModel(modelId)) {
      const callId = this.ids.next("call")
      this.calls.insert(callId, {
        id: callId,
        endpoint: "/v1/chat/completions",
        modelId,
        streaming,
        authMethod,
        protocolVersion,
        prompt: messages,
        promptText,
        responseFormat: responseFormat ?? null,
        maxOutputTokens,
        temperature,
        scriptId: null,
        status: 404,
        timestamp,
      })
      return gatewayError(404, "model_not_found", `Model '${modelId}' not found.`, "model")
    }

    const matched = this.matchScript(modelId, promptText)
    const rfType = responseFormat?.type
    const wantsJson = rfType === "json_object" || rfType === "json_schema"
    const jsonSchemaConfig = isRecord(responseFormat?.json_schema)
      ? responseFormat.json_schema
      : undefined
    const jsonSchema =
      rfType === "json_schema" && isRecord(jsonSchemaConfig?.schema)
        ? jsonSchemaConfig.schema
        : undefined
    const text = matched
      ? matched.text
      : this.synthesizeDefaultText(modelId, promptText, jsonSchema, wantsJson)
    const finishReason = toOpenAIFinishReason(matched?.finishReason ?? "stop")
    const promptTokens = matched?.usage?.inputTokens ?? estimateTokens(promptText)
    const completionTokens = matched?.usage?.outputTokens ?? estimateTokens(text)
    const totalTokens = promptTokens + completionTokens

    const completionId = this.ids.next("chatcmpl")
    const callId = this.ids.next("call")
    this.calls.insert(callId, {
      id: callId,
      endpoint: "/v1/chat/completions",
      modelId,
      streaming,
      authMethod,
      protocolVersion,
      prompt: messages,
      promptText,
      responseFormat: responseFormat ?? null,
      maxOutputTokens,
      temperature,
      scriptId: matched?.id ?? null,
      status: 200,
      timestamp,
    })

    if (streaming) {
      const frames: string[] = [
        `data: ${JSON.stringify({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: modelId,
          choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
        })}\n\n`,
        ...chunkText(text).map(
          (delta) =>
            `data: ${JSON.stringify({
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: modelId,
              choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
            })}\n\n`,
        ),
        `data: ${JSON.stringify({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: modelId,
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: totalTokens,
          },
        })}\n\n`,
        "data: [DONE]\n\n",
      ]
      return annotateResponse(sseResponse(frames), { ids: { completion: completionId } })
    }

    return annotateResponse(
      Response.json({
        id: completionId,
        object: "chat.completion",
        created,
        model: modelId,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: text },
            finish_reason: finishReason,
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: totalTokens,
        },
      }),
      { ids: { completion: completionId } },
    )
  }
}
