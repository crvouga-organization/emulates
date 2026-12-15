import type { SpineWords } from "./spine.js"

/**
 * The checked-in vocabulary (`src/generated/corpus.ts`) that `scripts/generate-corpus.ts`
 * writes from a seeded Faker instance. Every title, name, place, company and sentence in the
 * catalog is built from these words; the structure around them (ids, dates, genres, credits,
 * numbers) is derived at runtime from the same seed, which keeps the bundle small.
 */
export type CorpusWords = SpineWords & {
  verbs: string[]
  places: string[]
  femaleNames: string[]
  maleNames: string[]
  lastNames: string[]
  jobs: string[]
  companies: string[]
  networks: string[]
}
export type TmdbCorpus = { seed: number; words: CorpusWords }

/** `[personIndex, characterFirstNameIndex, characterLastNameIndex]` */
export type CastEntry = [number, number, number]
/** `[personIndex, crewJobIndex]` into `CREW_JOBS`. */
export type CrewEntry = [number, number]
export type MovieRecord = {
  id: number
  title: string
  lang: string
  /** `YYYY-MM-DD`, or a day offset from the emulator clock's day for the current slate. */
  date: string | number
  runtime: number
  genres: number[]
  pop: number
  vote: number
  votes: number
  budget: number
  revenue: number
  cert: string
  /** Word indexes for the overview template; the first picks the template. */
  plot: number[]
  tag: number[]
  companies: number[]
  cast: CastEntry[]
  crew: CrewEntry[]
  videos: import("./spine.js").SpineVideo[]
}
export type PersonRecord = {
  id: number
  name: string
  gender: number
  dept: string
  birthday: string
  deathday: string | null
  place: number
  pop: number
  bio: number[]
}
export type ShowRecord = {
  id: number
  name: string
  lang: string
  date: string
  lastDate: string
  genres: number[]
  seasons: number[]
  ended: boolean
  pop: number
  vote: number
  votes: number
  plot: number[]
  networks: number[]
  cast: CastEntry[]
  creators: number[]
}

/** TMDB's movie genre taxonomy (ids are part of the vendor contract). */
export const MOVIE_GENRES: ReadonlyArray<{ id: number; name: string }> = [
  { id: 28, name: "Action" },
  { id: 12, name: "Adventure" },
  { id: 16, name: "Animation" },
  { id: 35, name: "Comedy" },
  { id: 80, name: "Crime" },
  { id: 99, name: "Documentary" },
  { id: 18, name: "Drama" },
  { id: 10751, name: "Family" },
  { id: 14, name: "Fantasy" },
  { id: 36, name: "History" },
  { id: 27, name: "Horror" },
  { id: 10402, name: "Music" },
  { id: 9648, name: "Mystery" },
  { id: 10749, name: "Romance" },
  { id: 878, name: "Science Fiction" },
  { id: 10770, name: "TV Movie" },
  { id: 53, name: "Thriller" },
  { id: 10752, name: "War" },
  { id: 37, name: "Western" },
]
/** TMDB's TV genre taxonomy. */
export const TV_GENRES: ReadonlyArray<{ id: number; name: string }> = [
  { id: 10759, name: "Action & Adventure" },
  { id: 16, name: "Animation" },
  { id: 35, name: "Comedy" },
  { id: 80, name: "Crime" },
  { id: 99, name: "Documentary" },
  { id: 18, name: "Drama" },
  { id: 10751, name: "Family" },
  { id: 10762, name: "Kids" },
  { id: 9648, name: "Mystery" },
  { id: 10763, name: "News" },
  { id: 10764, name: "Reality" },
  { id: 10765, name: "Sci-Fi & Fantasy" },
  { id: 10766, name: "Soap" },
  { id: 10767, name: "Talk" },
  { id: 10768, name: "War & Politics" },
  { id: 37, name: "Western" },
]
export const CREW_JOBS: ReadonlyArray<{ job: string; department: string }> = [
  { job: "Director", department: "Directing" },
  { job: "Screenplay", department: "Writing" },
  { job: "Producer", department: "Production" },
  { job: "Original Music Composer", department: "Sound" },
  { job: "Director of Photography", department: "Camera" },
  { job: "Editor", department: "Editing" },
]
export const LANGUAGES: ReadonlyArray<{ code: string; english: string; name: string }> = [
  { code: "en", english: "English", name: "English" },
  { code: "fr", english: "French", name: "Français" },
  { code: "es", english: "Spanish", name: "Español" },
  { code: "ja", english: "Japanese", name: "日本語" },
  { code: "ko", english: "Korean", name: "한국어/조선말" },
  { code: "de", english: "German", name: "Deutsch" },
  { code: "it", english: "Italian", name: "Italiano" },
  { code: "hi", english: "Hindi", name: "हिन्दी" },
]
export const COUNTRY_OF_LANGUAGE: Record<string, { code: string; name: string }> = {
  en: { code: "US", name: "United States of America" },
  fr: { code: "FR", name: "France" },
  es: { code: "ES", name: "Spain" },
  ja: { code: "JP", name: "Japan" },
  ko: { code: "KR", name: "South Korea" },
  de: { code: "DE", name: "Germany" },
  it: { code: "IT", name: "Italy" },
  hi: { code: "IN", name: "India" },
}
