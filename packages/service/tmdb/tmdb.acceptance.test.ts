import { expect, test } from "bun:test"
import { createRuntime, movies, people, shows } from "./src/index.js"
import { createServer } from "./src/server.js"
import { TmdbClientError, tmdbClient } from "./test/consumer.js"

const TODAY = Date.UTC(2026, 11, 15, 12)
const TOKEN = "mock_tmdb_token"
const setup = (options: Parameters<typeof createRuntime>[0] = {}) => {
  const runtime = createRuntime({ clock: { now: () => TODAY }, ...options })
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
    runtime.fetch(new Request(input, init))) as typeof fetch
  return { runtime, fetchImpl, client: tmdbClient(fetchImpl, "http://tmdb.test", TOKEN) }
}
const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    if (error instanceof TmdbClientError) return error
    throw error
  }
  throw new Error("expected a TMDB error")
}

test("a catalog refresh pages through popular movies with real page counts", async () => {
  const { client } = setup()
  const first = await client.popular(1)
  expect(first.page).toBe(1)
  expect(first.results).toHaveLength(20)
  expect(first.total_pages).toBe(Math.ceil(first.total_results / 20))
  const seen = new Set<number>()
  for (let page = 1; page <= first.total_pages; page++)
    for (const movie of (await client.popular(page)).results) seen.add(movie.id)
  expect(seen.size).toBe(first.total_results)
  const popularity = first.results.map((movie) => movie.popularity)
  expect(popularity).toEqual([...popularity].sort((a, b) => b - a))
  const past = await client.popular(first.total_pages + 1)
  expect(past.results).toEqual([])
  expect(past.page).toBe(first.total_pages + 1)
})

test("pages past 500 and malformed pages fail with status 22", async () => {
  const { client } = setup()
  for (const page of [501, 0]) {
    const error = await rejection(client.popular(page))
    expect(error.status).toBe(400)
    expect(error.code).toBe(22)
  }
  expect((await client.popular(500)).results).toEqual([])
})

test("search, discover and genres cover the movie catalog", async () => {
  const { client } = setup()
  const target = movies[123]
  if (!target) throw new Error("missing movie")
  const hits = await client.search(target.title)
  expect(hits.results[0]?.id).toBe(target.id)
  expect(hits.results[0]?.title).toBe(target.title)
  const none = await client.search("zzzz-no-such-title")
  expect(none).toEqual({ page: 1, results: [], total_pages: 1, total_results: 0 })

  const genres = await client.genres()
  expect(genres.genres.map((genre) => genre.name)).toContain("Drama")
  const drama = await client.discover({ with_genres: 18, sort_by: "vote_average.desc" })
  expect(drama.results.length).toBeGreaterThan(0)
  for (const movie of drama.results) expect(movie.genre_ids).toContain(18)
  const votes = drama.results.map((movie) => movie.vote_average)
  expect(votes).toEqual([...votes].sort((a, b) => b - a))
  const nineties = await client.discover({
    "primary_release_date.gte": "1990-01-01",
    "primary_release_date.lte": "1999-12-31",
  })
  for (const movie of nineties.results) expect(movie.release_date.slice(0, 3)).toBe("199")
  const invalid = await rejection(client.discover({ sort_by: "loudness.desc" }))
  expect([invalid.status, invalid.code]).toEqual([422, 5])
})

test("now playing, upcoming and trending follow the emulator clock", async () => {
  const { client } = setup()
  const playing = await client.nowPlaying()
  expect(playing.results.length).toBeGreaterThan(0)
  for (const movie of playing.results) {
    expect(movie.release_date >= playing.dates.minimum).toBe(true)
    expect(movie.release_date <= playing.dates.maximum).toBe(true)
  }
  const upcoming = await client.upcoming()
  expect(upcoming.results.length).toBeGreaterThan(0)
  for (const movie of upcoming.results) expect(movie.release_date > "2026-12-15").toBe(true)
  const day = await client.trending("day")
  const week = await client.trending("week")
  expect(day.results).toHaveLength(20)
  expect(day.results.map((movie) => movie.id)).not.toEqual(week.results.map((movie) => movie.id))
  expect(await client.trending("day")).toEqual(day)
})

test("movie details append videos, credits, images, similar, recommendations and release dates", async () => {
  const { client } = setup()
  const target = movies.find((movie) => movie.videos.length > 1)
  if (!target) throw new Error("missing movie with videos")
  const movie = await client.movie(target.id)
  expect(movie.title).toBe(target.title)
  expect(movie.genres.map((genre) => genre.id)).toEqual(target.genres)
  expect(movie.videos.results).toHaveLength(target.videos.length)
  expect(movie.videos.results.every((video) => video.site === "YouTube")).toBe(true)
  expect(movie.credits.cast.length).toBeGreaterThanOrEqual(4)
  expect(movie.release_dates.results.some((entry) => entry.iso_3166_1 === "US")).toBe(true)
  const record = movie as unknown as Record<string, { results?: unknown[] }>
  expect(record.similar?.results?.length).toBeGreaterThan(0)
  expect(record.recommendations?.results).toBeDefined()
  expect(record.images).toBeDefined()
  const videos = await client.videos(target.id)
  expect(client.trailerKey(videos.results)).toBe(
    target.videos.find((video) => video.type === 0 && video.official)?.key ??
      target.videos.find((video) => video.type === 0)?.key,
  )
  const missing = await rejection(client.movie(1))
  expect([missing.status, missing.code]).toEqual([404, 34])
})

test("people and series resolve; search multi mixes media types", async () => {
  const { client, fetchImpl } = setup()
  const person = people[7]
  if (!person) throw new Error("missing person")
  expect((await client.person(person.id)).name).toBe(person.name)
  const show = shows[3]
  if (!show) throw new Error("missing show")
  const response = await fetchImpl(`http://tmdb.test/3/tv/${show.id}?append_to_response=credits`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  const series = (await response.json()) as {
    name: string
    seasons: unknown[]
    credits: { cast: unknown[] }
  }
  expect(series.name).toBe(show.name)
  expect(series.seasons).toHaveLength(show.seasons.length)
  expect(series.credits.cast.length).toBeGreaterThan(0)
  const multi = (await (
    await fetchImpl(`http://tmdb.test/3/search/multi?query=${encodeURIComponent(person.name)}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
  ).json()) as { results: { media_type: string; id: number }[] }
  expect(multi.results[0]).toMatchObject({ media_type: "person", id: person.id })
})

test("image URLs built from /configuration return deterministic placeholder artwork", async () => {
  const { client, fetchImpl } = setup()
  const config = await client.configuration()
  const [movie] = (await client.popular()).results
  const url = client.imageUrl(config.images.secure_base_url, "w500", movie?.poster_path ?? null)
  if (!url) throw new Error("missing poster")
  const image = await fetchImpl(url)
  expect(image.status).toBe(200)
  expect(image.headers.get("content-type")).toBe("image/svg+xml")
  const svg = await image.text()
  expect(svg).toContain('width="500" height="750"')
  expect(await (await fetchImpl(url)).text()).toBe(svg)
  expect((await fetchImpl(url.replace("/w500/", "/w9999/"))).status).toBe(404)
})

test("bearer tokens and api_key both authenticate; anything else gets status 7", async () => {
  const { fetchImpl, runtime } = setup()
  const query = await fetchImpl(`http://tmdb.test/3/genre/movie/list?api_key=${TOKEN}`)
  expect(query.status).toBe(200)
  for (const headers of [{}, { authorization: "Bearer wrong" }]) {
    const response = await fetchImpl("http://tmdb.test/3/genre/movie/list", { headers })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({
      success: false,
      status_code: 7,
      status_message: "Invalid API key: You must be granted a valid key.",
    })
  }
  const custom = setup({ apiKeys: ["eyJ.synthetic.token"] })
  expect(
    (
      await custom.fetchImpl("http://tmdb.test/3/movie/popular", {
        headers: { authorization: "Bearer eyJ.synthetic.token" },
      })
    ).status,
  ).toBe(200)
  runtime.applyPreset("rate_limited", "default", { count: 1 })
  const limited = await fetchImpl(`http://tmdb.test/3/movie/popular?api_key=${TOKEN}`)
  expect(limited.status).toBe(429)
  expect(((await limited.json()) as { status_code: number }).status_code).toBe(25)
  const journal = await (await fetchImpl("http://tmdb.test/__admin/requests")).text()
  expect(journal).not.toContain(TOKEN)
})

test("namespaces and a custom admin prefix carry through to image URLs", async () => {
  const { fetchImpl } = setup({ adminPrefix: "/_control/mock" })
  const client = tmdbClient(fetchImpl, "http://tmdb.test/_control/mock/ns/isolated", TOKEN)
  const config = await client.configuration()
  expect(config.images.secure_base_url).toBe(
    "http://tmdb.test/_control/mock/ns/isolated/_control/mock/blobs/t/p/",
  )
  const [movie] = (await client.popular()).results
  const image = await fetchImpl(`${config.images.secure_base_url}w185${movie?.poster_path}`)
  expect(image.status).toBe(200)
})

test("a plain fetch client with a bearer token works against the served emulator", async () => {
  const server = await createServer({ clock: { now: () => TODAY } })
  try {
    const client = tmdbClient(fetch, server.url, TOKEN)
    const config = await client.configuration()
    const movie = await client.movie(((await client.search("the")).results[0] as { id: number }).id)
    const poster = await fetch(`${config.images.secure_base_url}w342${movie.poster_path}`)
    expect(poster.status).toBe(200)
    expect(poster.headers.get("access-control-allow-origin")).toBe("*")
    expect((await poster.text()).startsWith("<svg")).toBe(true)
  } finally {
    await server.close()
  }
})
