import {
  createRuntime as boot,
  Collection,
  IdSequence,
  type MockCreateOptions,
  type RequestLog,
} from "@crvouga/mockingbird-service"
import { clearNamespace } from "@crvouga/mockingbird-sqlite"
import { document } from "./generated/openapi.js"

export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export type AnthropicRuntimeOptions = MockCreateOptions & {
  onLog?: (entry: RequestLog) => void
  fixture?: Fixture
}
export const createRuntime = (options: AnthropicRuntimeOptions = {}) =>
  boot({
    name: "anthropic",
    document,
    ...options,
    create({ sqlite, namespace, clock }) {
      const ids = new IdSequence(sqlite, namespace)
      const fixture = options.fixture ?? {}
      const table = <T>(name: string) => new Collection<T>(sqlite, namespace, name)
      const reset = async () => {
        clearNamespace(sqlite, namespace)
      }
      const attempts = table<number>("attempts")
      return {
        reset,
        attempts,
        async fetch(req: Request) {
          const fail = (
            status: number,
            type: string,
            message: string,
            headers?: Record<string, string>,
          ) =>
            Response.json(
              { type: "error", error: { type, message } },
              { status, ...(headers ? { headers } : {}) },
            )
          if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/messages")
            return fail(404, "not_found_error", "Unknown route")
          const accounts = fixture.accounts ?? [{ key: "fixture" }]
          const account = accounts.findIndex((a) => a.key === req.headers.get("x-api-key"))
          if (account < 0) return fail(401, "authentication_error", "Invalid API key")
          const body = await req.json().catch(() => null)
          if (
            req.headers.get("anthropic-version") !== "2023-06-01" ||
            !body?.stream ||
            typeof body.model !== "string" ||
            !Array.isArray(body.messages) ||
            !Number.isInteger(body.max_tokens) ||
            body.max_tokens < 1
          )
            return fail(400, "invalid_request_error", "Expected a streaming Messages request")
          const script = accounts[account]?.models?.find((s) => s.model === body.model)
          const key = JSON.stringify([account, body.model])
          const count = attempts.get(key) ?? 0
          attempts.insert(key, count + 1)
          const remaining = (script?.until ?? 0) - clock.now()
          if (remaining > 0 || script?.steps?.[count] === 429)
            return fail(429, "rate_limit_error", "Too many requests", {
              "retry-after": String(Math.max(1, Math.ceil(remaining / 1000))),
              "x-should-retry": "false",
            })
          const step = script?.steps?.[count]
          const input = typeof step === "object" ? step : (script?.input ?? { reply: "Recovered" })
          const tool = script?.tool ?? "StructuredOutput"
          if (
            !Array.isArray(body.tools) ||
            !body.tools.some(
              (t: { name?: string; input_schema?: unknown }) => t?.name === tool && t.input_schema,
            )
          )
            return fail(400, "invalid_request_error", "Scripted tool missing from tools")
          const payload = JSON.stringify(input)
          const events = [
            {
              type: "message_start",
              message: {
                type: "message",
                id: ids.next("msg"),
                role: "assistant",
                model: body.model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 0 },
              },
            },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: ids.next("toolu"), name: tool, input: {} },
            },
            ...[payload.slice(0, 1), payload.slice(1)].map((partial_json) => ({
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json },
            })),
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "tool_use", stop_sequence: null },
              usage: { output_tokens: 1 },
            },
            { type: "message_stop" },
          ]
          return new Response(
            new ReadableStream({
              pull(controller) {
                const event = events.shift()
                if (event)
                  controller.enqueue(
                    new TextEncoder().encode(
                      `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
                    ),
                  )
                else controller.close()
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )
        },
      }
    },
  })
export type Fixture = {
  accounts?: {
    key: string
    models?: {
      model: string
      until?: number
      steps?: (429 | Record<string, unknown>)[]
      tool?: string
      input?: Record<string, unknown>
    }[]
  }[]
}
export type AnthropicRuntime = ReturnType<typeof createRuntime>
