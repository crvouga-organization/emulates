import { jsonRes } from "@crvouga/mockingbird-service"
import { sortRows } from "./sorting.js"
import type { FirstPromoterState, PromoterRecord } from "./state.js"

export function listPromoters(
  state: FirstPromoterState,
  query: URLSearchParams,
  render: (promoter: PromoterRecord) => unknown,
) {
  const search = query.get("q")?.trim().toLowerCase()
  const ids = new Set(query.getAll("ids[]"))
  const filter = (query.get("filters[archived]") ?? query.get("archived") ?? "false").replace(
    /^`(.*)`$/,
    "$1",
  )
  if (
    !["true", "false", "yes", "no"].includes(filter) ||
    [...ids].some((id) => !/^[1-9]\d*$/.test(id))
  )
    return jsonRes(422, { message: "Invalid promoter filters", code: "invalid_parameters" })
  const archived = filter === "true" || filter === "yes"
  const rows = state.all().filter((p) => {
    if ((p.state === "archived") !== archived || (ids.size && !ids.has(String(p.id)))) return false
    if (!search) return true
    const name = [p.first_name, p.last_name].filter(Boolean).join(" ")
    return [p.email, name, ...p.campaigns.map((c) => c.ref_token)].some((value) =>
      value.toLowerCase().includes(search),
    )
  })
  const totals = new Map<number, ReturnType<FirstPromoterState["salesTotals"]>>()
  const stats = (p: PromoterRecord) => {
    const result = totals.get(p.id) ?? state.salesTotals(p.id)
    totals.set(p.id, result)
    return result
  }
  if (
    !sortRows(rows, query, {
      clicks_count: (p) => p.clicks,
      customers_count: (p) => stats(p).customers_count,
      referrals_count: (p) => stats(p).referrals_count,
      revenue_amount: (p) => stats(p).revenue_amount,
      joined_at: (p) => Date.parse(p.created_at),
    })
  )
    return jsonRes(422, { message: "Invalid promoter sorting", code: "invalid_parameters" })
  const page = Math.max(1, Math.floor(Number(query.get("page")) || 1))
  const size = Math.min(100, Math.max(1, Math.floor(Number(query.get("per_page")) || 20)))
  return jsonRes(200, {
    data: rows.slice((page - 1) * size, page * size).map(render),
    meta: { pending_count: rows.filter((p) => p.state === "pending").length },
  })
}

export function restorePromoter(state: FirstPromoterState, id: number, now: string) {
  const record = state.byId(id)
  if (!record) return `Promoter ${id} not found`
  if (record.state !== "archived") return
  const live = state.all().filter((p) => p.state !== "archived")
  if (live.some((p) => p.email.toLowerCase() === record.email.toLowerCase()))
    return `Promoter ${id}: email has already been taken`
  if (record.cust_id !== null && live.some((p) => p.cust_id === record.cust_id))
    return `Promoter ${id}: cust_id has already been taken`
  if (
    live.some((p) =>
      p.campaigns.some((c) => record.campaigns.some((old) => old.ref_token === c.ref_token)),
    )
  )
    return `Promoter ${id}: ref_token has already been taken`
  const { state_before_archive, ...promoter } = record
  state.promoters.update(String(id), {
    ...promoter,
    state: state_before_archive ?? "accepted",
    archived_at: null,
    updated_at: now,
  })
  return undefined
}

export function referralUrl(website: string, token: string, subId?: string | null) {
  const [base, fragment] = website.split(/#(.*)/)
  const [path, query] = (base ?? "").split(/\?(.*)/)
  const params = new URLSearchParams(query)
  params.set("fpr", token)
  if (subId) params.set("sub_id", subId)
  return `${path}?${params}${fragment === undefined ? "" : `#${fragment}`}`
}

export function referralLinks(state: FirstPromoterState, promoter: PromoterRecord) {
  const settings = state.current()
  return promoter.campaigns.flatMap((entry) => {
    const campaign = settings.campaigns.find((c) => c.id === entry.campaign_id)
    const info = {
      id: String(entry.campaign_id),
      name: campaign?.name ?? `Campaign ${entry.campaign_id}`,
      color: campaign?.color ?? null,
      language: null,
    }
    const links = state.referralLinks.list({
      order: "oldest",
      where: (link) => link.promoter_campaign_id === entry.id,
    })
    return [
      {
        id: null,
        name: "Default",
        url: referralUrl(settings.website, entry.ref_token),
        is_default: true,
        source: "campaign",
        sub_id: null,
        campaign: info,
      },
      ...links.map(({ id, value }) => ({
        id,
        name: value.name,
        url: referralUrl(value.url, entry.ref_token, value.sub_id),
        is_default: false,
        source: "promoter",
        sub_id: value.sub_id,
        campaign: info,
      })),
    ]
  })
}
