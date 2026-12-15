import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createRuntime as createTmdb, movies as tmdbMovies } from "../tmdb/src/index.js"
import { generateCorpus, renderCorpus, renderSpine } from "./scripts/corpus.js"
import { CORPUS, channels, createRuntime, videos } from "./src/index.js"

const generated = (file: string) =>
  readFileSync(join(import.meta.dir, "src", "generated", file), "utf8")

test("regenerating reproduces the checked-in corpus and the copy of the TMDB spine", () => {
  expect(renderCorpus(generateCorpus())).toBe(generated("corpus.ts"))
  expect(generateCorpus(CORPUS.seed)).toEqual(CORPUS)
  expect(renderSpine()).toBe(generated("spine.ts"))
})

test("the catalog has unique video and channel ids", () => {
  expect(channels).toHaveLength(40)
  expect(new Set(channels.map((channel) => channel.id)).size).toBe(40)
  expect(new Set(channels.map((channel) => channel.handle)).size).toBe(40)
  for (const channel of channels) expect(channel.id).toMatch(/^UC[A-Za-z0-9_-]{22}$/)
  expect(videos.length).toBeGreaterThan(300)
  expect(new Set(videos.map((video) => video.id)).size).toBe(videos.length)
})

test("every TMDB video key resolves here with the same title and publish time", async () => {
  const now = () => Date.UTC(2026, 11, 15, 12)
  const tmdb = createTmdb({ clock: { now } })
  const youtube = createRuntime({ clock: { now } })
  const expected = tmdbMovies.flatMap((movie) => movie.videos.map((video) => video.key))
  expect(videos.map((video) => video.id)).toEqual(expected)
  for (const movie of tmdbMovies.filter((each) => each.videos.length > 0).slice(0, 60)) {
    const response = await tmdb.fetch(
      new Request(`http://tmdb.test/3/movie/${movie.id}/videos`, {
        headers: { authorization: "Bearer mock_tmdb_token" },
      }),
    )
    const { results } = (await response.json()) as {
      results: { key: string; name: string; published_at: string }[]
    }
    const listed = (await (
      await youtube.fetch(
        new Request(
          `http://youtube.test/youtube/v3/videos?part=snippet&key=mock_youtube_key&id=${results.map((video) => video.key).join(",")}`,
        ),
      )
    ).json()) as { items: { id: string; snippet: { title: string; publishedAt: string } }[] }
    const published = results.filter((video) => Date.parse(video.published_at) <= now())
    expect(listed.items.map((item) => item.id)).toEqual(published.map((video) => video.key))
    for (const [index, item] of listed.items.entries()) {
      const video = published[index]
      if (!video) throw new Error("missing video")
      expect(item.snippet.title).toBe(`${movie.title} | ${video.name}`)
      expect(Date.parse(item.snippet.publishedAt)).toBe(Date.parse(video.published_at))
    }
  }
})
