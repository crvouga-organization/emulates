import {
  createRuntime as boot,
  Collection,
  type MockCreateOptions,
  type RequestLog,
} from "@crvouga/mockingbird-service"
import { clearNamespace } from "@crvouga/mockingbird-sqlite"
import { document } from "./generated/openapi.js"

export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export type LangfuseRuntimeOptions = MockCreateOptions & {
  onLog?: (entry: RequestLog) => void
  fixture?: Fixture
}
export const createRuntime = (options: LangfuseRuntimeOptions = {}) =>
  boot({
    name: "langfuse",
    document,
    ...options,
    create({ sqlite, namespace }) {
      const fixture = options.fixture ?? {}
      const table = <T>(name: string) => new Collection<T>(sqlite, namespace, name)
      const reset = async () => {
        clearNamespace(sqlite, namespace)
      }
      const accepted = table<{
        project: string
        traceId: string
        type: string
        id: string
        name?: string
        value?: number
      }>("accepted")
      const calls = table<number>("calls")
      return {
        reset,
        accepted,
        calls,
        async fetch(req: Request) {
          const error = (status: number) =>
            Response.json({ message: "Ingestion rejected" }, { status })
          if (req.method !== "POST" || new URL(req.url).pathname !== "/api/public/ingestion")
            return error(404)
          const project = (
            fixture.projects ?? [{ name: "default", publicKey: "fixture", secretKey: "fixture" }]
          ).find(
            (p) =>
              req.headers.get("authorization") === `Basic ${btoa(`${p.publicKey}:${p.secretKey}`)}`,
          )
          if (!project) return error(401)
          const count = calls.get(project.name) ?? 0
          calls.insert(project.name, count + 1)
          const fault = fixture.faults?.[count]
          if (fault) return error(fault)
          if (fixture.delayMs)
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => {
                req.signal.removeEventListener("abort", abort)
                resolve()
              }, fixture.delayMs)
              function abort() {
                clearTimeout(timer)
                reject(req.signal.reason)
              }
              if (req.signal.aborted) abort()
              else req.signal.addEventListener("abort", abort, { once: true })
            })
          const body = await req.json().catch(() => null)
          if (!Array.isArray(body?.batch)) return error(400)
          const successes = [],
            errors = []
          for (const event of body.batch) {
            const { id, type, timestamp, body: resource } = event ?? {}
            const traceId = type === "trace-create" ? resource?.id : resource?.traceId
            if (
              typeof id !== "string" ||
              !id ||
              typeof resource?.id !== "string" ||
              typeof traceId !== "string" ||
              !Number.isFinite(Date.parse(timestamp)) ||
              fixture.reject?.includes(id) ||
              !["trace-create", "span-create", "score-create"].includes(type) ||
              (type === "score-create" &&
                (!Number.isFinite(resource.value) || resource.dataType !== "NUMERIC")) ||
              (type === "span-create" && !Number.isFinite(Date.parse(resource.startTime)))
            ) {
              errors.push({
                id: typeof id === "string" ? id : "",
                status: 400,
                message: "Invalid event",
              })
              continue
            }
            accepted.insert(JSON.stringify([project.name, id]), {
              project: project.name,
              type,
              traceId,
              id: resource.id,
              ...(typeof resource.name === "string" ? { name: resource.name } : {}),
              ...(type === "score-create" ? { value: resource.value } : {}),
            })
            successes.push({ id, status: 201 })
          }
          return Response.json({ successes, errors }, { status: 207 })
        },
      }
    },
  })
export type Fixture = {
  projects?: { name: string; publicKey: string; secretKey: string }[]
  reject?: string[]
  delayMs?: number
  faults?: (429 | 503 | null)[]
}
export type LangfuseRuntime = ReturnType<typeof createRuntime>
