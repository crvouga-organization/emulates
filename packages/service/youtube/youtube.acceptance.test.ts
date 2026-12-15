import { expect, test } from "bun:test"
import { channels, createRuntime, movies, pageToken, videos } from "./src/index.js"
import { createServer } from "./src/server.js"
import { YoutubeClientError, youtubeClient } from "./test/consumer.js"

const TODAY = Date.UTC(2026, 11, 15, 12)
const KEY = "mock_youtube_key"
const setup = (options: Parameters<typeof createRuntime>[0] = {}) => {
  const runtime = createRuntime({ clock: { now: () => TODAY }, ...options })
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
    runtime.fetch(new Request(input, init))) as typeof fetch
  return {
    runtime,
    fetchImpl,
    client: youtubeClient(fetchImpl, "http://youtube.test", KEY),
    raw: async (query: string) => {
      const response = await fetchImpl(`http://youtube.test/youtube/v3/${query}`)
      // biome-ignore lint/suspicious/noExplicitAny: the assertions read arbitrary response JSON
      return { status: response.status, body: (await response.json()) as Record<string, any> }
    },
  }
}
const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    if (error instanceof YoutubeClientError) return error
    throw error
  }
  throw new Error("expected a YouTube error")
}
const released = (index: number) => {
  const movie = movies[index]
  if (!movie || typeof movie.date !== "string") throw new Error("pick a dated movie")
  return movie
}

test("searching a movie title finds its trailer, and videos.list fills in the details", async () => {
  const { client } = setup()
  const movie = movies.find(
    (each, index) =>
      index >= 40 &&
      each.videos.some((video) => video.type === 0) &&
      videos.some(
        (video) => video.movie === index && video.embeddable && video.name === "Official Trailer",
      ),
  )
  if (!movie || typeof movie.date !== "string") throw new Error("missing movie with a trailer")
  const trailer = await client.trailerFor(movie.title, movie.date.slice(0, 4))
  expect(trailer?.id).toBe(movie.videos.find((video) => video.name === "Official Trailer")?.key)
  expect(trailer?.snippet?.title).toBe(`${movie.title} | Official Trailer`)
  expect(trailer?.contentDetails?.duration).toMatch(/^PT(\d+M)?(\d+S)?$/)
  expect(Number(trailer?.statistics?.viewCount)).toBeGreaterThan(0)
  expect(trailer?.player?.embedHtml).toContain(`/embed/${trailer?.id}`)
})

test("search pages with next and previous tokens and reports pageInfo", async () => {
  const { client } = setup()
  const first = await client.search("official trailer", undefined, 10)
  expect(first.items).toHaveLength(10)
  expect(first.pageInfo.resultsPerPage).toBe(10)
  expect(first.pageInfo.totalResults).toBeGreaterThan(20)
  expect(first.prevPageToken).toBeUndefined()
  expect(first.nextPageToken).toBe(pageToken(10, false))
  const second = await client.search("official trailer", first.nextPageToken, 10)
  expect(second.prevPageToken).toBeDefined()
  const ids = [...first.items, ...second.items].map((item) => item.id.videoId)
  expect(new Set(ids).size).toBe(20)
  const back = await client.search("official trailer", second.prevPageToken, 10)
  expect(back.items).toEqual(first.items)
  expect(pageToken(5, false)).toBe("CAUQAA")
})

test("embeddable filtering, ordering and channel scoping", async () => {
  const { raw } = setup()
  const embeddable = await raw(
    `search?part=id&type=video&videoEmbeddable=true&maxResults=50&key=${KEY}`,
  )
  const ids = (embeddable.body.items as { id: { videoId: string } }[]).map(
    (item) => item.id.videoId,
  )
  for (const id of ids) expect(videos.find((video) => video.id === id)?.embeddable).toBe(true)
  const byDate = await raw(`search?part=snippet&type=video&order=date&maxResults=20&key=${KEY}`)
  const dates = (byDate.body.items as { snippet: { publishedAt: string } }[]).map(
    (item) => item.snippet.publishedAt,
  )
  expect(dates).toEqual([...dates].sort().reverse())
  const channel = channels[0]
  if (!channel) throw new Error("missing channel")
  const scoped = await raw(
    `search?part=snippet&channelId=${channel.id}&type=video&maxResults=50&key=${KEY}`,
  )
  for (const item of scoped.body.items as { snippet: { channelId: string } }[])
    expect(item.snippet.channelId).toBe(channel.id)
  const mixed = await raw(`search?part=snippet&q=${encodeURIComponent(channel.title)}&key=${KEY}`)
  expect(mixed.body.items[0].id).toEqual({ kind: "youtube#channel", channelId: channel.id })
})

test("channels.list resolves ids and handles", async () => {
  const { client, raw } = setup()
  const channel = channels[3]
  if (!channel) throw new Error("missing channel")
  const listed = await client.channels([channel.id])
  expect(listed.items?.[0]?.snippet.title).toBe(channel.title)
  const handle = await raw(
    `channels?part=snippet,statistics,contentDetails&forHandle=${channel.handle}&key=${KEY}`,
  )
  expect(handle.body.items[0].id).toBe(channel.id)
  expect(handle.body.items[0].contentDetails.relatedPlaylists.uploads).toBe(
    `UU${channel.id.slice(2)}`,
  )
  const none = await raw(`channels?part=snippet&id=UCnone&key=${KEY}`)
  expect(none.body.items).toBeUndefined()
  expect(none.body.pageInfo.totalResults).toBe(0)
})

test("Google error envelopes for keys, parts, filters and page tokens", async () => {
  const { raw, fetchImpl } = setup()
  const missing = await raw("search?part=snippet")
  expect(missing.status).toBe(403)
  expect(missing.body.error.errors[0].reason).toBe("forbidden")
  const invalid = await raw("search?part=snippet&key=wrong")
  expect(invalid.status).toBe(400)
  expect(invalid.body.error).toMatchObject({
    code: 400,
    message: "API key not valid. Please pass a valid API key.",
    errors: [{ domain: "usageLimits", reason: "keyInvalid" }],
  })
  const header = await fetchImpl("http://youtube.test/youtube/v3/videos?part=id&id=x", {
    headers: { "x-goog-api-key": KEY },
  })
  expect(header.status).toBe(200)
  const cases: [string, string][] = [
    ["search?q=x", "required"],
    ["videos?part=snippet,bogus&id=x", "unknownPart"],
    ["search?part=snippet&maxResults=51", "invalidParameter"],
    ["search?part=snippet&pageToken=nonsense", "invalidPageToken"],
    ["search?part=snippet&videoEmbeddable=true", "invalidSearchFilter"],
    ["videos?part=snippet", "missingRequiredParameter"],
  ]
  for (const [query, reason] of cases) {
    const { status, body } = await raw(`${query}&key=${KEY}`)
    expect([query, status, body.error.errors[0].reason]).toEqual([query, 400, reason])
  }
})

test("quota accounting charges 100 per search and fails with quotaExceeded at the limit", async () => {
  const { client, fetchImpl, runtime } = setup({ dailyQuota: 250 })
  await client.search("trailer")
  await client.videos([videos[0]?.id ?? ""])
  const quota = await (await fetchImpl("http://youtube.test/__admin/quota")).json()
  expect(quota).toMatchObject({ used: 101, limit: 250, remaining: 149, day: "2026-12-15" })
  await client.search("teaser")
  const spent = await rejection(client.search("clip"))
  expect(spent.status).toBe(403)
  expect(spent.reason).toBe("quotaExceeded")
  await fetchImpl("http://youtube.test/__admin/quota", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ limit: null }),
  })
  expect((await client.search("clip")).items.length).toBeGreaterThan(0)
  runtime.applyPreset("quota_exceeded", "default", { count: 1 })
  expect((await rejection(client.videos(["x"]))).reason).toBe("quotaExceeded")
  const journal = await (await fetchImpl("http://youtube.test/__admin/requests")).text()
  expect(journal).not.toContain(KEY)
})

test("thumbnails resolve to placeholder images on the emulator", async () => {
  const { client, fetchImpl } = setup()
  const movie = released(60)
  const page = await client.search(movie.title)
  const url = page.items[0]?.snippet?.thumbnails.high?.url
  if (!url) throw new Error("missing thumbnail")
  const image = await fetchImpl(url)
  expect(image.status).toBe(200)
  expect(image.headers.get("content-type")).toBe("image/svg+xml")
  expect(await image.text()).toContain('width="480" height="360"')
})

test("a plain fetch client with ?key= works against the served emulator", async () => {
  const server = await createServer({ clock: { now: () => TODAY } })
  try {
    const client = youtubeClient(fetch, server.url, KEY)
    const page = await client.search("official trailer")
    expect(page.items.length).toBe(5)
    const ids = page.items.map((item) => item.id.videoId ?? "")
    const details = await client.videos(ids)
    expect(details.items.map((item) => item.id)).toEqual(ids)
    const thumb = await fetch(page.items[0]?.snippet?.thumbnails.default?.url ?? "")
    expect(thumb.status).toBe(200)
  } finally {
    await server.close()
  }
})
