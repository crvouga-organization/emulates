import type { AdminRoutes, ServiceRuntime } from "@crvouga/mockingbird-service"
import { messageOf } from "./history.js"
import type { CustomerIoAPI } from "./index.js"
import type { CustomerIoState } from "./state.js"

const limit = 100
const dayOf = (now: number) => Math.floor(now / 86_400_000)

const adminError = (status: number, message: string) =>
  Response.json({ error: { type: "mockingbird_admin", message } }, { status })

export const archiveAdminRoutes = (runtime: ServiceRuntime<CustomerIoAPI>): AdminRoutes => ({
  "PUT /deliveries/:id/archive": ({ namespace, params, body }) => {
    const state = runtime.instance(namespace).state
    const delivery = state.deliveries.get(params.id ?? "")
    if (!delivery || delivery.disableMessageRetention) {
      return adminError(404, "no retained delivery")
    }
    if (!body || typeof body !== "object" || !("body" in body) || typeof body.body !== "string") {
      return adminError(400, "expected a string body")
    }
    state.archives.insert(delivery.id, { ...body })
    return Response.json({ id: delivery.id })
  },
  "PUT /archive-quota": ({ namespace, body }) => {
    const remaining =
      body && typeof body === "object" && "remaining" in body ? body.remaining : null
    if (
      typeof remaining !== "number" ||
      !Number.isInteger(remaining) ||
      remaining < 0 ||
      remaining > limit
    ) {
      return adminError(400, `remaining must be an integer between 0 and ${limit}`)
    }
    const api = runtime.instance(namespace)
    api.state.update({ archiveQuota: { day: dayOf(api.now()), used: limit - remaining } })
    return Response.json({ remaining })
  },
})

export const archivedMessage = (state: CustomerIoState, id: string, now: number) => {
  const day = dayOf(now)
  const quota = state.current().archiveQuota
  const used = quota?.day === day ? quota.used : 0
  const headers = {
    "X-RateLimit-Limit": String(limit),
    "X-RateLimit-Remaining": String(Math.max(0, limit - used - 1)),
  }
  if (used >= limit) {
    return Response.json(
      { errors: [{ status: "429", detail: `rate limited to ${limit} request(s) per day` }] },
      { status: 429, headers },
    )
  }
  state.update({ archiveQuota: { day, used: used + 1 } })
  const delivery = state.deliveries.get(id)
  const fixture = state.archives.get(id)
  if (!delivery || delivery.disableMessageRetention || now < delivery.visibleAt || !fixture) {
    return Response.json({ meta: { error: "not found" } }, { status: 404, headers })
  }
  // The fixture supplies the rendered copy. Delivery transitions still own the metrics.
  const { recipient, metrics } = messageOf(delivery)
  return Response.json(
    {
      archived_message: {
        ...fixture,
        id,
        forgotten: false,
        recipient,
        metrics,
      },
    },
    { headers },
  )
}
