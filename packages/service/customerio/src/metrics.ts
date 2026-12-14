import { jsonRes, type OperationContext } from "@crvouga/mockingbird-service"
import type { CustomerIoState } from "./state.js"

const DELIVERY = [
  "attempted",
  "bounced",
  "clicked",
  "converted",
  "created",
  "deferred",
  "delivered",
  "drafted",
  "failed",
  "human_clicked",
  "human_opened",
  "link_untracked",
  "machine_clicked",
  "open_untracked",
  "opened",
  "prefetch_opened",
  "replied",
  "sent",
  "spammed",
  "suppressed",
  "topic_unsubscribed",
  "tracking_consent_denied",
  "tracking_consent_granted",
  "undeliverable",
  "unsubscribed",
  "untracked",
]
const JOURNEY = [
  "started",
  "activated",
  "messaged",
  "converted",
  "exited_early",
  "finished",
  "never_activated",
]
const TYPES = {
  campaigns: [
    "email",
    "webhook",
    "twilio",
    "whatsapp",
    "slack",
    "push",
    "web_push",
    "in_app",
    "live_notification",
  ],
  newsletters: ["email", "webhook", "twilio", "push", "in_app", "inbox"],
}
const MAX_STEPS = { hours: 24, days: 45, weeks: 12, months: 121 }
type Period = keyof typeof MAX_STEPS
const aliases = new Map<string, Period>([
  ["hourly", "hours"],
  ["daily", "days"],
  ["weekly", "weeks"],
  ["monthly", "months"],
])

export function validateMetrics(items: Record<string, unknown>[]): string | undefined {
  for (const [i, row] of items.entries()) {
    const error = `metrics[${i}]`
    const campaign = row.campaign_id !== undefined
    if (
      campaign === (row.newsletter_id !== undefined) ||
      !Number.isSafeInteger(campaign ? row.campaign_id : row.newsletter_id)
    ) {
      return `${error}: expected campaign_id or newsletter_id`
    }
    if (
      !Number.isSafeInteger(row.timestamp) ||
      !Number.isFinite(new Date(Number(row.timestamp) * 1000).getTime())
    ) {
      return `${error}: expected Unix timestamp in seconds`
    }
    const journey = row.journey !== undefined
    if (journey && (!campaign || row.type !== undefined || row.counts !== undefined)) {
      return `${error}: journey requires a campaign without delivery fields`
    }
    if (
      !journey &&
      (typeof row.type !== "string" ||
        !TYPES[campaign ? "campaigns" : "newsletters"].includes(row.type))
    ) {
      return `${error}: invalid channel type`
    }
    const counts = journey ? row.journey : row.counts
    if (
      !counts ||
      typeof counts !== "object" ||
      Array.isArray(counts) ||
      Object.entries(counts).some(
        ([key, count]) =>
          !(journey ? JOURNEY : DELIVERY).includes(key) ||
          !Number.isSafeInteger(count) ||
          count < 0,
      )
    ) {
      return `${error}: expected non-negative integer metric counts`
    }
  }
  return undefined
}

/** Calendar indexes avoid treating a local day as 24 elapsed hours across DST. */
function calendar(timeZone: string, period: Period, anchor: number) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  })
  const local = (seconds: number) => {
    const parts = Object.fromEntries(
      formatter.formatToParts(seconds * 1000).map(({ type, value }) => [type, value]),
    )
    const { year, month, day, hour, minute, second, timeZoneName } = parts
    const date = Date.UTC(Number(year), Number(month) - 1, Number(day))
    const offset =
      (date / 1000 + Number(hour) * 3600 + Number(minute) * 60 + Number(second) - seconds) / 60
    const zone =
      (offset < 0 ? "-" : "+") +
      String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0") +
      String(Math.abs(offset) % 60).padStart(2, "0")
    return {
      stamp: `${year}-${month}-${day} ${hour}:${minute}:${second} ${zone} ${timeZoneName}`,
      date: date / 86400000,
      month: Number(year) * 12 + Number(month),
      offset,
    }
  }
  const shift = local(anchor).offset * 60
  const bucket = (seconds: number) => {
    if (period === "hours") return Math.floor((seconds + shift) / 3600)
    const { date, month } = local(seconds)
    if (period === "months") return month
    // The Unix epoch was a Thursday. Weeks start on Sunday.
    return period === "weeks" ? Math.floor((date + 4) / 7) : date
  }
  return { local, bucket }
}

export function registerMetrics(
  state: CustomerIoState,
  now: () => number,
  appError: (status: number, message: string) => Response,
) {
  const read = (
    { params, query }: OperationContext,
    parent: keyof typeof TYPES,
    journey = false,
  ) => {
    const key = parent === "campaigns" ? "campaign_id" : "newsletter_id"
    const id = params[key]
    if (!state.contentOf(parent).some((row) => String(row.id) === id))
      return appError(404, "not found")
    const explicit = journey || (parent === "campaigns" && query.version === "2")
    const res = String(
      explicit ? (journey ? query.resolution : query.res) : (query.period ?? "days"),
    )
    const period = explicit ? (aliases.get(res) ?? res) : res
    if (!Object.hasOwn(MAX_STEPS, period)) return appError(400, "invalid resolution")
    const type = journey ? "" : String(query.type ?? "")
    if (type && !TYPES[parent].includes(type)) return appError(400, "invalid type")
    const start = explicit ? Number(query.start) : 0
    const end = explicit ? Number(query.end) : Math.floor(now() / 1000) + 1
    if (explicit) {
      const max = new Date(start * 1000)
      max.setUTCFullYear(max.getUTCFullYear() + 10)
      if (
        !/^\d+$/.test(String(query.start)) ||
        !/^\d+$/.test(String(query.end)) ||
        !Number.isFinite(max.getTime()) ||
        end <= start ||
        end > max.getTime() / 1000
      ) {
        return appError(400, "invalid time window")
      }
    }
    const zone = explicit ? (journey ? "UTC" : String(query.tz ?? "UTC")) : "America/New_York"
    let time: ReturnType<typeof calendar>
    try {
      time = calendar(zone, period as Period, explicit ? start : end - 1)
    } catch {
      return appError(400, "invalid timezone")
    }
    const last = time.bucket(end - 1)
    let first = time.bucket(start)
    if (!explicit) {
      const max = MAX_STEPS[period as Period]
      const steps = Number(query.steps ?? (period === "months" ? 12 : max))
      if (!Number.isInteger(steps) || steps < 0) return appError(400, "invalid steps")
      first = last - Math.min(max, Math.max(2, steps || max)) + 1
    }
    const series = Object.fromEntries(
      (journey ? JOURNEY : DELIVERY).map((name) => [name, Array<number>(last - first + 1).fill(0)]),
    )
    for (const row of state.contentOf("metrics")) {
      const at = Number(row.timestamp)
      if (String(row[key]) !== id || at < start || at >= end || (type && row.type !== type))
        continue
      const counts = (journey ? row.journey : row.counts) as Record<string, number> | undefined
      if (!counts) continue
      const index = time.bucket(at) - first
      if (index < 0 || index > last - first) continue
      for (const [key, values] of Object.entries(series))
        values[index] = (values[index] ?? 0) + (counts[key] ?? 0)
    }
    if (journey) return jsonRes(200, { journey_metric: series })
    const metric = { series, ...(parent === "newsletters" && type ? { type } : {}) }
    return jsonRes(
      200,
      explicit
        ? { start: time.local(start).stamp, end: time.local(end).stamp, res, metric }
        : { metric },
    )
  }
  return {
    CampaignMetrics: (context: OperationContext) => read(context, "campaigns"),
    CampaignJourneyMetrics: (context: OperationContext) => read(context, "campaigns", true),
    GetNewsletterMetrics: (context: OperationContext) => read(context, "newsletters"),
  }
}
