import type { StoredEvent } from "./state.js"

const DAY = 86_400_000
const compact = (iso: string) => iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")

// Interpret UTC fields as wall-clock fields, then solve for the offset on that day.
// A series crossing DST must not advance by fixed 24-hour instants.
function zone(timeZone: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  })
  const wall = (ms: number) => {
    const parts = format.formatToParts(ms)
    const read = (field: string) => Number(parts.find((part) => part.type === field)?.value)
    return Date.UTC(
      read("year"),
      read("month") - 1,
      read("day"),
      read("hour"),
      read("minute"),
      read("second"),
      new Date(ms).getUTCMilliseconds(),
    )
  }
  const instant = (local: number) => {
    let ms = local
    for (let i = 0; i < 3; i++) {
      const diff = local - wall(ms)
      if (!diff) break
      ms += diff
    }
    return ms
  }
  return { wall, instant }
}

type EventTime = { dateTime?: string; timeZone?: string; date?: string }

const offset = /(?:Z|[+-]\d\d:\d\d)$/i

/** Explicit offsets identify an instant. Floating timestamps use the event's zone. */
export function timeOf(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined
  const { dateTime, date, timeZone } = value as EventTime
  if (dateTime === undefined && date === undefined) return undefined
  if (date !== undefined && dateTime !== undefined) return Number.NaN
  if (timeZone !== undefined && (typeof timeZone !== "string" || /^[+-]/.test(timeZone)))
    return Number.NaN
  try {
    const tz = timeZone === undefined ? undefined : zone(timeZone)
    if (date !== undefined) {
      if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date)) return Number.NaN
      const day = Date.parse(date)
      return new Date(day).toISOString().startsWith(date) ? day : Number.NaN
    }
    if (typeof dateTime !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d/i.test(dateTime))
      return Number.NaN
    if (offset.test(dateTime)) return Date.parse(dateTime)
    const local = Date.parse(`${dateTime}Z`)
    return tz && Number.isFinite(local) ? tz.instant(local) : Number.NaN
  } catch (error) {
    if (error instanceof RangeError) return Number.NaN
    throw error
  }
}

export function parseBound(value: string) {
  return offset.test(value) ? Date.parse(value) : Number.NaN
}

export function expand(row: StoredEvent, upper?: number): StoredEvent[] {
  const { recurrence, ...parent } = row.event
  if (!Array.isArray(recurrence) || !recurrence.length) return [row]
  const unsupported = () =>
    new RangeError(
      "Expected bounded DAILY or WEEKLY recurrence with optional COUNT, INTERVAL and EXDATE",
    )
  const rules = recurrence.filter((line) => typeof line === "string" && line.startsWith("RRULE:"))
  if (
    rules.length !== 1 ||
    !/^RRULE:FREQ=(DAILY|WEEKLY)(;(INTERVAL|COUNT)=[1-9]\d*)*$/.test(rules[0])
  )
    throw unsupported()
  const params = new URLSearchParams(rules[0].slice(6).replaceAll(";", "&"))
  const count = Number(params.get("COUNT") ?? Infinity)
  const step = DAY * Number(params.get("INTERVAL") ?? 1) * (params.get("FREQ") === "WEEKLY" ? 7 : 1)
  if (upper === undefined && count > 10000) throw unsupported()
  const start = parent.start as EventTime
  const end = parent.end as EventTime
  const tz = start.timeZone ?? "UTC"
  const { wall, instant } = zone(tz)
  const excluded = new Set<string>()
  for (const line of recurrence) {
    if (line === rules[0]) continue
    if (typeof line !== "string") throw unsupported()
    const m = /^EXDATE(?:;VALUE=DATE|;TZID=([^:]+))?:(.+)$/.exec(line)
    if (!m?.[2] || (m[1] && m[1] !== tz)) throw unsupported()
    for (const date of m[2].split(",")) {
      if (!/^\d{8}(T\d{6}Z?)?$/.test(date)) throw unsupported()
      excluded.add(date)
    }
  }
  const local = (t: EventTime) => {
    if (t.date) return Date.parse(t.date)
    if (!t.dateTime) throw unsupported()
    return offset.test(t.dateTime) ? wall(Date.parse(t.dateTime)) : Date.parse(`${t.dateTime}Z`)
  }
  const base = local(start)
  const finish = local(end)
  const instances: StoredEvent[] = []
  for (let i = 0; i < count; i++) {
    const time = base + i * step
    const ms = start.date ? time : instant(time)
    if (upper !== undefined && ms >= upper) break
    if (i >= 10000) throw unsupported()
    const iso = new Date(ms).toISOString()
    const key = compact(iso)
    const date = compact(new Date(time).toISOString()).slice(0, 8)
    if (
      excluded.has(key) ||
      excluded.has(date) ||
      excluded.has(compact(new Date(time).toISOString()).slice(0, -1))
    )
      continue
    const originalStartTime = start.date ? { date: iso.slice(0, 10) } : { ...start, dateTime: iso }
    const nextEnd = end.date
      ? { date: new Date(finish + i * step).toISOString().slice(0, 10) }
      : { ...end, dateTime: new Date(instant(finish + i * step)).toISOString() }
    instances.push({
      ...row,
      event: {
        ...parent,
        id: `${parent.id}_${start.date ? date : key}`,
        recurringEventId: parent.id,
        originalStartTime,
        start: originalStartTime,
        end: nextEnd,
      },
    })
  }
  return instances
}
