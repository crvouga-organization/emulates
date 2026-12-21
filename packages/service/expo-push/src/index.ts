import {
  createRuntime as boot,
  Collection,
  IdSequence,
  type MockCreateOptions,
  type RequestLog,
} from "@crvouga/emulates-service"
import { clearNamespace } from "@crvouga/emulates-sqlite"
import { document } from "./generated/openapi.js"

export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export type ExpoPushRuntimeOptions = MockCreateOptions & {
  onLog?: (entry: RequestLog) => void
  fixture?: Fixture
}
export const createRuntime = (options: ExpoPushRuntimeOptions = {}) =>
  boot({
    name: "expo-push",
    document,
    ...options,
    create({ sqlite, namespace, clock }) {
      const ids = new IdSequence(sqlite, namespace)
      const fixture = options.fixture ?? {}
      const table = <T>(name: string) => new Collection<T>(sqlite, namespace, name)
      const reset = async () => {
        clearNamespace(sqlite, namespace)
      }
      const outbox = table<{ to: string; ready: number; error?: string }>("outbox")
      const calls = table<number>("calls")
      return {
        reset,
        outbox,
        calls,
        async fetch(req: Request) {
          const error = (status: number, code: string) =>
            Response.json({ errors: [{ code, message: code }] }, { status })
          const path = new URL(req.url).pathname
          if (
            req.method !== "POST" ||
            !["/--/api/v2/push/send", "/--/api/v2/push/getReceipts"].includes(path)
          )
            return error(404, "NOT_FOUND")
          if (
            fixture.token !== undefined &&
            req.headers.get("authorization") !== `Bearer ${fixture.token}`
          )
            return error(401, "UNAUTHORIZED")
          const faults = path.endsWith("/send") ? fixture.sendFaults : fixture.receiptFaults
          let fault: number | null | undefined
          if (faults?.length) {
            const index = calls.get(path) ?? 0
            calls.insert(path, index + 1)
            fault = faults[index]
          }
          if (fault)
            return error(fault, fault === 429 ? "TOO_MANY_REQUESTS" : "SERVICE_UNAVAILABLE")
          const body = await req.json().catch(() => null)
          const failed = (error: string) => ({
            status: "error",
            message: error,
            details: { error },
          })
          if (path.endsWith("/send")) {
            if (
              !Array.isArray(body) ||
              !body.length ||
              body.some((row) => typeof row?.to !== "string")
            )
              return error(400, "VALIDATION_ERROR")
            if (body.length > 100) return error(400, "PUSH_TOO_MANY_NOTIFICATIONS")
            return Response.json({
              data: body.map(({ to }: { to: string }) => {
                const rule = fixture.devices?.find((d) => d.to === to)
                if (rule?.ticket) return failed(rule.ticket)
                const id = ids.next("ticket")
                outbox.insert(id, {
                  to,
                  ready: clock.now() + (rule?.delayMs ?? fixture.delayMs ?? 0),
                  ...(rule?.receipt ? { error: rule.receipt } : {}),
                })
                return { status: "ok", id }
              }),
            })
          }
          if (!Array.isArray(body?.ids) || body.ids.some((id: unknown) => typeof id !== "string"))
            return error(400, "VALIDATION_ERROR")
          const data: Record<string, unknown> = {}
          for (const id of [...body.ids].reverse()) {
            const row = outbox.get(id)
            if (row && row.ready <= clock.now())
              data[id] = row.error ? failed(row.error) : { status: "ok" }
          }
          return Response.json({ data })
        },
      }
    },
  })
export type Fixture = {
  token?: string
  devices?: { to: string; ticket?: string; receipt?: string; delayMs?: number }[]
  delayMs?: number
  sendFaults?: (429 | 503 | null)[]
  receiptFaults?: (429 | 503 | null)[]
}
export type ExpoPushRuntime = ReturnType<typeof createRuntime>
