import { jsonRes, type OperationContext } from "@crvouga/mockingbird-service"
import { sortRows } from "./sorting.js"
import type { ClickRecord, FirstPromoterState } from "./state.js"

type Report = "chart" | "overview" | "source" | "url"
type Metrics = Record<string, number>
const selections = new Map([
  ["revenue", "revenue_amount"],
  ["clicks", "clicks_count"],
  ["customers", "customers_count"],
  ["referrals", "referrals_count"],
  ["cancellations", "cancelled_customers_count"],
])
const common = [
  "clicks_count",
  "customers_count",
  "referrals_count",
  "sales_count",
  "revenue_amount",
  "refunds_count",
  "cancelled_customers_count",
  "promoter_earnings_amount",
  "clicks_to_customers_cr",
  "clicks_to_referrals_cr",
  "referrals_to_customers_cr",
]
const invalid = (message: string) => jsonRes(422, { message, code: "invalid_params" })

function instant(raw: string, chart: boolean) {
  const date = raw.slice(0, 10)
  if (
    !/^\d{4}-\d\d-\d\d$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    return NaN
  if (
    chart
      ? raw !== date
      : !/^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(raw.slice(10))
  )
    return NaN
  return Date.parse(raw)
}

function period(time: number, group: string) {
  const d = new Date(time)
  if (group === "week") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  if (group === "month" || group === "year") d.setUTCDate(1)
  if (group === "year") d.setUTCMonth(0)
  return d.toISOString().slice(0, 10)
}

function select(metrics: Metrics, columns: string[]) {
  const values: Metrics = {}
  for (const column of columns) {
    const [from, to] = column.split("_to_")
    if (from && to) {
      const divisor = metrics[`${from}_count`] ?? 0
      values[column] = divisor ? (100 * (metrics[to.replace(/_cr$/, "_count")] ?? 0)) / divisor : 0
    } else values[column] = metrics[column] ?? 0
  }
  return values
}

export function promoterReport(
  state: FirstPromoterState,
  context: OperationContext,
  report: Report,
) {
  const promoter = state.find(context.params.id ?? "", "id")
  if (!promoter) return jsonRes(404, { message: "Promoter not found", code: "not_found" })
  const q = context.url.searchParams
  const chart = report === "chart"
  const dimension = report === "source" || report === "url" ? report : undefined
  const start = q.get(chart ? "period_from" : "start_date") ?? ""
  const end = q.get(chart ? "period_to" : "end_date") ?? ""
  const from = instant(start, chart)
  const until = instant(end, chart) + (chart ? 86_399_999 : 0)
  const group = q.get("group_by") ?? (chart ? "day" : "")
  if (!(from <= until) || !["day", "week", "month", "year"].includes(group))
    return invalid("Invalid report dates or grouping")
  const selection = q.get("selection") ?? ""
  const metric = selections.get(selection)
  const columns = chart
    ? metric
      ? [metric]
      : []
    : [...q.getAll("columns"), ...q.getAll("columns[]")].flatMap((value) => value.split(","))
  if (!columns.length)
    return invalid(chart ? "Invalid selection" : "param is missing or the value is empty: columns")
  const allowed = dimension
    ? common
    : [
        ...common,
        "signups_count",
        "active_customers",
        "net_revenue_amount",
        "non_link_customers",
        "promoter_paid_amount",
      ]
  for (const column of columns) {
    if (!dimension && ["monthly_churn", "3m_epc", "6m_epc"].includes(column))
      return jsonRes(501, {
        code: "mockingbird_unsupported",
        message: `Unsupported metric: ${column}`,
      })
    if (!allowed.includes(column) && !(dimension === "url" && column === "url"))
      return invalid(`Invalid column: ${column}`)
  }
  const limit = report === "source" ? (q.get("limit") ?? "20") : undefined
  if (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit))))
    return invalid("Invalid limit")
  const search = q.get("q")?.toLowerCase() ?? ""
  const groups = new Map<string, { total: Metrics; periods: Map<string, Metrics> }>()
  const record = (at: string, click: ClickRecord | undefined, changes: Metrics) => {
    const time = Date.parse(at)
    if (time < from || time > until) return
    const key = dimension ? (click?.[dimension] ?? "(direct)") : ""
    if (dimension && !key.toLowerCase().includes(search)) return
    if (
      dimension &&
      !columns.some(
        (column) => column === "url" || column.endsWith("_cr") || Object.hasOwn(changes, column),
      )
    )
      return
    const row = groups.get(key) ?? { total: {} as Metrics, periods: new Map<string, Metrics>() }
    const label = period(time, group)
    const bucket = row.periods.get(label) ?? {}
    for (const [column, delta] of Object.entries(changes)) {
      bucket[column] = (bucket[column] ?? 0) + delta
      row.total[column] = (row.total[column] ?? 0) + delta
    }
    row.periods.set(label, bucket)
    groups.set(key, row)
  }
  const clicks = new Map<string, ClickRecord>()
  for (const { value: c } of state.clicks.list({ where: (c) => c.promoter_id === promoter.id })) {
    clicks.set(c.tid, c)
    record(c.at, c, { clicks_count: 1 })
  }
  const referrals = new Map<number, ClickRecord | undefined>()
  let active = 0
  const changeActive = (time: string, delta: number) => {
    if (Date.parse(time) < from) active += delta
    else record(time, undefined, { active_customers: delta })
  }
  for (const { value: r } of state.referrals.list({
    where: (r) => r.promoter_id === promoter.id,
  })) {
    const click = clicks.get(r.tid ?? "")
    referrals.set(r.id, click)
    record(r.created_at, click, { referrals_count: 1, signups_count: 1 })
    if (r.customer_since)
      record(r.customer_since, click, { customers_count: 1, non_link_customers: click ? 0 : 1 })
    if (r.customer_since && columns.includes("active_customers")) changeActive(r.customer_since, 1)
    for (const interval of r.cancellations ?? []) {
      record(interval.at, click, { cancelled_customers_count: 1 })
      if (columns.includes("active_customers")) {
        changeActive(interval.at, -1)
        if (interval.reactivated_at) changeActive(interval.reactivated_at, 1)
      }
    }
  }
  for (const { value: s } of state.sales.list())
    if (referrals.has(s.referral_id))
      record(s.created_at, referrals.get(s.referral_id), {
        sales_count: 1,
        revenue_amount: s.sale_amount,
        net_revenue_amount: s.sale_amount,
      })
  for (const { value: r } of state.refunds.list())
    if (referrals.has(r.referral_id))
      record(r.created_at, referrals.get(r.referral_id), {
        refunds_count: 1,
        net_revenue_amount: r.sale_amount,
      })
  for (const { value: c } of state.commissions.list())
    if (
      c.status === "approved" &&
      c.unit === "cash" &&
      promoter.campaigns.some((e) => e.id === c.promoter_campaign_id)
    )
      record(c.created_at, referrals.get(c.referral_id ?? -1), {
        promoter_earnings_amount: c.amount,
      })
  if (columns.includes("promoter_paid_amount"))
    for (const { value: p } of state.payouts.list())
      if (p.promoter_id === promoter.id && p.paid_at && p.status === "completed")
        record(p.paid_at, undefined, { promoter_paid_amount: p.amount })

  const fields: Record<string, (row: { id: string; data: Metrics }) => number | string> = {}
  for (const key of columns) fields[key] = (row) => row.data[key] ?? 0
  fields[dimension ?? "period"] = (row) => row.id
  const render = (label: string, values: Metrics) => ({
    period: label,
    id: label,
    data: select(values, columns),
  })
  if (dimension) {
    const rows = Array.from(groups, ([id, { total, periods }]) => ({
      id,
      [dimension]: id,
      data: select(total, columns),
      sub_data: [...periods.keys()].sort().map((label) => render(label, periods.get(label) ?? {})),
    }))
    if (!sortRows(rows, q, fields)) return invalid("Invalid sorting")
    return jsonRes(200, limit === undefined ? rows : rows.slice(0, Number(limit)))
  }
  const periods = groups.get("")?.periods
  const rows = []
  const cursor = new Date(period(from, group))
  for (let count = 0; cursor.getTime() <= until; count++) {
    if (count >= 10000) return invalid("Too many periods")
    const label = cursor.toISOString().slice(0, 10)
    const data = periods?.get(label) ?? {}
    active += data.active_customers ?? 0
    if (chart || label.includes(search))
      rows.push(render(label, { ...data, active_customers: active }))
    if (group === "year") cursor.setUTCFullYear(cursor.getUTCFullYear() + 1)
    else if (group === "month") cursor.setUTCMonth(cursor.getUTCMonth() + 1)
    else cursor.setUTCDate(cursor.getUTCDate() + (group === "week" ? 7 : 1))
  }
  if (chart && metric)
    return jsonRes(200, {
      period_from: start,
      period_to: end,
      selection,
      group_by: group,
      selection_items: rows.map((row) => [row.period, row.data[metric]]),
    })
  if (!sortRows(rows, q, fields)) return invalid("Invalid sorting")
  return jsonRes(200, rows)
}
