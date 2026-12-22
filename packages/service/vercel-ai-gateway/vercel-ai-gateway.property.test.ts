import { expect, test } from "bun:test"
import { type JsonValue, listOperations } from "@crvouga/emulates-openapi"
import { operationMetadata } from "@crvouga/emulates-openapi-metadata"
import { ParityError, parity } from "@crvouga/emulates-parity"
import { fcParameters } from "@crvouga/emulates-testing"
import { DEFAULT_API_KEY, document, VercelAIGatewayAPI } from "./src/index.js"

const headers = () => ({
  authorization: `Bearer ${DEFAULT_API_KEY}`,
})
const now = () => 1700000000000
const params = fcParameters(process.env)
const spec = structuredClone(document)

const bodies: Record<string, JsonValue[]> = {
  GenerateLanguageModel: [
    {
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello gateway" }] }],
      maxOutputTokens: 64,
      temperature: 0.2,
    },
    {
      prompt: [{ role: "user", content: "Return structured JSON" }],
      responseFormat: {
        type: "json",
        schema: {
          type: "object",
          required: ["ok"],
          properties: { ok: { type: "boolean" } },
        },
      },
    },
  ],
  CreateChatCompletion: [
    {
      model: "openai/gpt-4o-mini",
      messages: [{ role: "user", content: "Hello chat completion" }],
      stream: false,
    },
    {
      model: "unknown/nonexistent",
      messages: [{ role: "user", content: "Missing model" }],
      stream: false,
    },
  ],
}

for (const operation of listOperations(spec)) {
  const values = bodies[operation.operationId ?? ""]
  if (values) {
    operation.operation.requestBody = {
      required: true,
      content: { "application/json": { schema: { enum: values } } },
    }
  }
  for (const parameter of operation.operation.parameters ?? []) {
    if (!("schema" in parameter)) continue
    if (parameter.name === "ai-language-model-id") {
      parameter.schema = {
        type: "string",
        enum: ["openai/gpt-4o", "anthropic/claude-sonnet-4", "unknown/missing"],
      }
    }
    if (parameter.name === "ai-language-model-streaming") {
      parameter.schema = { type: "string", enum: ["false"] }
    }
    if (parameter.name === "ai-gateway-protocol-version") {
      parameter.schema = { type: "string", enum: ["0.0.1"] }
    }
    if (parameter.name === "ai-language-model-specification-version") {
      parameter.schema = { type: "string", enum: ["3"] }
    }
  }
}

const enabled = listOperations(document)
  .filter((o) => operationMetadata(o.operation).parity.enabled)
  .map((o) => o.operationId)
  .filter((id): id is string => !!id)

const create = () => new VercelAIGatewayAPI({ now })

test(
  "self-parity covers all enabled JSON operations and validates documented response schemas",
  async () => {
    const reference = create()
    const report = await parity({
      provider: "vercel-ai-gateway",
      spec,
      includeUnsafe: true,
      real: {
        baseUrl: "http://mock.local",
        allowedHosts: ["mock.local"],
        headers,
        fetch: (r) => reference.fetch(r),
      },
      mock: { baseUrl: "http://mock.local", headers, create },
      cleanup: () => reference.reset(),
      numRuns: params.numRuns ?? 30,
      maxCommands: 20,
      ...(params.seed === undefined ? {} : { seed: params.seed }),
      sleep: async () => {},
      log: () => {},
      latencyToleranceMs: 1000,
      env: process.env,
    })
    expect(report.walks).toBeGreaterThan(0)
    expect(Object.keys(report.exercised).sort()).toEqual(enabled.sort())
  },
  { timeout: 120000 },
)

test("a deliberately divergent instance is detected", async () => {
  const reference = create()
  const failure = await parity({
    provider: "vercel-ai-gateway",
    spec,
    includeUnsafe: true,
    numRuns: 10,
    maxCommands: 3,
    seed: 0,
    invalidProbability: 0,
    real: {
      baseUrl: "http://mock.local",
      allowedHosts: ["mock.local"],
      headers,
      fetch: (r) => reference.fetch(r),
    },
    mock: {
      baseUrl: "http://mock.local",
      headers,
      create: () => ({
        fetch: async () =>
          Response.json(
            {
              error: {
                message: "Deliberately divergent",
                type: "internal_server_error",
                param: null,
                code: "internal_server_error",
              },
            },
            { status: 503 },
          ),
      }),
    },
    sleep: async () => {},
    log: () => {},
  }).then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(failure).toBeInstanceOf(ParityError)
})
