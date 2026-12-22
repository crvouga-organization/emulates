import { describe, expect, test } from "bun:test"
import { createRuntime, DEFAULT_API_KEY, VERCEL_AI_GATEWAY_PRESETS } from "./src/index.js"
import { createServer } from "./src/server.js"
import {
  createGatewayClient,
  GatewayAuthenticationError,
  GatewayModelNotFoundError,
  GatewayRateLimitError,
  StructuredOutputParseError,
} from "./test/consumer.js"

const BASE = "http://gateway.local"

const makeClient = (
  runtime: ReturnType<typeof createRuntime>,
  overrides: {
    apiKey?: string | undefined
    authMethod?: "api-key" | "oidc" | undefined
    maxRetries?: number | undefined
    namespace?: string | undefined
  } = {},
) =>
  createGatewayClient({
    baseURL: BASE,
    apiKey: "apiKey" in overrides ? overrides.apiKey : DEFAULT_API_KEY,
    authMethod: overrides.authMethod,
    maxRetries: overrides.maxRetries,
    fetch: (input, init) => {
      const req = new Request(input, init)
      if (overrides.namespace) req.headers.set("x-emulates-namespace", overrides.namespace)
      return runtime.fetch(req)
    },
  })

describe("Vercel AI Gateway acceptance (#1315)", () => {
  test("1. scripted answer for a model returns text, usage, and stop finish reason", async () => {
    const runtime = createRuntime()
    const seedRes = await runtime.fetch(
      new Request(`${BASE}/__admin/scripts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          modelId: "openai/gpt-4o",
          text: "Hello from scripted model!",
          usage: { inputTokens: 15, outputTokens: 6 },
        }),
      }),
    )
    expect(seedRes.status).toBe(201)

    const client = makeClient(runtime)
    const result = await client.generateText({
      model: "openai/gpt-4o",
      prompt: [{ role: "user", content: [{ type: "text", text: "Say hello" }] }],
      maxOutputTokens: 128,
      temperature: 0.2,
    })

    expect(result.text).toBe("Hello from scripted model!")
    expect(result.finishReason).toBe("stop")
    expect(result.usage.inputTokens.total).toBe(15)
    expect(result.usage.outputTokens.total).toBe(6)
    expect(result.warnings).toEqual([])
  })

  test("2. deterministic default answer and JSON schema synthesis when no script matches", async () => {
    const runtime = createRuntime()
    const client = makeClient(runtime)

    const a = await client.generateText({
      model: "anthropic/claude-sonnet-4",
      prompt: [{ role: "user", content: "Summarize the invoice" }],
    })
    const b = await client.generateText({
      model: "anthropic/claude-sonnet-4",
      prompt: [{ role: "user", content: "Summarize the invoice" }],
    })
    expect(a.text).toBe(b.text)
    expect(a.finishReason).toBe("stop")

    const structured = await client.generateObject<{
      summary: string
      totalCents: number
      approved: boolean
      tags: string[]
      status: "paid" | "pending"
    }>({
      model: "openai/gpt-4o-mini",
      prompt: [{ role: "user", content: "Extract invoice details" }],
      name: "invoice",
      schema: {
        type: "object",
        required: ["summary", "totalCents", "approved", "tags", "status"],
        properties: {
          summary: { type: "string", minLength: 3 },
          totalCents: { type: "integer", minimum: 100 },
          approved: { type: "boolean" },
          tags: { type: "array", items: { type: "string" }, minItems: 2 },
          status: { type: "string", enum: ["paid", "pending"] },
        },
      },
    })

    expect(typeof structured.object.summary).toBe("string")
    expect(structured.object.summary.length).toBeGreaterThanOrEqual(3)
    expect(Number.isInteger(structured.object.totalCents)).toBe(true)
    expect(structured.object.totalCents).toBeGreaterThanOrEqual(100)
    expect(typeof structured.object.approved).toBe("boolean")
    expect(structured.object.tags.length).toBe(2)
    expect(["paid", "pending"]).toContain(structured.object.status)
  })

  test("3. scripted malformed JSON causes structured output parse error", async () => {
    const runtime = createRuntime()
    runtime.instance().addScript({
      promptIncludes: "malformed-case",
      text: '{"broken": [1, 2,',
    })

    const client = makeClient(runtime)
    await expect(
      client.generateObject({
        model: "openai/gpt-4o",
        prompt: [{ role: "user", content: "Run malformed-case extraction" }],
        schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
      }),
    ).rejects.toBeInstanceOf(StructuredOutputParseError)
  })

  test("4. missing or wrong key returns authentication_error", async () => {
    const runtime = createRuntime()

    const noKeyClient = makeClient(runtime, { apiKey: undefined })
    await expect(
      noKeyClient.generateText({
        model: "openai/gpt-4o",
        prompt: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toBeInstanceOf(GatewayAuthenticationError)

    const wrongKeyClient = makeClient(runtime, { apiKey: "wrong-key", authMethod: "oidc" })
    await expect(
      wrongKeyClient.generateText({
        model: "openai/gpt-4o",
        prompt: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toBeInstanceOf(GatewayAuthenticationError)
  })

  test("5. unknown model id returns model_not_found", async () => {
    const runtime = createRuntime()
    const client = makeClient(runtime)

    await expect(
      client.generateText({
        model: "unknown-provider/nonexistent-model",
        prompt: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toBeInstanceOf(GatewayModelNotFoundError)

    await expect(
      client.chatCompletions({
        model: "unknown-provider/nonexistent-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toBeInstanceOf(GatewayModelNotFoundError)
  })

  test("6. rate_limited preset returns rate_limit_exceeded and retry succeeds once consumed", async () => {
    const runtime = createRuntime()
    await runtime.applyPreset("rate_limited")

    const noRetry = makeClient(runtime, { maxRetries: 0 })
    await expect(
      noRetry.generateText({
        model: "openai/gpt-4o",
        prompt: [{ role: "user", content: "first try" }],
      }),
    ).rejects.toBeInstanceOf(GatewayRateLimitError)

    // Preset had count: 1, so re-applying and calling with retry succeeds on second attempt.
    await runtime.applyPreset("rate_limited")
    runtime.instance().addScript({
      modelId: "openai/gpt-4o",
      text: "Recovered after 429",
    })
    const withRetry = makeClient(runtime, { maxRetries: 2 })
    const result = await withRetry.generateText({
      model: "openai/gpt-4o",
      prompt: [{ role: "user", content: "retry me" }],
    })
    expect(result.text).toBe("Recovered after 429")
  })

  test("7. ai-language-model-streaming: true delivers the same answer as SSE stream", async () => {
    const runtime = createRuntime()
    runtime.instance().addScript({
      modelId: "openai/gpt-4o",
      text: "Streamed answer from Vercel AI Gateway!",
      once: false,
    })

    const client = makeClient(runtime)
    const streamed = await client.streamText({
      model: "openai/gpt-4o",
      prompt: [{ role: "user", content: "Stream this" }],
    })

    expect(streamed.text).toBe("Streamed answer from Vercel AI Gateway!")
    expect(streamed.deltas.length).toBeGreaterThan(1)
    expect(streamed.finishReason).toBe("stop")
    expect(streamed.usage?.outputTokens.total).toBeGreaterThan(0)
    expect(streamed.eventTypes[0]).toBe("stream-start")
    expect(streamed.eventTypes).toContain("text-start")
    expect(streamed.eventTypes).toContain("text-delta")
    expect(streamed.eventTypes).toContain("text-end")
    expect(streamed.eventTypes[streamed.eventTypes.length - 1]).toBe("finish")
  })

  test("8. requests are recorded with model id and prompt for test inspection while journal stays body-free", async () => {
    const runtime = createRuntime()
    const client = makeClient(runtime)
    const secretPrompt = "Audit trail prompt: sensitive user text"

    await client.generateText({
      model: "google/gemini-2.5-flash",
      prompt: [{ role: "user", content: secretPrompt }],
      maxOutputTokens: 64,
      temperature: 0.1,
    })

    const callsRes = await runtime.fetch(new Request(`${BASE}/__admin/calls`))
    expect(callsRes.status).toBe(200)
    const { calls } = (await callsRes.json()) as {
      calls: Array<{
        endpoint: string
        modelId: string
        promptText: string
        maxOutputTokens: number | null
        temperature: number | null
        status: number
      }>
    }
    expect(calls).toHaveLength(1)
    expect(calls[0]?.endpoint).toBe("/v3/ai/language-model")
    expect(calls[0]?.modelId).toBe("google/gemini-2.5-flash")
    expect(calls[0]?.promptText).toContain(secretPrompt)
    expect(calls[0]?.maxOutputTokens).toBe(64)
    expect(calls[0]?.temperature).toBe(0.1)
    expect(calls[0]?.status).toBe(200)

    // Standard journal must never store raw prompt/request bodies.
    const journalRes = await runtime.fetch(new Request(`${BASE}/__admin/requests`))
    expect(journalRes.status).toBe(200)
    const journalText = await journalRes.text()
    expect(journalText).not.toContain(secretPrompt)
  })

  test("OpenAI-compatible /v1/chat/completions works for JSON, schema synthesis, and SSE streaming", async () => {
    const runtime = createRuntime()
    const client = makeClient(runtime)

    const chat = (await client.chatCompletions({
      model: "openai/gpt-4o-mini",
      messages: [{ role: "user", content: "Return JSON" }],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "reply",
          schema: {
            type: "object",
            required: ["answer"],
            properties: { answer: { type: "string" } },
          },
        },
      },
    })) as {
      choices: Array<{ message: { role: string; content: string }; finish_reason: string }>
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
    }

    expect(chat.choices[0]?.message.role).toBe("assistant")
    expect(chat.choices[0]?.finish_reason).toBe("stop")
    expect(JSON.parse(chat.choices[0]?.message.content ?? "{}")).toEqual({ answer: "fixture" })
    expect(chat.usage.total_tokens).toBe(chat.usage.prompt_tokens + chat.usage.completion_tokens)

    runtime.instance().addScript({
      modelId: "openai/gpt-4o-mini",
      text: "OpenAI stream payload",
    })
    const stream = (await client.chatCompletions({
      model: "openai/gpt-4o-mini",
      messages: [{ role: "user", content: "Stream please" }],
      stream: true,
    })) as { text: string; chunks: string[]; done: boolean }

    expect(stream.text).toBe("OpenAI stream payload")
    expect(stream.chunks.length).toBeGreaterThan(1)
    expect(stream.done).toBe(true)
  })
})

describe("Vercel AI Gateway contract, namespaces, presets, and HTTP server", () => {
  test("health endpoint and all declared presets work", async () => {
    const runtime = createRuntime()
    const health = await runtime.fetch(new Request(`${BASE}/__admin/health`))
    expect(health.status).toBe(200)

    const presetsRes = await runtime.fetch(new Request(`${BASE}/__admin/faults/presets`))
    expect(presetsRes.status).toBe(200)

    const expectedStatuses: Record<string, number> = {
      rate_limited: 429,
      authentication_error: 401,
      model_not_found: 404,
      internal_server_error: 500,
      service_unavailable: 503,
      slow_response: 200,
    }

    for (const presetName of Object.keys(VERCEL_AI_GATEWAY_PRESETS)) {
      await runtime.applyPreset(presetName)
      const res = await runtime.fetch(
        new Request(`${BASE}/v3/ai/language-model`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${DEFAULT_API_KEY}`,
            "content-type": "application/json",
            "ai-language-model-id": "openai/gpt-4o",
          },
          body: JSON.stringify({ prompt: [{ role: "user", content: "preset test" }] }),
        }),
      )
      expect(res.status).toBe(expectedStatuses[presetName] ?? 200)
    }
  })

  test("namespaces isolate scripted answers and calls via header, path prefix, and credential", async () => {
    const runtime = createRuntime({ apiKeys: [DEFAULT_API_KEY, "key-ns-c"] })

    // Map credential "key-ns-c" -> namespace "ns-c"
    const credRes = await runtime.fetch(
      new Request(`${BASE}/__admin/credentials`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credentials: { "key-ns-c": "ns-c" } }),
      }),
    )
    expect(credRes.status).toBe(200)

    // Script in ns-a via header
    await runtime.fetch(
      new Request(`${BASE}/__admin/scripts`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-emulates-namespace": "ns-a" },
        body: JSON.stringify({ text: "Answer A" }),
      }),
    )
    // Script in ns-b via path prefix
    await runtime.fetch(
      new Request(`${BASE}/__admin/ns/ns-b/__admin/scripts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Answer B" }),
      }),
    )
    // Script in ns-c via instance()
    runtime.instance("ns-c").addScript({ text: "Answer C" })

    const resA = await makeClient(runtime, { namespace: "ns-a" }).generateText({
      model: "openai/gpt-4o",
      prompt: [{ role: "user", content: "hello" }],
    })
    expect(resA.text).toBe("Answer A")

    const resB = await createGatewayClient({
      baseURL: `${BASE}/__admin/ns/ns-b`,
      apiKey: DEFAULT_API_KEY,
      fetch: (input, init) => runtime.fetch(new Request(input, init)),
    }).generateText({
      model: "openai/gpt-4o",
      prompt: [{ role: "user", content: "hello" }],
    })
    expect(resB.text).toBe("Answer B")

    const resC = await makeClient(runtime, { apiKey: "key-ns-c" }).generateText({
      model: "openai/gpt-4o",
      prompt: [{ role: "user", content: "hello" }],
    })
    expect(resC.text).toBe("Answer C")

    // Default namespace saw none of those scripts or calls
    const defaultCalls = await (await runtime.fetch(new Request(`${BASE}/__admin/calls`))).json()
    expect((defaultCalls as { calls: unknown[] }).calls).toHaveLength(0)
  })

  test("createServer serves HTTP requests end-to-end", async () => {
    const server = await createServer()
    try {
      server.runtime.instance().addScript({
        modelId: "openai/gpt-4o-mini",
        text: "Served over HTTP",
      })
      const client = createGatewayClient({
        baseURL: server.url,
        apiKey: DEFAULT_API_KEY,
      })
      const result = await client.generateText({
        model: "openai/gpt-4o-mini",
        prompt: [{ role: "user", content: "Ping over HTTP" }],
      })
      expect(result.text).toBe("Served over HTTP")
    } finally {
      await server.close()
    }
  })
})
