import { jsonRes, type OperationContext } from "@crvouga/mockingbird-service"
import { type CustomerIoState, type Delivery, FAILURE_STATES, type Profile } from "./state.js"

const error = (status: number, message: string) => jsonRes(status, { meta: { error: message } })
export function resolvePerson(
  state: CustomerIoState,
  context: OperationContext,
): Profile | Response {
  const id = String(context.params.customer_id ?? context.query.customer_id ?? "")
  const type = context.query.id_type ?? "id"
  if (type !== "id" && type !== "email" && type !== "cio_id" && type !== "phone")
    return error(400, "invalid id_type")
  const person =
    type === "phone"
      ? state.profiles.list({ where: (p) => p.traits.phone === id })[0]?.value
      : state.profileFor({ [type]: id })
  return person ?? error(404, "not found")
}

export function messageOf(delivery: Delivery) {
  const failure = delivery.failureMessage ?? delivery.reason ?? delivery.state
  return {
    id: delivery.id,
    type: delivery.channel === "inbox" ? "in_app" : delivery.channel,
    recipient:
      delivery.channel === "inbox"
        ? null
        : typeof delivery.to === "string"
          ? delivery.to
          : delivery.to.join(","),
    customer_id:
      delivery.customerId ?? delivery.identifiers.id ?? delivery.identifiers.cio_id ?? null,
    created: delivery.queuedAt,
    state: delivery.state,
    status: delivery.state,
    metrics: delivery.metrics,
    ...(FAILURE_STATES.has(delivery.state)
      ? { failure_message: failure, rejection_reason: failure, error: failure }
      : {}),
  }
}

// Continue after the last returned identity even when new rows arrive in the same second.
function page<T extends { id: string }>(
  context: OperationContext,
  key: "messages" | "activities",
  rows: T[],
) {
  const limit = Number(context.query.limit ?? (key === "messages" ? 50 : 10))
  if (!Number.isInteger(limit) || limit < 1 || limit > (key === "messages" ? 1000 : 100))
    return error(400, "invalid limit")
  let offset = 0
  if (context.query.start !== undefined) {
    const token = String(context.query.start)
    offset = rows.findIndex((r) => btoa(encodeURIComponent(`${key}:${r.id}`)) === token) + 1
    if (!offset) return error(400, "invalid start cursor")
  }
  const items = rows.slice(offset, offset + limit)
  const last = items.at(-1)
  return jsonRes(200, {
    [key]: items,
    ...(last && offset + items.length < rows.length
      ? { next: btoa(encodeURIComponent(`${key}:${last.id}`)) }
      : {}),
  })
}

function sixMonthsBefore(seconds: number) {
  const date = new Date(seconds * 1000)
  const day = date.getUTCDate()
  date.setUTCMonth(date.getUTCMonth() - 5, 0)
  date.setUTCDate(Math.min(day, date.getUTCDate()))
  return date.getTime() / 1000
}

export function messages(state: CustomerIoState, context: OperationContext, now: number) {
  const { query, params } = context
  const person = params.customer_id !== undefined ? resolvePerson(state, context) : undefined
  if (person instanceof Response) return person
  const template =
    params.transactional_id !== undefined ? state.message(params.transactional_id) : undefined
  if (params.transactional_id !== undefined && !template) return error(404, "not found")
  const end = Number(query.end_ts ?? Math.floor(now / 1000))
  const start = Math.max(Number(query.start_ts ?? 0), sixMonthsBefore(end))
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end)
    return error(400, "invalid time range")
  const rows = state.deliveries
    .list()
    .reverse()
    .filter(
      (d) =>
        d.visibleAt <= now &&
        d.queuedAt >= start &&
        d.queuedAt <= end &&
        (!template || d.messageId === template.id) &&
        (!person || (d.customerId ?? d.identifiers.id) === person.id) &&
        (query.metric === undefined ||
          query.metric === "attempted" ||
          Object.hasOwn(d.metrics, String(query.metric))) &&
        (query.state === undefined || query.state === d.state) &&
        String(query.drafts) !== "true" &&
        query.campaign_id === undefined &&
        query.newsletter_id === undefined &&
        query.action_id === undefined,
    )
    .map(messageOf)
    .filter(
      (m) =>
        query.type === undefined ||
        query.type === m.type ||
        (query.type === "twilio" && m.type === "sms"),
    )
    .sort((a, b) => b.created - a.created)
  return page(context, "messages", rows)
}

type Activity = {
  id: string
  customer_id: string | null
  type: string
  timestamp: number
  name: string | null
  data: Record<string, unknown>
  delivery_id?: string
  delivery_type?: string
}

export function activities(state: CustomerIoState, context: OperationContext, now: number) {
  const { query, params } = context
  const person =
    params.customer_id !== undefined || query.customer_id !== undefined
      ? resolvePerson(state, context)
      : undefined
  if (person instanceof Response) return person
  const rows: Activity[] = []
  const delay = state.current().statusVisibleAfterMs
  for (const { value: e } of state.cdp.list({ order: "oldest" })) {
    const received = Date.parse(e.receivedAt)
    if (e.duplicate || received + delay > now) continue
    const timestamp = Date.parse(e.timestamp ?? "")
    rows.push({
      id: `cdp:${e.messageId}`,
      customer_id: e.userId ?? e.anonymousId,
      type: e.type === "track" ? "event" : "attribute_change",
      name: e.event,
      timestamp: Math.floor((Number.isFinite(timestamp) ? timestamp : received) / 1000),
      data: e.type === "track" ? e.properties : e.traits,
    })
  }
  for (const d of state.deliveries.list()) {
    if (d.visibleAt > now) continue
    const message = messageOf(d)
    const channel = d.channel === "sms" ? "twilio" : message.type
    for (const [metric, timestamp] of Object.entries({ attempted: d.queuedAt, ...d.metrics })) {
      rows.push({
        id: `${d.id}:${metric}`,
        customer_id: message.customer_id,
        delivery_id: d.id,
        delivery_type: channel,
        type: `${metric}_${channel}`,
        name: null,
        timestamp,
        data: {},
      })
    }
  }
  const filtered = rows
    .reverse()
    .filter(
      (a) =>
        (!person || a.customer_id === person.id) &&
        (query.type === undefined || query.type === a.type) &&
        (query.name === undefined || query.name === a.name),
    )
    .sort((a, b) => b.timestamp - a.timestamp)
  return page(context, "activities", filtered)
}

export function peopleByEmail(state: CustomerIoState, context: OperationContext) {
  const email = String(context.query.email ?? "").toLowerCase()
  if (!email) return error(400, "email is required")
  const results = state.profiles
    .list({ order: "oldest", where: (p) => p.email?.toLowerCase() === email })
    .map(({ value: p }) => ({ id: p.id, email: p.email, cio_id: p.cioId }))
  return jsonRes(200, { results })
}
