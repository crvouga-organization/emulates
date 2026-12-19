import {
  type APIOptions,
  bootSqlite,
  Collection,
  createService,
  defineOperations,
  IdSequence,
  type OperationContext,
} from "@crvouga/emulates-service"
import { document, type SupportedOperationId } from "./generated/openapi.js"

export type Profile = {
  username: string
  social_accounts: Record<string, { reauth_required?: boolean; username?: string } | null | "">
}
export type Caller = { id: string; key: string; profiles: readonly Profile[] }
export type Job = {
  job_id: string
  caller: string
  platforms: string[]
  fields: Record<string, string>
  video: { name: string; type: string; size: number }
}
const defaults: Caller[] = [
  {
    id: "local",
    key: "fake-key",
    profiles: [{ username: "demo", social_accounts: { tiktok: {}, youtube: {}, instagram: {} } }],
  },
]
export const credential = (request: Request) =>
  /^Apikey (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]
const error = (status: number, message: string) =>
  Response.json({ success: false, error: message }, { status })
const accepted = (job_id: string) => Response.json({ success: true, job_id }, { status: 202 })

export class UploadPostAPI {
  readonly jobs: Collection<Job>
  private readonly service: ReturnType<typeof createService>
  constructor(options: APIOptions & { callers?: readonly Caller[] } = {}) {
    const sqlite = bootSqlite(options.sqlite)
    const namespace = options.namespace ?? "upload-post"
    const callers = options.callers ?? defaults
    if (
      new Set(callers.map((c) => c.id)).size !== callers.length ||
      new Set(callers.map((c) => c.key)).size !== callers.length
    )
      throw new Error("Caller IDs and API keys must be unique")
    const ids = new IdSequence(sqlite, namespace)
    this.jobs = new Collection(sqlite, namespace, "jobs")
    const authenticated =
      (handle: (context: OperationContext, caller: Caller) => Response | Promise<Response>) =>
      (context: OperationContext) => {
        const key = credential(context.request)
        const caller = callers.find((c) => c.key === key)
        return caller ? handle(context, caller) : error(401, "Invalid API key")
      }
    this.service = createService({
      document,
      sqlite,
      namespace,
      now: options.now,
      notFound: () => error(404, "Not found"),
      onError: () => error(500, "Internal error"),
      handlers: defineOperations<SupportedOperationId>({
        ListProfiles: authenticated((_, caller) =>
          Response.json({ success: true, profiles: caller.profiles }),
        ),
        ScheduleVideo: authenticated(async ({ request, body, now }, caller) => {
          const type = request.headers.get("content-type") ?? ""
          if (body.kind !== "bytes" || !/^multipart\/form-data;/i.test(type))
            return error(400, "Expected multipart form data")
          const form = await new Response(body.value.slice(), { headers: { "content-type": type } })
            .formData()
            .catch(() => null)
          if (!form) return error(400, "Invalid multipart form")
          // No await between the lookup and insertion, including for concurrent retries.
          const key = request.headers.get("idempotency-key")
          const replayKey = key ? JSON.stringify([caller.id, key]) : undefined
          const existing = replayKey && this.jobs.get(replayKey)
          if (existing) return accepted(existing.job_id)
          const fields: Record<string, string> = Object.create(null)
          for (const [name, value] of form)
            if (typeof value === "string" && name !== "platform[]") fields[name] = value
          const profile = caller.profiles.find((p) => p.username === fields.user)
          if (!profile || !fields.title?.trim())
            return error(400, "Expected a known user and title")
          const platforms = form
            .getAll("platform[]")
            .filter((p): p is string => typeof p === "string")
          if (
            !platforms.length ||
            platforms.some(
              (p) =>
                !["youtube", "instagram", "tiktok"].includes(p) ||
                !profile.social_accounts[p] ||
                profile.social_accounts[p].reauth_required,
            )
          )
            return error(400, "Expected connected platforms")
          const date = fields.scheduled_date ?? ""
          const delay = Date.parse(date) - now()
          if (
            !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(date) ||
            !(delay > 0 && delay <= 365 * 86400000)
          )
            return error(400, "Expected a future UTC scheduled_date within 365 days")
          const video = form.get("video")
          if (!video || typeof video === "string" || !video.size || !/\.mp4$/i.test(video.name))
            return error(400, "Expected a nonempty MP4 file")
          const job_id = ids.next("job")
          this.jobs.insert(replayKey ?? job_id, {
            job_id,
            caller: caller.id,
            fields,
            platforms,
            video: { name: video.name, type: video.type, size: video.size },
          })
          return accepted(job_id)
        }),
      }),
    })
  }
  fetch(request: Request) {
    return this.service.fetch(request)
  }
  reset() {
    return this.service.reset()
  }
}
