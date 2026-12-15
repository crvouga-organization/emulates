/**
 * The movie spine both emulators derive from the same seed: each movie's id, title, language,
 * release date and YouTube videos. Self-contained on purpose: the YouTube emulator's generator
 * copies this file byte for byte into `youtube/src/generated/spine.ts`, so TMDB's video keys
 * resolve there without the two sharing state or code at runtime.
 */
export type SpineWords = {
  adjectives: string[]
  nouns: string[]
  cities: string[]
  firstNames: string[]
}
export type SpineVideo = {
  key: string
  /** Index into `VIDEO_TYPES`. */
  type: number
  name: string
  official: boolean
  /** Days from release, and seconds into that day, of `published_at`. */
  day: number
  second: number
}
export type SpineMovie = {
  index: number
  id: number
  title: string
  lang: string
  /** `YYYY-MM-DD`, or a day offset from the emulator clock's day (the current slate). */
  date: string | number
  videos: SpineVideo[]
}
export type Rng = () => number

const fnv1a = (text: string): number => {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}
/** mulberry32 seeded from a string. */
export const createRng = (seed: string): Rng => {
  let state = fnv1a(seed)
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}
export const between = (rng: Rng, min: number, max: number): number =>
  min + Math.floor(rng() * (max - min + 1))
export const pick = <T>(rng: Rng, list: readonly T[]): T =>
  list[Math.floor(rng() * list.length)] as T
export const weighted = <T>(rng: Rng, entries: readonly (readonly [T, number])[]): T => {
  let roll = rng() * entries.reduce((sum, [, weight]) => sum + weight, 0)
  for (const [value, weight] of entries) {
    roll -= weight
    if (roll < 0) return value
  }
  return (entries[entries.length - 1] as readonly [T, number])[0]
}
export const capitalize = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1)
const plural = (noun: string): string =>
  /[^aeiou]y$/.test(noun)
    ? `${noun.slice(0, -1)}ies`
    : /(s|x|z|ch|sh)$/.test(noun)
      ? `${noun}es`
      : `${noun}s`
const DAY = 86_400_000
export const isoDay = (day: number): string => new Date(day * DAY).toISOString().slice(0, 10)

export const MOVIE_COUNT = 300
/** Movies whose dates follow the emulator clock, so now playing and upcoming are never empty. */
export const CURRENT_SLATE = 40
export const VIDEO_TYPES = ["Trailer", "Teaser", "Clip", "Featurette", "Behind the Scenes"] as const
const VIDEO_LABELS = [
  "Official Trailer",
  "Official Teaser",
  "Official Clip",
  "Featurette",
  "Behind the Scenes",
]
const KEY_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
const LANGUAGE_WEIGHTS = [
  ["en", 70],
  ["fr", 6],
  ["es", 6],
  ["ja", 5],
  ["ko", 5],
  ["de", 3],
  ["it", 3],
  ["hi", 2],
] as const

/** A title from the seeded vocabulary, e.g. "The Quiet Harbor" or "Lantern of Port Ezra". */
export const makeTitle = (rng: Rng, words: SpineWords): string => {
  const adjective = capitalize(pick(rng, words.adjectives))
  const noun = capitalize(pick(rng, words.nouns))
  const other = capitalize(pick(rng, words.nouns))
  const city = pick(rng, words.cities)
  const name = pick(rng, words.firstNames)
  switch (between(rng, 0, 6)) {
    case 0:
      return `${noun} of ${city}`
    case 1:
      return `${adjective} ${plural(noun)}`
    case 2:
      return `${name}'s ${noun}`
    case 3:
      return `${noun}: ${adjective} ${other}`
    case 4:
      return `The ${noun} at ${city}`
    case 5:
      return `${adjective} ${other} in ${city}`
    default:
      return `The ${adjective} ${noun}`
  }
}
export const languageOf = (rng: Rng): string => weighted(rng, LANGUAGE_WEIGHTS)

export const buildSpine = (words: SpineWords, seed: number): SpineMovie[] => {
  const rng = createRng(`spine:${seed}`)
  const ids = new Set<number>()
  const titles = new Set<string>()
  const first = Date.UTC(1972, 0, 1) / DAY,
    last = Date.UTC(2025, 11, 31) / DAY
  return Array.from({ length: MOVIE_COUNT }, (_, index) => {
    let id = between(rng, 1_000, 1_299_999)
    while (ids.has(id)) id = between(rng, 1_000, 1_299_999)
    ids.add(id)
    let title = makeTitle(rng, words)
    while (titles.has(title)) title = makeTitle(rng, words)
    titles.add(title)
    const lang = languageOf(rng)
    const date = index < CURRENT_SLATE ? between(rng, -45, 75) : isoDay(between(rng, first, last))
    const count = weighted(rng, [
      [0, 1],
      [1, 5],
      [2, 3],
      [3, 1],
    ] as const)
    const types: number[] = []
    const videos = Array.from({ length: count }, (_, position): SpineVideo => {
      let key = ""
      for (let n = 0; n < 11; n++) key += pick(rng, [...KEY_ALPHABET])
      const type = position === 0 ? 0 : between(rng, 0, VIDEO_TYPES.length - 1)
      const repeat = types.filter((each) => each === type).length
      types.push(type)
      const label = VIDEO_LABELS[type] ?? "Official Trailer"
      return {
        key,
        type,
        name: repeat > 0 ? `${label} ${repeat + 1}` : label,
        official: rng() < 0.85,
        day: between(rng, -120, 0),
        second: between(rng, 0, 86_399),
      }
    })
    return { index, id, title, lang, date, videos }
  })
}
