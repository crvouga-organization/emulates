/**
 * How a movie app finds trailers: plain `fetch` against the Data API with `?key=`, one search
 * for `<title> <year> official trailer` restricted to embeddable videos, then a videos.list
 * call for duration and statistics. Google's error envelope is surfaced as an error.
 */
export class YoutubeClientError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string | undefined,
    message: string,
  ) {
    super(message)
  }
}
export type SearchItem = {
  id: { kind: string; videoId?: string; channelId?: string }
  snippet?: {
    title: string
    channelTitle: string
    publishedAt: string
    thumbnails: Record<string, { url: string }>
  }
}
export type SearchPage = {
  items: SearchItem[]
  nextPageToken?: string
  prevPageToken?: string
  pageInfo: { totalResults: number; resultsPerPage: number }
}
export type VideoItem = {
  id: string
  snippet?: { title: string; channelId: string; publishedAt: string }
  contentDetails?: { duration: string }
  statistics?: { viewCount: string; likeCount: string }
  player?: { embedHtml: string }
}

export const youtubeClient = (fetchImpl: typeof fetch, baseUrl: string, key: string) => {
  const get = async <T>(path: string, params: Record<string, string | number | undefined>) => {
    const url = new URL(`${baseUrl}/youtube/v3${path}`)
    for (const [name, value] of Object.entries(params))
      if (value !== undefined) url.searchParams.set(name, String(value))
    url.searchParams.set("key", key)
    const response = await fetchImpl(url)
    const body = (await response.json()) as T & {
      error?: { code: number; message: string; errors?: { reason: string }[] }
    }
    if (!response.ok || body.error)
      throw new YoutubeClientError(
        response.status,
        body.error?.errors?.[0]?.reason,
        body.error?.message ?? `YouTube ${response.status}`,
      )
    return body as T
  }
  return {
    search: (q: string, pageToken?: string, maxResults = 5) =>
      get<SearchPage>("/search", {
        part: "snippet",
        q,
        type: "video",
        maxResults,
        videoEmbeddable: "true",
        relevanceLanguage: "en",
        pageToken,
      }),
    videos: (ids: string[]) =>
      get<{ items: VideoItem[] }>("/videos", {
        part: "snippet,contentDetails,statistics,player",
        id: ids.join(","),
      }),
    channels: (ids: string[]) =>
      get<{ items?: { id: string; snippet: { title: string } }[] }>("/channels", {
        part: "snippet,statistics",
        id: ids.join(","),
      }),
    /** The app's lookup: the first search hit, confirmed with videos.list. */
    trailerFor: async (title: string, year: string) => {
      const page = await get<SearchPage>("/search", {
        part: "snippet",
        q: `${title} ${year} official trailer`,
        type: "video",
        maxResults: 5,
        videoEmbeddable: "true",
      })
      const id = page.items[0]?.id.videoId
      if (!id) return undefined
      const details = await get<{ items: VideoItem[] }>("/videos", {
        part: "snippet,contentDetails,statistics,player",
        id,
      })
      return details.items[0]
    },
  }
}
