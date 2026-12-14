import { jsonRes } from "@crvouga/mockingbird-service"
import { sortRows } from "./sorting.js"
import type { FirstPromoterState, PayoutRecord } from "./state.js"

const terms = {
  net_payout_days: 30,
  payout_cycle: "monthly",
  min_payment: 0,
  min_paying_customers: 0,
  terms_description: "Net 30",
  selected_payout_methods: [],
  payout_method_options: {},
  managed_payouts: false,
}

const isDate = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value

const isStatus = (value: unknown): value is PayoutRecord["status"] =>
  typeof value === "string" &&
  ["pending", "completed", "failed", "processing", "cancelled"].includes(value)

function group(rows: PayoutRecord[], key: (row: PayoutRecord) => string | number) {
  const groups = new Map<string | number, [PayoutRecord, ...PayoutRecord[]]>()
  for (const row of rows) {
    const id = key(row)
    const members = groups.get(id)
    if (members) members.push(row)
    else groups.set(id, [row])
  }
  return groups
}

function totals(rows: PayoutRecord[]) {
  const amount = rows.reduce((sum, row) => sum + row.amount, 0)
  return {
    amounts: { cash: amount },
    total_incl_tax: amount,
    promoters_count: new Set(rows.map((row) => row.promoter_id)).size,
  }
}

function dates(rows: PayoutRecord[]) {
  const earliest = rows.reduce<PayoutRecord | undefined>(
    (first, row) => (!first || first.due_date > row.due_date ? row : first),
    undefined,
  )
  return { due_date: earliest?.due_date ?? null, period_end: earliest?.period_end ?? null }
}

function stats(rows: PayoutRecord[], query: URLSearchParams) {
  const completed = rows.filter((row) => row.status === "completed")
  const periods = group(completed, (row) => `${row.period_start}/${row.period_end}`)
  const enabled = (key: string) => query.get(`stats_by[${key}]`) !== "false"
  return {
    meta: terms,
    data: {
      ...(enabled("paid_period") && {
        by_paid_period: [...periods.values()].map((period) => ({
          period_start: new Date(period[0].period_start).toISOString(),
          period_end: new Date(period[0].period_end).toISOString(),
          ...totals(period),
        })),
      }),
      ...(enabled("status") && {
        by_status: Object.fromEntries(
          [...group(rows, (row) => row.status)].map(([status, members]) => [
            status,
            totals(members),
          ]),
        ),
      }),
      ...(enabled("payout_method") && {
        by_payout_method: rows.length ? { not_set: totals(rows) } : {},
      }),
    },
  }
}

/** Read-only payout fixtures. A sale never schedules a payment. */
export class Payouts {
  constructor(
    private readonly state: FirstPromoterState,
    private readonly now: () => number,
  ) {}

  seed(body: Record<string, unknown>) {
    const {
      promoter_id,
      campaign_id,
      amount,
      period_start,
      period_end,
      status = "pending",
      paid_at,
    } = body
    if (
      typeof promoter_id !== "number" ||
      typeof campaign_id !== "number" ||
      !this.state.byId(promoter_id)?.campaigns.some((c) => c.campaign_id === campaign_id) ||
      !this.state.campaign(campaign_id) ||
      typeof amount !== "number" ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      !isDate(period_start) ||
      !isDate(period_end) ||
      period_start > period_end ||
      !isStatus(status) ||
      (paid_at !== undefined && (status !== "completed" || !isDate(paid_at)))
    )
      return
    const due_date =
      body.due_date === undefined
        ? new Date(Date.parse(period_end) + terms.net_payout_days * 86400000)
            .toISOString()
            .slice(0, 10)
        : body.due_date
    if (!isDate(due_date) || due_date < period_end) return
    const created_at = new Date(this.now()).toISOString()
    const row: PayoutRecord = {
      id: 93_000_000 + this.state.next("payout"),
      promoter_id,
      campaign_id,
      amount,
      period_start,
      period_end,
      status,
      due_date,
      created_at,
      paid_at:
        status === "completed" ? (paid_at ? new Date(paid_at).toISOString() : created_at) : null,
    }
    this.state.payouts.insert(String(row.id), row)
    return this.render(row)
  }

  private render(row: PayoutRecord) {
    const p = this.state.byId(row.promoter_id)
    const campaign = this.state.campaign(row.campaign_id)
    return {
      id: row.id,
      amount: row.amount,
      status: row.status,
      unit: "cash",
      total_incl_tax: row.amount,
      tax_rate: 0,
      created_at: row.created_at,
      paid_at: row.paid_at,
      period_start: new Date(row.period_start).toISOString(),
      period_end: new Date(row.period_end).toISOString(),
      payments_batch_id: null,
      processing_started_at: row.status === "processing" ? row.created_at : null,
      failed_at: row.status === "failed" ? row.created_at : null,
      error: null,
      payout_method: { method: "not_set", details: {}, managed_payouts: false },
      promoter: {
        id: row.promoter_id,
        email: p?.email ?? null,
        name: [p?.first_name, p?.last_name].filter(Boolean).join(" ") || p?.email || null,
      },
      campaign: {
        id: row.campaign_id,
        name: campaign?.name ?? null,
        color: campaign?.color ?? null,
      },
    }
  }

  read(query: URLSearchParams, view: "list" | "stats" | "due" | "group") {
    const invalid = () =>
      jsonRes(422, { message: "Invalid payout parameters", code: "invalid_params" })
    const ids = query.getAll("ids[]")
    const campaigns = [
      ...query.getAll("filters[campaign_id]"),
      ...query.getAll("filters[campaign_id][]"),
    ]
    const promoter = query.get("filters[promoter_id]")
    const status = query.get("filters[status]")
    const due = query.get("filters[due_period]")
    const payable = query.get("filters[only_payable]")
    const search = query.get("q")?.toLowerCase()
    const page = Number(query.get("page") ?? 1)
    const size = Number(query.get("per_page") ?? 20)
    if (
      [...ids, ...campaigns, ...(promoter === null ? [] : [promoter])].some(
        (id) => !/^[1-9]\d*$/.test(id),
      ) ||
      (status !== null && !isStatus(status)) ||
      (due !== null && !["next", "overdue", "custom"].includes(due)) ||
      (payable !== null && !["true", "false"].includes(payable)) ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isInteger(size) ||
      size < 1 ||
      size > 100
    )
      return invalid()

    const periods = (["period_start", "period_end"] as const).map((field) => ({
      field,
      from: query.get(`filters[${field}][from]`),
      to: query.get(`filters[${field}][to]`),
    }))
    for (const { from, to } of periods)
      if (
        (from !== null && !isDate(from)) ||
        (to !== null && !isDate(to)) ||
        (from && to && from > to)
      )
        return invalid()

    const today = new Date(this.now()).toISOString().slice(0, 10)
    const duePeriod = (row: PayoutRecord) => (row.due_date < today ? "overdue" : "next")
    const rows = this.state.payouts
      .list({
        order: "newest",
        where: (row) => {
          if (search) {
            const p = this.state.byId(row.promoter_id)
            if (
              ![p?.first_name, p?.last_name, p?.email].some((value) =>
                value?.toLowerCase().includes(search),
              )
            )
              return false
          }
          return (
            (!ids.length || ids.includes(String(row.id))) &&
            (!campaigns.length || campaigns.includes(String(row.campaign_id))) &&
            (!promoter || String(row.promoter_id) === promoter) &&
            (!status || row.status === status) &&
            (payable !== "true" || row.status === "pending") &&
            (!due || (row.status === "pending" && (due === "custom" || duePeriod(row) === due))) &&
            periods.every(
              ({ field, from, to }) => (!from || row[field] >= from) && (!to || row[field] <= to),
            )
          )
        },
      })
      .map((entry) => entry.value)
    if (
      !sortRows(rows, query, {
        amount: (row) => row.amount,
        period_start: (row) => row.period_start,
        period_end: (row) => row.period_end,
      })
    )
      return invalid()

    if (view === "stats") return jsonRes(200, stats(rows, query))
    const pending = rows.filter((row) => row.status === "pending")
    if (view === "due") {
      const bucket = (period: string) => {
        const subset = pending.filter((row) => duePeriod(row) === period)
        return { ...totals(subset), ...dates(subset) }
      }
      return jsonRes(200, {
        meta: terms,
        data: { next: bucket("next"), overdue: bucket("overdue"), custom: totals(pending) },
      })
    }
    const paginate = <T>(items: T[]) => items.slice((page - 1) * size, page * size)
    if (view === "list")
      return jsonRes(
        200,
        paginate(rows).map((row) => this.render(row)),
      )
    const summary = totals(rows)
    const groups = [...group(rows, (row) => row.promoter_id).values()]
    return jsonRes(200, {
      meta: {
        total: summary.total_incl_tax,
        total_incl_tax: summary.total_incl_tax,
        promoters_count: summary.promoters_count,
        ...dates(pending),
      },
      data: paginate(groups).map((members) => {
        const payouts = members.map((row) => this.render(row))
        const amount = totals(members).total_incl_tax
        return {
          promoter: payouts[0]?.promoter,
          payout_method: payouts[0]?.payout_method,
          payouts,
          payout_ids: members.map((row) => row.id),
          amount,
          total_incl_tax: amount,
          is_amount_payable: members.some((row) => row.status === "pending"),
        }
      }),
    })
  }
}
