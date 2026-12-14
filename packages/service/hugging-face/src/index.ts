import {
  createRuntime as boot,
  Collection,
  type MockCreateOptions,
  type RequestLog,
} from "@crvouga/mockingbird-service"
import { clearNamespace } from "@crvouga/mockingbird-sqlite"
import { document } from "./generated/openapi.js"

export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export type HuggingFaceRuntimeOptions = MockCreateOptions & {
  onLog?: (entry: RequestLog) => void
  fixture?: Fixture
}
export const createRuntime = (options: HuggingFaceRuntimeOptions = {}) =>
  boot({
    name: "hugging-face",
    document,
    ...options,
    create({ sqlite, namespace }) {
      const fixture = options.fixture ?? {}
      const table = <T>(name: string) => new Collection<T>(sqlite, namespace, name)
      const reset = async () => {
        clearNamespace(sqlite, namespace)
      }
      const downloads = table<number>("downloads")
      const aliases = table<string>("aliases")
      const files = table<FileFixture>("files")
      return {
        reset,
        downloads,
        aliases,
        files,
        async fetch(req: Request) {
          const url = new URL(req.url)
          const missing = (code: string) =>
            Response.json({ error: code }, { status: 404, headers: { "x-error-code": code } })
          const match = /^\/([^/]+)\/([^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(url.pathname)
          if (req.method !== "GET" || !match) return missing("EntryNotFound")
          const repo = `${match[1]}/${match[2]}`
          const revision = match[3] as string
          const path = match[4] as string
          const initial = fixture.files ?? [
            { repo: "fixture/whisper", revision: "v1", path: "model.bin", bytes: [97, 98, 99] },
          ]
          const rows = [...files.list().map((r) => r.value), ...initial].filter(
            (r) => r.repo === repo,
          )
          if (!rows.length) return missing("RepoNotFound")
          const pinned =
            aliases.get(`${repo}/${revision}`) ??
            fixture.aliases?.[`${repo}/${revision}`] ??
            (revision === "main" ? "v1" : revision)
          const version = rows.filter((r) => r.revision === pinned)
          if (!version.length) return missing("RevisionNotFound")
          const file = version.find((r) => r.path === path)
          if (!file) return missing("EntryNotFound")
          if (file.redirect && !url.searchParams.has("download"))
            return new Response(null, {
              status: 302,
              headers: { location: `${url.pathname}?download=1` },
            })
          const key = `${repo}/${pinned}/${path}`
          const count = downloads.get(key) ?? 0
          downloads.insert(key, count + 1)
          const mode = file.attempts?.[count] ?? "complete"
          if (mode === "unavailable") return new Response(null, { status: 503 })
          const bytes = Uint8Array.from(file.bytes)
          if (mode === "corrupt" && bytes.length) bytes[0] = (bytes[0] ?? 0) ^ 1
          const headers = new Headers({
            "content-type": "application/octet-stream",
            "x-repo-commit": pinned,
          })
          if (file.sha256) headers.set("etag", `"${file.sha256}"`)
          if (mode !== "chunked") headers.set("content-length", String(bytes.length))
          let sent = false
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                if (sent) {
                  if (mode === "truncate") {
                    await new Promise((resolve) => setTimeout(resolve, 20))
                    controller.error(new TypeError("Interrupted transfer"))
                  } else controller.close()
                  return
                }
                sent = true
                if (file.delayMs) await new Promise((resolve) => setTimeout(resolve, file.delayMs))
                controller.enqueue(
                  mode === "truncate" ? bytes.slice(0, Math.floor(bytes.length / 2)) : bytes,
                )
              },
            }),
            { headers },
          )
        },
      }
    },
  })
export type FileFixture = {
  repo: string
  revision: string
  path: string
  bytes: number[]
  sha256?: string
  delayMs?: number
  redirect?: boolean
  attempts?: ("complete" | "truncate" | "corrupt" | "chunked" | "unavailable")[]
}
export type Fixture = { files?: FileFixture[]; aliases?: Record<string, string> }
export type HuggingFaceRuntime = ReturnType<typeof createRuntime>
