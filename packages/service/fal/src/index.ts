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
export type FalRuntimeOptions = MockCreateOptions & {
  onLog?: (entry: RequestLog) => void
  fixture?: Fixture
}
export const createRuntime = (options: FalRuntimeOptions = {}) =>
  boot({
    name: "fal",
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
            const bytes = Uint8Array.from(atob(job.video ? videoData : imageData), (c) =>
              c.charCodeAt(0),
            )
            return new Response(bytes, {
              headers: {
                "content-type": job.video ? "video/mp4" : "image/png",
                "content-length": String(bytes.length),
              },
            })
          }
          const owner = (fixture.keys ?? ["fixture"]).findIndex(
            (key) => req.headers.get("authorization") === `Key ${key}`,
          )
          if (owner < 0) return fail(401)
          function links(id: string, model: string) {
            const response_url = `https://queue.fal.run/fal-ai/${model}/requests/${id}`
            return { request_id: id, response_url, status_url: `${response_url}/status` }
          }
          if (req.method === "POST") {
            if (
              ![
                "/fal-ai/nano-banana-pro",
                "/fal-ai/flux-2-pro",
                "/fal-ai/kling-video/v3/pro/text-to-video",
              ].includes(url.pathname)
            )
              return fail(404)
            const model = url.pathname.split("/")[2] as string
            const video = model === "kling-video"
            const body = await req.json().catch(() => null)
            if (
              typeof body?.prompt !== "string" ||
              (video && (typeof body.duration !== "string" || body.generate_audio !== false)) ||
              (!video && body.num_images !== undefined && body.num_images !== 1)
            )
              return fail(400)
            const failure = fault("submit", owner)
            if (failure) return fail(failure)
            const id = ids.next("request")
            const now = clock.now()
            jobs.insert(id, {
              owner,
              model,
              video,
              start: now + (fixture.startMs ?? 100),
              ready: now + (fixture.readyMs ?? 200),
              state: "completed",
            })
            if (
              fixture.dropFirst &&
              jobs.list().filter((r) => r.value.owner === owner).length === 1
            )
              throw new DroppedConnectionError()
            return Response.json({ ...links(id, model), status: "IN_QUEUE", queue_position: 0 })
          }
          const match = /^\/fal-ai\/([^/]+)\/requests\/([^/]+)(\/status)?$/.exec(url.pathname)
          if (!match || req.method !== "GET") return fail(404)
          const id = match[2] as string
          const job = jobs.get(id)
          if (!job || job.owner !== owner || job.model !== match[1]) return fail(404)
          const failure = fault(match[3] ? "poll" : "result", owner)
          if (failure) return fail(failure)
          const status =
            clock.now() >= job.ready
              ? "COMPLETED"
              : clock.now() >= job.start
                ? "IN_PROGRESS"
                : "IN_QUEUE"
          if (match[3])
            return Response.json({
              ...links(id, job.model),
              status,
              ...(status === "IN_QUEUE" ? { queue_position: 0 } : {}),
            })
          if (status !== "COMPLETED") return fail(409)
          const urlAsset = `https://assets.invalid/assets/${id}`
          return Response.json(
            job.video
              ? { video: { url: urlAsset, width: 16, height: 16, duration: 0.2 } }
              : { images: [{ url: urlAsset, width: 1, height: 1 }] },
          )
        },
      }
    },
  })
type Job = {
  owner: number
  model: string
  video: boolean
  start: number
  ready: number
  state: "completed"
}
export type Fixture = {
  keys?: string[]
  startMs?: number
  readyMs?: number
  dropFirst?: boolean
  faults?: Partial<Record<"submit" | "poll" | "result" | "asset", (429 | 503 | null)[]>>
}
export type FalRuntime = ReturnType<typeof createRuntime>
const imageData =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
// 16x16 blue test pattern, five frames at 25 fps.
const videoData =
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAN0bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAMgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAp90cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAMgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAADIAAAEAAABAAAAAAIXbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAyAAAACgBVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABwm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAYJzdGJsAAAAvnN0c2QAAAAAAAAAAQAAAK5hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFUxhdmM2Mi4xMS4xMDAgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANGF2Y0MBZAAK/+EAF2dkAAqs2V7ARAAAAwAEAAADAMg8SJZYAQAGaOvjyyLA/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAHTgAAAAAAAAABhzdHRzAAAAAAAAAAEAAAAFAAACAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAOGN0dHMAAAAAAAAABQAAAAEAAAQAAAAAAQAACgAAAAABAAAEAAAAAAEAAAAAAAAAAQAAAgAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAUAAAABAAAAKHN0c3oAAAAAAAAAAAAAAAUAAAK8AAAADAAAAAwAAAAMAAAADAAAABRzdGNvAAAAAAAAAAEAAAOkAAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2Mi4zLjEwMAAAAAhmcmVlAAAC9G1kYXQAAAKgBgX//5zcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY1IC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJfYWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTI1IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAFGWIhAAz//7fMvgU1oUOdEIzZHS/AAAACEGaJGxCv/7AAAAACEGeQniF/8GBAAAACAGeYXRCv8SAAAAACAGeY2pCv8SB"
