import { jsonRes, type OperationContext } from "@crvouga/mockingbird-service"
import type { ContentList, CustomerIoState } from "./state.js"

type Item = Record<string, unknown>

/** Validate nested fixtures before setContent commits any workspace list. */
export function prepareContent(list: ContentList, items: Item[]): string | undefined {
  if (list !== "campaigns" && list !== "newsletters") return
  const field = list === "campaigns" ? "actions" : "contents"
  for (const [index, item] of items.entries()) {
    const rows = item[field]
    if (rows === undefined) continue
    const path = `${list}[${index}].${field}`
    if (!Array.isArray(rows)) return `${path}: expected an array of objects`
    const ids = new Set<number>()
    for (const [i, row] of rows.entries()) {
      if (!Number.isSafeInteger(row?.id) || ids.has(row.id)) {
        return `${path}[${i}]: expected a unique integer id`
      }
      ids.add(row.id)
    }
    if (list === "newsletters") item.content_ids = [...ids]
  }
  return undefined
}

export function newsletterMetadata({ contents: _contents, ...metadata }: Item) {
  return metadata
}

const findById = (items: Item[], id: string | undefined) =>
  items.find((item) => String(item.id) === id)

const ACTION_PAGE_SIZE = 10

/** App API v1 campaign actions and newsletter variants are scoped to their parent. */
export function registerContent(
  state: CustomerIoState,
  appError: (status: 400 | 404, message: string) => Response,
) {
  const missing = () => appError(404, "not found")
  const campaignFor = ({ params }: OperationContext) =>
    findById(state.contentOf("campaigns"), params.campaign_id)
  const newsletterFor = ({ params }: OperationContext) =>
    findById(state.contentOf("newsletters"), params.newsletter_id)

  return {
    GetCampaign(context: OperationContext) {
      const campaign = campaignFor(context)
      return campaign ? jsonRes(200, { campaign }) : missing()
    },
    ListCampaignActions(context: OperationContext) {
      const campaign = campaignFor(context)
      if (!campaign) return missing()
      const rows = (campaign.actions ?? []) as Item[]
      const { start } = context.query
      let offset = 0
      if (start !== undefined) {
        try {
          const match = /^actions:(\d+):(\d+)$/.exec(atob(String(start)))
          if (!match || match[1] !== String(campaign.id))
            return appError(400, "invalid start cursor")
          offset = Number(match[2])
          if (!Number.isSafeInteger(offset) || offset < 1 || offset % ACTION_PAGE_SIZE !== 0) {
            return appError(400, "invalid start cursor")
          }
        } catch {
          return appError(400, "invalid start cursor")
        }
      }
      const end = offset + ACTION_PAGE_SIZE
      const actions = rows.slice(offset, end)
      const next = end < rows.length ? btoa(`actions:${campaign.id}:${end}`) : undefined
      return jsonRes(200, { actions, next })
    },
    GetCampaignAction(context: OperationContext) {
      const action = findById(
        (campaignFor(context)?.actions ?? []) as Item[],
        context.params.action_id,
      )
      return action ? jsonRes(200, { action }) : missing()
    },
    GetNewsletter(context: OperationContext) {
      const row = newsletterFor(context)
      return row ? jsonRes(200, { newsletter: newsletterMetadata(row) }) : missing()
    },
    ListNewsletterVariants(context: OperationContext) {
      const row = newsletterFor(context)
      return row ? jsonRes(200, { contents: row.contents ?? [] }) : missing()
    },
    GetNewsletterVariant(context: OperationContext) {
      const content = findById(
        (newsletterFor(context)?.contents ?? []) as Item[],
        context.params.content_id,
      )
      return content ? jsonRes(200, { content }) : missing()
    },
  }
}
