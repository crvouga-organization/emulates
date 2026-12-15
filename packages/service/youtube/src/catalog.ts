/**
 * Expands the compact corpus into YouTube Data API v3 resources. Pure functions of the corpus,
 * the requested parts, the thumbnail origin and the emulator clock's day.
 */
import type { YoutubeChannel, YoutubeVideo } from "./corpus-types.js"
import { CORPUS } from "./generated/corpus.js"
import { between, buildSpine, createRng, pick } from "./generated/spine.js"
import { token } from "./hash.js"

export { CORPUS }

const DAY = 86_400_000
export const dayOf = (now: number): number => Math.floor(now / DAY)
const dayOfIso = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY)
const rfc3339 = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z")
export const etag = (value: unknown): string => token(JSON.stringify(value), 27)

/** The TMDB emulator's movies, derived from its vocabulary and seed. */
export const movies = buildSpine(CORPUS.words, CORPUS.tmdbSeed)
/** The first channels are studios that post official videos; the rest are fan channels. */
const STUDIOS = 26
const ID_ALPHABET = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"]
export const channels: YoutubeChannel[] = (() => {
  const rng = createRng(`channels:${CORPUS.seed}`)
  return CORPUS.channels.map((title) => ({
    id: `UC${Array.from({ length: 22 }, () => pick(rng, ID_ALPHABET)).join("")}`,
    title,
    handle: `@${title.toLowerCase().replace(/[^a-z0-9]+/g, "")}`,
    about: [
      between(rng, 0, 2),
      between(rng, 0, CORPUS.words.adjectives.length - 1),
      between(rng, 0, CORPUS.words.nouns.length - 1),
    ],
    published: rfc3339(
      between(rng, Date.UTC(2006, 0, 1) / DAY, Date.UTC(2020, 11, 31) / DAY) * DAY +
        between(rng, 0, 86_399) * 1000,
    ),
    subscribers: between(rng, 1, 9_000) * 1_000,
    country: pick(rng, ["US", "US", "US", "GB", "CA", "FR", "JP", "KR", "IN"]),
  }))
})()
export const videos: YoutubeVideo[] = movies.flatMap((movie) => {
  const studio = between(createRng(`studio:${CORPUS.seed}:${movie.id}`), 0, STUDIOS - 1)
  return movie.videos.map((each) => {
    const rng = createRng(`video:${CORPUS.seed}:${each.key}`)
    const views = between(rng, 400, 25_000_000)
    return {
      id: each.key,
      movie: movie.index,
      name: each.name,
      official: each.official,
      channel: each.official ? studio : between(rng, STUDIOS, channels.length - 1),
      day: each.day,
      second: each.second,
      duration:
        each.type <= 1
          ? between(rng, 55, 170)
          : each.type === 2
            ? between(rng, 30, 140)
            : between(rng, 120, 720),
      views,
      likes: Math.round(views * (0.004 + rng() * 0.046)),
      comments: Math.round(views * (0.0002 + rng() * 0.0028)),
      embeddable: rng() < 0.9,
      caption: rng() < 0.6,
    }
  })
})
export const videoById = new Map(videos.map((video) => [video.id, video]))
export const channelById = new Map(channels.map((channel) => [channel.id, channel]))
export const channelByHandle = new Map(
  channels.map((channel) => [channel.handle.toLowerCase(), channel]),
)
const movieOf = (video: YoutubeVideo) =>
  movies[video.movie] ?? { title: "Untitled", lang: "en", date: "2000-01-01" }
const channelOf = (video: YoutubeVideo): YoutubeChannel => {
  const channel = channels[video.channel] ?? channels[0]
  if (!channel) throw new Error("youtube corpus has no channels")
  return channel
}
export const videoChannelId = (video: YoutubeVideo): string => channelOf(video).id
export const videoLanguage = (video: YoutubeVideo): string => movieOf(video).lang
export const releaseDay = (video: YoutubeVideo, today: number): number => {
  const date = movieOf(video).date
  return typeof date === "number" ? today + date : dayOfIso(date)
}
/** Publish instant in epoch ms: the same `published_at` the TMDB emulator reports. */
export const publishedMs = (video: YoutubeVideo, today: number): number =>
  (releaseDay(video, today) + video.day) * DAY + video.second * 1000
export const videoTitle = (video: YoutubeVideo): string => `${movieOf(video).title} | ${video.name}`
const longDate = (day: number) =>
  new Date(day * DAY).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  })
export const videoDescription = (video: YoutubeVideo, today: number): string => {
  const movie = movieOf(video)
  const released = releaseDay(video, today)
  const when = released > today ? `Coming ${longDate(released)}.` : `Out now.`
  const channel = channelOf(video)
  return `Watch the ${video.name.toLowerCase()} for ${movie.title}. ${when}\n\nSubscribe to ${channel.title} for more trailers, clips and featurettes.`
}
export const channelDescription = (channel: YoutubeChannel): string => {
  const adjective = CORPUS.words.adjectives[channel.about[1] ?? 0] ?? ""
  const noun = CORPUS.words.nouns[channel.about[2] ?? 0] ?? ""
  switch (channel.about[0]) {
    case 1:
      return `${channel.title} posts trailers and clips for ${adjective} films. New uploads every week.`
    case 2:
      return `The official home of ${channel.title}: first looks, featurettes and the ${noun} behind every story.`
    default:
      return `${channel.title} brings you ${adjective} trailers, teasers and behind-the-scenes looks at the ${noun}.`
  }
}
const tags = (video: YoutubeVideo, today: number) => {
  const movie = movieOf(video)
  const year = new Date(releaseDay(video, today) * DAY).getUTCFullYear()
  return [movie.title, `${movie.title} ${video.name.toLowerCase()}`, "trailer", String(year)]
}
const duration = (seconds: number) => {
  const minutes = Math.floor(seconds / 60),
    rest = seconds % 60
  return `PT${minutes > 0 ? `${minutes}M` : ""}${rest > 0 || minutes === 0 ? `${rest}S` : ""}`
}
export type Thumbs = (path: string) => string
const VIDEO_THUMBS = {
  default: ["default.jpg", 120, 90],
  medium: ["mqdefault.jpg", 320, 180],
  high: ["hqdefault.jpg", 480, 360],
  standard: ["sddefault.jpg", 640, 480],
  maxres: ["maxresdefault.jpg", 1280, 720],
} as const
export const THUMBNAIL_FILES: Record<string, readonly [number, number]> = Object.fromEntries(
  Object.values(VIDEO_THUMBS).map(([file, width, height]) => [file, [width, height] as const]),
)
const videoThumbnails = (video: YoutubeVideo, thumbs: Thumbs, all: boolean) =>
  Object.fromEntries(
    Object.entries(VIDEO_THUMBS)
      .filter(([name]) => all || name === "default" || name === "medium" || name === "high")
      .map(([name, [file, width, height]]) => [
        name,
        { url: thumbs(`vi/${video.id}/${file}`), width, height },
      ]),
  )
export const CHANNEL_THUMBNAIL_SIZES: Record<string, number> = {
  default: 88,
  medium: 240,
  high: 800,
}
const channelThumbnails = (channel: YoutubeChannel, thumbs: Thumbs) =>
  Object.fromEntries(
    Object.entries(CHANNEL_THUMBNAIL_SIZES).map(([name, size]) => [
      name,
      { url: thumbs(`ch/${channel.id}/${name}.jpg`), width: size, height: size },
    ]),
  )

export const searchVideo = (
  video: YoutubeVideo,
  parts: Set<string>,
  thumbs: Thumbs,
  today: number,
) => {
  const id = { kind: "youtube#video", videoId: video.id }
  const published = rfc3339(publishedMs(video, today))
  const channel = channelOf(video)
  const snippet = parts.has("snippet")
    ? {
        snippet: {
          publishedAt: published,
          channelId: channel.id,
          title: videoTitle(video),
          description: videoDescription(video, today).split("\n")[0]?.slice(0, 160) ?? "",
          thumbnails: videoThumbnails(video, thumbs, false),
          channelTitle: channel.title,
          liveBroadcastContent: "none",
          publishTime: published,
        },
      }
    : {}
  const body = { id, ...snippet }
  return { kind: "youtube#searchResult", etag: etag(body), ...body }
}
export const searchChannel = (channel: YoutubeChannel, parts: Set<string>, thumbs: Thumbs) => {
  const id = { kind: "youtube#channel", channelId: channel.id }
  const snippet = parts.has("snippet")
    ? {
        snippet: {
          publishedAt: channel.published,
          channelId: channel.id,
          title: channel.title,
          description: channelDescription(channel),
          thumbnails: channelThumbnails(channel, thumbs),
          channelTitle: channel.title,
          liveBroadcastContent: "none",
          publishTime: channel.published,
        },
      }
    : {}
  const body = { id, ...snippet }
  return { kind: "youtube#searchResult", etag: etag(body), ...body }
}

export const VIDEO_PARTS = new Set([
  "id",
  "snippet",
  "contentDetails",
  "statistics",
  "player",
  "status",
  "topicDetails",
  "recordingDetails",
  "liveStreamingDetails",
  "localizations",
  "paidProductPlacementDetails",
  "fileDetails",
  "processingDetails",
  "suggestions",
])
export const video = (video: YoutubeVideo, parts: Set<string>, thumbs: Thumbs, today: number) => {
  const movie = movieOf(video)
  const channel = channelOf(video)
  const title = videoTitle(video)
  const description = videoDescription(video, today)
  const body: Record<string, unknown> = { id: video.id }
  if (parts.has("snippet"))
    body.snippet = {
      publishedAt: rfc3339(publishedMs(video, today)),
      channelId: channel.id,
      title,
      description,
      thumbnails: videoThumbnails(video, thumbs, true),
      channelTitle: channel.title,
      tags: tags(video, today),
      categoryId: video.official ? "1" : "24",
      liveBroadcastContent: "none",
      defaultAudioLanguage: movie.lang,
      localized: { title, description },
    }
  if (parts.has("contentDetails"))
    body.contentDetails = {
      duration: duration(video.duration),
      dimension: "2d",
      definition: "hd",
      caption: String(video.caption),
      licensedContent: video.official,
      contentRating: {},
      projection: "rectangular",
    }
  if (parts.has("status"))
    body.status = {
      uploadStatus: "processed",
      privacyStatus: "public",
      license: "youtube",
      embeddable: video.embeddable,
      publicStatsViewable: true,
      madeForKids: false,
    }
  if (parts.has("statistics"))
    body.statistics = {
      viewCount: String(video.views),
      likeCount: String(video.likes),
      favoriteCount: "0",
      commentCount: String(video.comments),
    }
  if (parts.has("player"))
    body.player = {
      embedHtml: `<iframe width="480" height="270" src="//www.youtube.com/embed/${video.id}" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>`,
    }
  return { kind: "youtube#video", etag: etag(body), ...body }
}

export const CHANNEL_PARTS = new Set([
  "id",
  "snippet",
  "contentDetails",
  "statistics",
  "brandingSettings",
  "status",
  "topicDetails",
  "localizations",
  "auditDetails",
  "contentOwnerDetails",
])
export const channelVideos = (channel: YoutubeChannel) =>
  videos.filter((each) => channelOf(each).id === channel.id)
export const channel = (channel: YoutubeChannel, parts: Set<string>, thumbs: Thumbs) => {
  const description = channelDescription(channel)
  const body: Record<string, unknown> = { id: channel.id }
  if (parts.has("snippet"))
    body.snippet = {
      title: channel.title,
      description,
      customUrl: channel.handle,
      publishedAt: channel.published,
      thumbnails: channelThumbnails(channel, thumbs),
      localized: { title: channel.title, description },
      country: channel.country,
    }
  if (parts.has("contentDetails"))
    body.contentDetails = { relatedPlaylists: { likes: "", uploads: `UU${channel.id.slice(2)}` } }
  if (parts.has("statistics")) {
    const uploads = channelVideos(channel)
    body.statistics = {
      viewCount: String(uploads.reduce((sum, each) => sum + each.views, 0)),
      subscriberCount: String(channel.subscribers),
      hiddenSubscriberCount: false,
      videoCount: String(uploads.length),
    }
  }
  if (parts.has("status"))
    body.status = {
      privacyStatus: "public",
      isLinked: true,
      longUploadsStatus: "longUploadsUnspecified",
      madeForKids: false,
    }
  if (parts.has("brandingSettings"))
    body.brandingSettings = {
      channel: { title: channel.title, description, country: channel.country },
    }
  return { kind: "youtube#channel", etag: etag(body), ...body }
}
