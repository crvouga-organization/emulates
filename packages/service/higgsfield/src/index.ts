import {
  createRuntime as boot,
  Collection,
  DroppedConnectionError,
  IdSequence,
  type MockCreateOptions,
  type RequestLog,
} from "@crvouga/mockingbird-service"
import { clearNamespace } from "@crvouga/mockingbird-sqlite"
import { document } from "./generated/openapi.js"

export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export type HiggsfieldRuntimeOptions = MockCreateOptions & {
  onLog?: (entry: RequestLog) => void
  fixture?: Fixture
}
export const createRuntime = (options: HiggsfieldRuntimeOptions = {}) =>
  boot({
    name: "higgsfield",
    document,
    ...options,
    create({ sqlite, namespace, clock }) {
      const ids = new IdSequence(sqlite, namespace)
      const fixture = options.fixture ?? {}
      const table = <T>(name: string) => new Collection<T>(sqlite, namespace, name)
      const reset = async () => {
        clearNamespace(sqlite, namespace)
      }
      const jobs = table<Job>("jobs")
      const calls = table<number>("calls")
      function fault(stage: keyof NonNullable<Fixture["faults"]>, owner: number) {
        const key = `${owner}/${stage}`
        const index = calls.get(key) ?? 0
        calls.insert(key, index + 1)
        return fixture.faults?.[stage]?.[index]
      }
      return {
        reset,
        jobs,
        calls,
        async fetch(req: Request) {
          const url = new URL(req.url)
          const fail = (status: number) =>
            Response.json({ detail: "Fixture request failed" }, { status })
          const asset = /^\/assets\/([^/]+)$/.exec(url.pathname)
          if (req.method === "GET" && asset) {
            const job = jobs.get(asset[1] as string)
            if (!job || clock.now() < job.ready || job.state !== "completed") return fail(404)
            const failure = fault("asset", job.owner)
            if (failure) return fail(failure)
            const bytes = Uint8Array.from(atob(imageData), (c) => c.charCodeAt(0))
            return new Response(bytes, {
              headers: { "content-type": "image/png", "content-length": String(bytes.length) },
            })
          }
          const owner = (fixture.keys ?? ["fixture"]).findIndex(
            (key) => req.headers.get("authorization") === `Key ${key}`,
          )
          if (owner < 0) return fail(401)
          const links = (request_id: string) => ({
            request_id,
            status_url: `https://api.higgsfield.ai/requests/${request_id}/status`,
          })
          if (req.method === "POST" && url.pathname === "/higgsfield-ai/soul/v2/standard") {
            const body = await req.json().catch(() => null)
            if (
              typeof body?.prompt !== "string" ||
              (body.batch_size !== undefined && body.batch_size !== 1)
            )
              return fail(400)
            const key = req.headers.get("idempotency-key")
            const signature = key
              ? await digest(JSON.stringify(body, Object.keys(body).sort()))
              : ""
            const ref = key ? await digest(key) : ""
            const prior =
              key && jobs.list().find((r) => r.value.owner === owner && r.value.ref === ref)
            if (prior)
              return prior.value.signature === signature
                ? Response.json({
                    ...links(prior.id),
                    status: clock.now() >= prior.value.ready ? prior.value.state : "queued",
                  })
                : fail(409)
            const failure = fault("submit", owner)
            if (failure) return fail(failure)
            const id = ids.next("request")
            const index = jobs.list().filter((r) => r.value.owner === owner).length
            jobs.insert(id, {
              owner,
              ref,
              signature,
              ready: clock.now() + (fixture.readyMs ?? 100),
              state: fixture.states?.[index] ?? "completed",
            })
            if (fixture.dropFirst && index === 0) throw new DroppedConnectionError()
            return Response.json({ ...links(id), status: "queued" })
          }
          const match = /^\/requests\/([^/]+)\/status$/.exec(url.pathname)
          if (!match || req.method !== "GET") return fail(404)
          const id = match[1] as string
          const job = jobs.get(id)
          if (!job || job.owner !== owner) return fail(404)
          const failure = fault("poll", owner)
          if (failure) return fail(failure)
          const status = clock.now() >= job.ready ? job.state : "queued"
          return Response.json({
            ...links(id),
            status,
            ...(status === "completed"
              ? { images: [{ url: `https://assets.invalid/assets/${id}`, width: 1, height: 1 }] }
              : {}),
          })
        },
      }
    },
  })
async function digest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("")
}
type State = "completed" | "failed" | "nsfw" | "canceled"
type Job = { owner: number; ref: string; signature: string; ready: number; state: State }
export type Fixture = {
  keys?: string[]
  readyMs?: number
  dropFirst?: boolean
  states?: State[]
  faults?: Partial<
    Record<"submit" | "poll" | "asset", (401 | 403 | 404 | 423 | 429 | 500 | 503 | null)[]>
  >
}
export type HiggsfieldRuntime = ReturnType<typeof createRuntime>
const imageData =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
