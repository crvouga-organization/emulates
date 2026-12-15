import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { generateCorpus, renderCorpus } from "./scripts/corpus.js"
import { CORPUS, movies, people, shows } from "./src/index.js"
import { buildSpine } from "./src/spine.js"

test("regenerating the Faker vocabulary reproduces the checked-in corpus byte for byte", () => {
  const checkedIn = readFileSync(join(import.meta.dir, "src", "generated", "corpus.ts"), "utf8")
  expect(renderCorpus(generateCorpus())).toBe(checkedIn)
  expect(generateCorpus(CORPUS.seed)).toEqual(CORPUS)
})

test("the derived catalog has the documented size, unique ids and unique titles", () => {
  expect(movies).toHaveLength(300)
  expect(people).toHaveLength(150)
  expect(shows).toHaveLength(40)
  expect(new Set(movies.map((movie) => movie.id)).size).toBe(300)
  expect(new Set(people.map((person) => person.id)).size).toBe(150)
  expect(new Set(people.map((person) => person.name)).size).toBe(150)
  expect(new Set([...movies.map((m) => m.title), ...shows.map((s) => s.name)]).size).toBe(340)
  const videos = movies.flatMap((movie) => movie.videos)
  expect(videos.length).toBeGreaterThan(300)
  expect(new Set(videos.map((video) => video.key)).size).toBe(videos.length)
  for (const video of videos) expect(video.key).toMatch(/^[A-Za-z0-9_-]{11}$/)
})

test("the spine is a pure function of the vocabulary and seed", () => {
  expect(buildSpine(CORPUS.words, CORPUS.seed)).toEqual(buildSpine(CORPUS.words, CORPUS.seed))
  expect(buildSpine(CORPUS.words, CORPUS.seed + 1)[0]?.id).not.toBe(movies[0]?.id)
})
