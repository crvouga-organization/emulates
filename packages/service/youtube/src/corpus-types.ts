import type { SpineMovie, SpineWords } from "./generated/spine.js"

/**
 * The checked-in vocabulary (`src/generated/corpus.ts`) that `scripts/generate-corpus.ts`
 * writes: Faker-generated channel names, plus the TMDB emulator's vocabulary and seed. With
 * `src/generated/spine.ts` (a byte-for-byte copy of the TMDB emulator's spine) every video id
 * is a TMDB movie video `key`, so the two emulators agree without sharing state at runtime.
 */
export type YoutubeCorpus = {
  seed: number
  tmdbSeed: number
  words: SpineWords
  channels: string[]
}
export type YoutubeMovie = SpineMovie
export type YoutubeChannel = {
  id: string
  title: string
  handle: string
  /** Word indexes for the channel description; the first picks the template. */
  about: number[]
  published: string
  subscribers: number
  country: string
}
export type YoutubeVideo = {
  id: string
  /** Index into the spine's movies. */
  movie: number
  /** TMDB video name, such as "Official Trailer" or "Official Clip 2". */
  name: string
  official: boolean
  channel: number
  /** Days from the movie's release and seconds into that day, as on TMDB. */
  day: number
  second: number
  /** Length in seconds. */
  duration: number
  views: number
  likes: number
  comments: number
  embeddable: boolean
  caption: boolean
}
