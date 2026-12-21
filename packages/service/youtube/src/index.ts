import type { FetchAPI } from "@crvouga/emulates-core"
import {
  type APIOptions,
  bootSqlite,
  Collection,
  createService,
  defineOperations,
  jsonRes,
  type OperationContext,
  type Service,
} from "@crvouga/emulates-service"
import type { Hono } from "hono"
import {
  CHANNEL_PARTS,
  CHANNEL_THUMBNAIL_SIZES,
  channel,
  channelByHandle,
  channelById,
  channelDescription,
  channels,
  dayOf,
  etag,
  publishedMs,
  searchChannel,
  searchVideo,
  THUMBNAIL_FILES,
  VIDEO_PARTS,
  video,
  videoById,
  videoChannelId,
  videoDescription,
  videoLanguage,
  videos,
  videoTitle,
} from "./catalog.js"
import type { YoutubeChannel, YoutubeVideo } from "./corpus-types.js"
import { document, type SupportedOperationId } from "./generated/openapi.js"
import { unit } from "./hash.js"

export { CORPUS, channels, movies, videos } from "./catalog.js"
export type { YoutubeChannel, YoutubeCorpus, YoutubeMovie, YoutubeVideo } from "./corpus-types.js"
export type { OperationId, SupportedOperationId } from "./generated/openapi.js"
export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export { createRuntime, YOUTUBE_PRESETS } from "./runtime.js"
export const YOUTUBE_NAMESPACE = "youtube"
/** The API key accepted by default (`?key=` or `x-goog-api-key`). */
export const DEFAULT_YOUTUBE_KEY = "mock_youtube_key"
/** Quota units each method costs, from the Data API quota table. */
export const QUOTA_COSTS: Record<string, number> = {
  SearchList: 100,
  VideosList: 1,
  ChannelsList: 1,
}

export type YoutubeAPIOptions = APIOptions & {
  /** Accepted API keys. Default: `["mock_youtube_key"]`. */
  apiKeys?: string[]
  /** Units a namespace may spend per Pacific-time day; `null` (default) never runs out. */
  dailyQuota?: number | null
  /** Persist daily usage counts even when `dailyQuota` is `null`. Default `true`. */
  trackQuota?: boolean
  publicNamespace?: string
  adminPrefix?: string
}
export type QuotaState = {
  day: string
  used: number
  limit: number | null
  remaining: number | null
}

export const youtubeKey = (request: Request): string | undefined =>
  new URL(request.url).searchParams.get("key") || request.headers.get("x-goog-api-key") || undefined

type GoogleError = {
  message: string
  domain: string
  reason: string
  location?: string
  locationType?: string
}
const STATUS: Record<number, string> = {
  400: "INVALID_ARGUMENT",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
}
/** Google's JSON error envelope. */
export const googleError = (code: number, error: GoogleError): Response =>
  jsonRes(code, {
    error: {
      code,
      message: error.message,
      errors: [error],
      ...(STATUS[code] ? { status: STATUS[code] } : {}),
    },
  })
const QUOTA_MESSAGE =
  'The request cannot be completed because you have exceeded your <a href="/youtube/v3/getting-started#quota">quota</a>.'
export const quotaExceeded = (): Response =>
  googleError(403, { message: QUOTA_MESSAGE, domain: "youtube.quota", reason: "quotaExceeded" })
const parameterError = (reason: string, message: string, location: string, domain = "global") =>
  googleError(400, { message, domain, reason, location, locationType: "parameter" })
class YoutubeFailure extends Error {
  constructor(readonly response: Response) {
    super("youtube request rejected")
  }
}

const parts = (context: OperationContext, allowed: Set<string>): Set<string> => {
  const raw = context.url.searchParams.get("part")
  if (!raw) throw new YoutubeFailure(parameterError("required", "Required parameter: part", "part"))
  const names = raw
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
  for (const name of names)
    if (!allowed.has(name))
      throw new YoutubeFailure(parameterError("unknownPart", `'${name}'`, "part", "youtube.part"))
  return new Set(names)
}
const maxResults = (context: OperationContext, fallback: number): number => {
  const raw = context.url.searchParams.get("maxResults")
  if (raw === null || raw === "") return fallback
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value > 50)
    throw new YoutubeFailure(
      parameterError(
        "invalidParameter",
        `Invalid value '${raw}'. Values must be within the range: [0, 50]`,
        "maxResults",
      ),
    )
  return value
}
const varint = (value: number): number[] => {
  const out: number[] = []
  let rest = value
  while (rest > 127) {
    out.push((rest & 127) | 128)
    rest = Math.floor(rest / 128)
  }
  out.push(rest)
  return out
}
/** Page tokens carry the offset the way YouTube's do (`CAUQAA` is offset 5, forward). */
export const pageToken = (offset: number, backward: boolean): string =>
  btoa(String.fromCharCode(0x08, ...varint(offset), 0x10, backward ? 1 : 0)).replace(/=+$/, "")
const offsetOf = (context: OperationContext): number => {
  const raw = context.url.searchParams.get("pageToken")
  if (!raw) return 0
  const invalid = () =>
    new YoutubeFailure(
      parameterError(
        "invalidPageToken",
        "The request specifies an invalid page token.",
        "pageToken",
        "youtube.parameter",
      ),
    )
  let bytes: number[]
  try {
    bytes = [...atob(raw.padEnd(Math.ceil(raw.length / 4) * 4, "="))].map((c) => c.charCodeAt(0))
  } catch {
    throw invalid()
  }
  if (bytes[0] !== 0x08) throw invalid()
  let offset = 0,
    shift = 1,
    index = 1
  for (; index < bytes.length; index++) {
    const byte = bytes[index] ?? 0
    offset += (byte & 127) * shift
    shift *= 128
    if (byte < 128) break
  }
  if (bytes[index + 1] !== 0x10 || bytes.length !== index + 3) throw invalid()
  return offset
}
const page = <T>(items: T[], context: OperationContext, size: number) => {
  const offset = offsetOf(context)
  if (offset > items.length)
    throw new YoutubeFailure(
      parameterError(
        "invalidPageToken",
        "The request specifies an invalid page token.",
        "pageToken",
        "youtube.parameter",
      ),
    )
  return {
    slice: items.slice(offset, offset + size),
    ...(size > 0 && offset + size < items.length
      ? { nextPageToken: pageToken(offset + size, false) }
      : {}),
    ...(offset > 0 ? { prevPageToken: pageToken(Math.max(0, offset - size), true) } : {}),
  }
}
const normalize = (text: string): string[] =>
  text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
/** Share of query words found in the title (twice the weight) and the description. */
const relevance = (query: string[], title: string, description: string): number => {
  if (query.length === 0) return 1
  const titleWords = normalize(title)
  const descriptionWords = normalize(description)
  let score = 0,
    matched = 0
  for (const term of query) {
    const inTitle = titleWords.some((word) => word.startsWith(term))
    const inDescription = descriptionWords.some((word) => word.startsWith(term))
    if (inTitle || inDescription) matched++
    score += inTitle ? 2 : inDescription ? 1 : 0
  }
  if (matched * 2 < query.length) return 0
  return score + (normalize(title).join(" ").includes(query.join(" ")) ? query.length * 2 : 0)
}
const pacificDay = (now: number): string => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(now))
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ""
  return `${get("year")}-${get("month")}-${get("day")}`
}

export class YoutubeAPI implements FetchAPI {
  readonly app: Hono
  /** Units spent per Pacific-time day, keyed `YYYY-MM-DD`. */
  readonly usage: Collection<{ used: number }>
  /** `limit`: the daily quota set by `PUT /__admin/quota`, overriding the constructor's. */
  readonly settings: Collection<{ limit: number | null }>
  private readonly service: Service
  private readonly basePath: string
  private readonly prefix: string
  private readonly now: () => number
  private readonly defaultLimit: number | null
  private readonly trackQuota: boolean
  constructor(options: YoutubeAPIOptions = {}) {
    const sqlite = bootSqlite(options.sqlite),
      namespace = options.namespace ?? YOUTUBE_NAMESPACE
    this.prefix = options.adminPrefix ?? "/__admin"
    this.now = options.now ?? Date.now
    this.defaultLimit = options.dailyQuota ?? null
    this.trackQuota = options.trackQuota ?? true
    const publicNamespace = options.publicNamespace ?? "default"
    this.basePath =
      publicNamespace === "default"
        ? ""
        : `${this.prefix}/ns/${encodeURIComponent(publicNamespace)}`
    this.usage = new Collection(sqlite, namespace, "usage")
    this.settings = new Collection(sqlite, namespace, "settings")
    const keys = options.apiKeys ?? [DEFAULT_YOUTUBE_KEY]
    const guard =
      (handler: (context: OperationContext) => Response) => (context: OperationContext) => {
        try {
          return handler(context)
        } catch (error) {
          if (error instanceof YoutubeFailure) return error.response
          throw error
        }
      }
    this.service = createService({
      sqlite,
      namespace,
      document,
      now: this.now,
      notFound: () =>
        googleError(404, { message: "Not Found", domain: "global", reason: "notFound" }),
      onError: (error) => {
        throw error
      },
      before: (context) => {
        const cost = QUOTA_COSTS[context.operation.operationId]
        if (cost === undefined) return undefined
        const key = youtubeKey(context.request)
        if (!key)
          return googleError(403, {
            message: "The request is missing a valid API key.",
            domain: "global",
            reason: "forbidden",
          })
        if (!keys.includes(key))
          return googleError(400, {
            message: "API key not valid. Please pass a valid API key.",
            domain: "usageLimits",
            reason: "keyInvalid",
          })
        return this.charge(cost)
      },
      handlers: defineOperations<SupportedOperationId>({
        SearchList: guard((context) => this.search(context)),
        VideosList: guard((context) => this.videos(context)),
        ChannelsList: guard((context) => this.channels(context)),
        GetVideoThumbnail: (context) =>
          thumbnail(
            context.params.video_id ?? "",
            THUMBNAIL_FILES[context.params.file ?? ""],
            videoById.has(context.params.video_id ?? ""),
          ),
        GetChannelThumbnail: (context) => {
          const size = CHANNEL_THUMBNAIL_SIZES[(context.params.file ?? "").replace(/\.jpg$/, "")]
          return thumbnail(
            context.params.channel_id ?? "",
            size === undefined ? undefined : [size, size],
            channelById.has(context.params.channel_id ?? ""),
          )
        },
      }),
    })
    this.app = this.service.app
  }
  fetch(request: Request): Promise<Response> {
    return this.service.fetch(request)
  }
  async reset(): Promise<void> {
    await this.service.reset()
  }
  /** Today's quota use in this namespace. */
  quota(): QuotaState {
    const day = pacificDay(this.now())
    const used = this.usage.get(day)?.used ?? 0
    const stored = this.settings.get("quota")
    const limit = stored ? stored.limit : this.defaultLimit
    return { day, used, limit, remaining: limit === null ? null : Math.max(0, limit - used) }
  }
  /** Set the daily limit (`null` for none) and, optionally, today's spent units. */
  setQuota(update: { limit?: number | null; used?: number }): QuotaState {
    if (update.limit !== undefined) this.settings.insert("quota", { limit: update.limit })
    if (update.used !== undefined)
      this.usage.insert(pacificDay(this.now()), { used: Math.max(0, update.used) })
    return this.quota()
  }
  private charge(cost: number): Response | undefined {
    const state = this.quota()
    if (state.limit !== null && state.used + cost > state.limit) return quotaExceeded()
    if (this.trackQuota || state.limit !== null)
      this.usage.insert(state.day, { used: state.used + cost })
    return undefined
  }
  private thumbs(context: OperationContext) {
    const base = `${context.url.origin}${this.basePath}${this.prefix}/blobs/`
    return (path: string) => `${base}${path}`
  }
  private search(context: OperationContext): Response {
    const params = context.url.searchParams
    const wanted = parts(context, new Set(["id", "snippet"]))
    const size = maxResults(context, 5)
    const types = new Set(
      (params.get("type") || "video,channel,playlist").split(",").map((each) => each.trim()),
    )
    const videoOnly = [
      "videoEmbeddable",
      "videoDefinition",
      "videoDuration",
      "videoCaption",
      "videoLicense",
      "videoType",
      "videoCategoryId",
      "videoDimension",
      "videoSyndicated",
      "eventType",
    ].some((name) => params.has(name))
    if (videoOnly && (types.size !== 1 || !types.has("video")))
      throw new YoutubeFailure(
        googleError(400, {
          message: "Request contains an invalid argument.",
          domain: "youtube.search",
          reason: "invalidSearchFilter",
        }),
      )
    const today = dayOf(this.now())
    const query = normalize(params.get("q") ?? "")
    const language = params.get("relevanceLanguage")?.slice(0, 2).toLowerCase()
    const channelId = params.get("channelId")
    const after = params.get("publishedAfter")
    const before = params.get("publishedBefore")
    const afterMs = after ? Date.parse(after) : undefined
    const beforeMs = before ? Date.parse(before) : undefined
    for (const [name, value] of [
      ["publishedAfter", afterMs],
      ["publishedBefore", beforeMs],
    ] as const)
      if (value !== undefined && Number.isNaN(value))
        throw new YoutubeFailure(
          parameterError("invalidParameter", `Invalid value '${params.get(name)}'.`, name),
        )
    const embeddable = params.get("videoEmbeddable")
    type Hit = {
      score: number
      date: number
      views: number
      title: string
      id: string
      render: () => unknown
    }
    const hits: Hit[] = []
    if (types.has("video"))
      for (const each of videos) {
        const published = publishedMs(each, today)
        if (published > this.now()) continue
        if (channelId && videoChannelId(each) !== channelId) continue
        if (embeddable === "true" && !each.embeddable) continue
        if (afterMs !== undefined && published < afterMs) continue
        if (beforeMs !== undefined && published >= beforeMs) continue
        let score = relevance(query, videoTitle(each), videoDescription(each, today))
        if (score === 0) continue
        if (language && videoLanguage(each) === language) score += 0.5
        if (each.official) score += 0.25
        hits.push({
          score,
          date: published,
          views: each.views,
          title: videoTitle(each),
          id: each.id,
          render: () => searchVideo(each, wanted, this.thumbs(context), today),
        })
      }
    if (types.has("channel") && !embeddable)
      for (const each of channels) {
        if (channelId && each.id !== channelId) continue
        const published = Date.parse(each.published)
        if (afterMs !== undefined && published < afterMs) continue
        if (beforeMs !== undefined && published >= beforeMs) continue
        const score = relevance(query, each.title, channelDescription(each))
        if (score === 0) continue
        hits.push({
          score,
          date: published,
          views: each.subscribers,
          title: each.title,
          id: each.id,
          render: () => searchChannel(each, wanted, this.thumbs(context)),
        })
      }
    const order = params.get("order") ?? "relevance"
    const rank: Record<string, (a: Hit, b: Hit) => number> = {
      relevance: (a, b) => b.score - a.score || b.views - a.views,
      date: (a, b) => b.date - a.date,
      viewCount: (a, b) => b.views - a.views,
      rating: (a, b) => b.views - a.views,
      videoCount: (a, b) => b.views - a.views,
      title: (a, b) => a.title.localeCompare(b.title),
    }
    const sorter = rank[order]
    if (!sorter)
      throw new YoutubeFailure(
        parameterError("invalidParameter", `Invalid value '${order}'.`, "order"),
      )
    hits.sort((a, b) => sorter(a, b) || a.id.localeCompare(b.id))
    const { slice, ...tokens } = page(hits, context, size)
    const items = slice.map((hit) => hit.render())
    return jsonRes(200, {
      kind: "youtube#searchListResponse",
      etag: etag({ items, tokens }),
      ...tokens,
      regionCode: (params.get("regionCode") ?? "US").toUpperCase(),
      pageInfo: { totalResults: hits.length, resultsPerPage: size },
      items,
    })
  }
  private videos(context: OperationContext): Response {
    const params = context.url.searchParams
    const wanted = parts(context, VIDEO_PARTS)
    const today = dayOf(this.now())
    const thumbs = this.thumbs(context)
    const ids = params.get("id")
    const chart = params.get("chart")
    let selected: YoutubeVideo[]
    let tokens: { nextPageToken?: string; prevPageToken?: string } = {}
    let size: number
    if (ids !== null) {
      const list = ids
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
      if (list.length > 50)
        throw new YoutubeFailure(
          parameterError("invalidParameter", "Too many video ids; the limit is 50.", "id"),
        )
      selected = list.flatMap((id) => {
        const found = videoById.get(id)
        return found && publishedMs(found, today) <= this.now() ? [found] : []
      })
      size = selected.length
    } else if (chart === "mostPopular") {
      size = maxResults(context, 5)
      const ranked = videos
        .filter((each) => publishedMs(each, today) <= this.now())
        .sort((a, b) => b.views - a.views || a.id.localeCompare(b.id))
      const paged = page(ranked, context, size)
      selected = paged.slice
      const { slice: _slice, ...rest } = paged
      tokens = rest
      return this.videoList(selected, wanted, thumbs, today, tokens, ranked.length, size)
    } else if (chart !== null) {
      throw new YoutubeFailure(
        parameterError("invalidParameter", `Invalid value '${chart}'.`, "chart"),
      )
    } else {
      throw new YoutubeFailure(
        googleError(400, {
          message: "No filter selected. Expected one of: myRating, id, chart",
          domain: "youtube.parameter",
          reason: "missingRequiredParameter",
          location: "parameters.",
          locationType: "other",
        }),
      )
    }
    return this.videoList(selected, wanted, thumbs, today, tokens, selected.length, size)
  }
  private videoList(
    selected: YoutubeVideo[],
    wanted: Set<string>,
    thumbs: (path: string) => string,
    today: number,
    tokens: { nextPageToken?: string; prevPageToken?: string },
    total: number,
    size: number,
  ): Response {
    const items = selected.map((each) => video(each, wanted, thumbs, today))
    return jsonRes(200, {
      kind: "youtube#videoListResponse",
      etag: etag({ items, tokens }),
      ...tokens,
      items,
      pageInfo: { totalResults: total, resultsPerPage: size },
    })
  }
  private channels(context: OperationContext): Response {
    const params = context.url.searchParams
    const wanted = parts(context, CHANNEL_PARTS)
    const ids = params.get("id")
    const handle = params.get("forHandle")
    let selected: YoutubeChannel[]
    if (ids !== null)
      selected = ids.split(",").flatMap((id) => {
        const found = channelById.get(id.trim())
        return found ? [found] : []
      })
    else if (handle !== null) {
      const key = (handle.startsWith("@") ? handle : `@${handle}`).toLowerCase()
      const found = channelByHandle.get(key)
      selected = found ? [found] : []
    } else
      throw new YoutubeFailure(
        googleError(400, {
          message:
            "No filter selected. Expected one of: forHandle, id, managedByMe, forUsername, mine, categoryId",
          domain: "youtube.parameter",
          reason: "missingRequiredParameter",
          location: "parameters.",
          locationType: "other",
        }),
      )
    const items = selected.map((each) => channel(each, wanted, this.thumbs(context)))
    return jsonRes(200, {
      kind: "youtube#channelListResponse",
      etag: etag({ items }),
      pageInfo: { totalResults: items.length, resultsPerPage: 5 },
      ...(items.length > 0 ? { items } : {}),
    })
  }
}

/** Deterministic placeholder thumbnail: colors and shape come from the id. */
export const placeholderSvg = (id: string, width: number, height: number): string => {
  const hue = Math.floor(unit(`hue:${id}`) * 360)
  const accent = (hue + 60 + Math.floor(unit(`accent:${id}`) * 120)) % 360
  const size = Math.round(Math.min(width, height) * 0.22)
  const x = Math.round(width / 2 - size / 2),
    y = Math.round(height / 2 - size / 2)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="hsl(${hue},50%,28%)"/><stop offset="1" stop-color="hsl(${accent},60%,55%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><path d="M${x} ${y}v${size}l${Math.round(size * 0.87)}-${Math.round(size / 2)}z" fill="#fff" fill-opacity=".85"/></svg>`
}
const thumbnail = (
  id: string,
  dimensions: readonly [number, number] | undefined,
  known: boolean,
): Response => {
  if (!dimensions || !known)
    return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } })
  return new Response(placeholderSvg(id, dimensions[0], dimensions[1]), {
    headers: {
      "content-type": "image/svg+xml",
      "cache-control": "public, max-age=31536000, immutable",
      "access-control-allow-origin": "*",
    },
  })
}
