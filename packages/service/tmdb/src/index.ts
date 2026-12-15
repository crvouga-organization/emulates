import type { FetchAPI } from "@crvouga/emulates-core"
import {
  type APIOptions,
  bootSqlite,
  createService,
  defineOperations,
  jsonRes,
  type OperationContext,
  type Service,
} from "@crvouga/emulates-service"
import type { Hono } from "hono"
import {
  dayOf,
  dayOfIso,
  genreList,
  isoDay,
  movieById,
  movieCredits,
  movieDetails,
  movieImages,
  movieListItem,
  movies,
  movieVideos,
  people,
  personById,
  personDetails,
  personListItem,
  personMovieCredits,
  recommendedMovies,
  releaseDate,
  releaseDates,
  releaseDay,
  showById,
  shows,
  similarMovies,
  tvCredits,
  tvDetails,
  tvListItem,
} from "./catalog.js"
import type { MovieRecord } from "./corpus-types.js"
import { document, type SupportedOperationId } from "./generated/openapi.js"
import { hex, unit } from "./hash.js"

export { CORPUS, movies, people, shows } from "./catalog.js"
export type {
  CorpusWords,
  MovieRecord,
  PersonRecord,
  ShowRecord,
  TmdbCorpus,
} from "./corpus-types.js"
export { MOVIE_GENRES, TV_GENRES } from "./corpus-types.js"
export type { OperationId, SupportedOperationId } from "./generated/openapi.js"
export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export { createRuntime, TMDB_PRESETS } from "./runtime.js"
export type { SpineMovie, SpineVideo } from "./spine.js"
export const TMDB_NAMESPACE = "tmdb"
/** The credential accepted by default, as a bearer token or as `api_key`. */
export const DEFAULT_TMDB_TOKEN = "mock_tmdb_token"
const PAGE_SIZE = 20
const MAX_PAGE = 500
const IMAGE_SIZES = {
  backdrop_sizes: ["w300", "w780", "w1280", "original"],
  logo_sizes: ["w45", "w92", "w154", "w185", "w300", "w500", "original"],
  poster_sizes: ["w92", "w154", "w185", "w342", "w500", "w780", "original"],
  profile_sizes: ["w45", "w185", "h632", "original"],
  still_sizes: ["w92", "w185", "w300", "original"],
}
const KNOWN_SIZES = new Set(Object.values(IMAGE_SIZES).flat())
const CHANGE_KEYS = [
  "adult",
  "air_date",
  "also_known_as",
  "biography",
  "birthday",
  "budget",
  "cast",
  "certifications",
  "crew",
  "deathday",
  "genres",
  "homepage",
  "images",
  "imdb_id",
  "name",
  "overview",
  "place_of_birth",
  "plot_keywords",
  "production_companies",
  "release_dates",
  "revenue",
  "runtime",
  "spoken_languages",
  "status",
  "tagline",
  "title",
  "videos",
]

export type TmdbAPIOptions = APIOptions & {
  /** Accepted v4 read access tokens and v3 API keys. Default: `["mock_tmdb_token"]`. */
  apiKeys?: string[]
  publicNamespace?: string
  adminPrefix?: string
}
/** The v4 bearer token, else the v3 `api_key` query parameter. */
export const tmdbCredential = (request: Request): string | undefined =>
  request.headers
    .get("authorization")
    ?.match(/^Bearer\s+(.+)$/i)?.[1]
    ?.trim() ||
  new URL(request.url).searchParams.get("api_key") ||
  undefined
/** TMDB's status envelope. */
export const tmdbError = (status: number, code: number, message: string): Response =>
  jsonRes(status, { success: false, status_code: code, status_message: message })
const notFound = () => tmdbError(404, 34, "The resource you requested could not be found.")
const invalidPage = () =>
  tmdbError(
    400,
    22,
    "Invalid page: Pages start at 1 and max at 500. They are expected to be an integer.",
  )
const invalidParameters = () =>
  tmdbError(422, 5, "Invalid parameters: Your request parameters are incorrect.")
const invalidDate = () => tmdbError(400, 23, "Invalid date: Format needs to be YYYY-MM-DD.")
class TmdbFailure extends Error {
  constructor(readonly response: Response) {
    super("tmdb request rejected")
  }
}
const pageOf = (context: OperationContext): number => {
  const raw = context.url.searchParams.get("page")
  if (raw === null || raw === "") return 1
  const page = Number(raw)
  if (!/^\d+$/.test(raw) || page < 1 || page > MAX_PAGE) throw new TmdbFailure(invalidPage())
  return page
}
const paginate = <T>(items: T[], page: number, map: (item: T) => unknown) => ({
  page,
  results: items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(map),
  total_pages: Math.min(MAX_PAGE, Math.max(1, Math.ceil(items.length / PAGE_SIZE))),
  total_results: items.length,
})
const normalize = (text: string): string[] =>
  text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
/** 0 = no match; otherwise higher ranks first (exact title, prefix, every word). */
const matchScore = (query: string[], text: string): number => {
  if (query.length === 0) return 0
  const words = normalize(text)
  if (!query.every((term) => words.some((word) => word.startsWith(term)))) return 0
  if (words.join(" ") === query.join(" ")) return 3
  return words.slice(0, query.length).join(" ").startsWith(query.join(" ")) ? 2 : 1
}
const ids = (raw: string | null): { all: number[]; any: boolean } | undefined => {
  if (raw === null || raw === "") return undefined
  if (!/^\d+([,|]\d+)*$/.test(raw)) throw new TmdbFailure(invalidParameters())
  return { all: raw.split(/[,|]/).map(Number), any: raw.includes("|") }
}
const dateParam = (context: OperationContext, name: string): number | undefined => {
  const raw = context.url.searchParams.get(name)
  if (raw === null || raw === "") return undefined
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(raw)))
    throw new TmdbFailure(invalidDate())
  return dayOfIso(raw)
}
const numberParam = (context: OperationContext, name: string): number | undefined => {
  const raw = context.url.searchParams.get(name)
  if (raw === null || raw === "") return undefined
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new TmdbFailure(invalidParameters())
  return value
}
const SORTS: Record<string, (movie: MovieRecord, today: number) => number | string> = {
  popularity: (movie) => movie.pop,
  revenue: (movie) => movie.revenue,
  primary_release_date: (movie, today) => releaseDay(movie, today),
  title: (movie) => movie.title.toLowerCase(),
  original_title: (movie) => movie.title.toLowerCase(),
  vote_average: (movie) => movie.vote,
  vote_count: (movie) => movie.votes,
}
const APPENDABLE_LIMIT = 20

export class TmdbAPI implements FetchAPI {
  readonly app: Hono
  private readonly service: Service
  private readonly basePath: string
  private readonly prefix: string
  private readonly now: () => number
  constructor(options: TmdbAPIOptions = {}) {
    const sqlite = bootSqlite(options.sqlite),
      namespace = options.namespace ?? TMDB_NAMESPACE
    this.prefix = options.adminPrefix ?? "/__admin"
    this.now = options.now ?? Date.now
    const publicNamespace = options.publicNamespace ?? "default"
    this.basePath =
      publicNamespace === "default"
        ? ""
        : `${this.prefix}/ns/${encodeURIComponent(publicNamespace)}`
    const keys = options.apiKeys ?? [DEFAULT_TMDB_TOKEN]
    const guard =
      (handler: (context: OperationContext) => Response) => (context: OperationContext) => {
        try {
          return handler(context)
        } catch (error) {
          if (error instanceof TmdbFailure) return error.response
          throw error
        }
      }
    this.service = createService({
      sqlite,
      namespace,
      document,
      now: this.now,
      notFound,
      onError: (error) => {
        throw error
      },
      before: (context) => {
        if (context.operation.operationId === "GetImage") return undefined
        const credential = tmdbCredential(context.request)
        return credential && keys.includes(credential)
          ? undefined
          : tmdbError(401, 7, "Invalid API key: You must be granted a valid key.")
      },
      handlers: defineOperations<SupportedOperationId>({
        GetConfiguration: (context) => this.configuration(context),
        SearchMovie: guard((context) => this.searchMovie(context)),
        SearchTv: guard((context) => this.searchTv(context)),
        SearchMulti: guard((context) => this.searchMulti(context)),
        DiscoverMovie: guard((context) => this.discover(context)),
        MoviePopular: guard((context) =>
          this.list(context, (movie, today) => releaseDay(movie, today) <= today, SORTS.popularity),
        ),
        MovieTopRated: guard((context) =>
          this.list(
            context,
            (movie, today) => releaseDay(movie, today) <= today && movie.votes >= 200,
            (movie) => movie.vote * 1_000_000 + movie.votes,
          ),
        ),
        MovieNowPlaying: guard((context) => this.dated(context, -42, 3)),
        MovieUpcoming: guard((context) => this.dated(context, 1, 35)),
        TrendingMovies: guard((context) => this.trending(context)),
        GenreMovieList: () => jsonRes(200, genreList("movie")),
        GenreTvList: () => jsonRes(200, genreList("tv")),
        GetMovie: guard((context) => this.movie(context)),
        GetMovieVideos: (context) =>
          this.withMovie(context, (movie) => movieVideos(movie, this.today())),
        GetMovieCredits: (context) => this.withMovie(context, movieCredits),
        GetMovieImages: (context) => this.withMovie(context, movieImages),
        GetMovieSimilar: guard((context) =>
          this.withMovie(context, (movie) =>
            paginate(similarMovies(movie), pageOf(context), (each) =>
              movieListItem(each, this.today()),
            ),
          ),
        ),
        GetMovieRecommendations: guard((context) =>
          this.withMovie(context, (movie) =>
            paginate(recommendedMovies(movie), pageOf(context), (each) =>
              movieListItem(each, this.today()),
            ),
          ),
        ),
        GetMovieReleaseDates: (context) =>
          this.withMovie(context, (movie) => releaseDates(movie, this.today())),
        GetPerson: guard((context) => this.person(context)),
        GetTv: guard((context) => this.tv(context)),
        GetImage: (context) => image(context.params.size ?? "", context.params.file_path ?? ""),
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
  private today(): number {
    return dayOf(this.now())
  }
  private imageBase(context: OperationContext): string {
    return `${context.url.origin}${this.basePath}${this.prefix}/blobs/t/p/`
  }
  private configuration(context: OperationContext): Response {
    const base = this.imageBase(context)
    return jsonRes(200, {
      change_keys: CHANGE_KEYS,
      images: { base_url: base, secure_base_url: base, ...IMAGE_SIZES },
    })
  }
  private appended(context: OperationContext): string[] {
    const raw = context.url.searchParams.get("append_to_response") ?? ""
    const names = raw
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean)
    if (names.length > APPENDABLE_LIMIT)
      throw new TmdbFailure(
        tmdbError(
          400,
          27,
          "Too many append to response objects: The maximum number of remote calls is 20.",
        ),
      )
    return [...new Set(names)]
  }
  private withMovie(context: OperationContext, body: (movie: MovieRecord) => unknown): Response {
    const raw = context.params.movie_id ?? ""
    const movie = /^\d+$/.test(raw) ? movieById.get(Number(raw)) : undefined
    return movie ? jsonRes(200, body(movie)) : notFound()
  }
  private movie(context: OperationContext): Response {
    const appended = this.appended(context)
    return this.withMovie(context, (movie) => {
      const today = this.today()
      const details: Record<string, unknown> = movieDetails(movie, today)
      const list = (items: MovieRecord[]) =>
        paginate(items, 1, (each) => movieListItem(each, today))
      for (const name of appended) {
        if (name === "videos") details.videos = withoutId(movieVideos(movie, today))
        else if (name === "credits") details.credits = withoutId(movieCredits(movie))
        else if (name === "images") details.images = withoutId(movieImages(movie))
        else if (name === "similar") details.similar = list(similarMovies(movie))
        else if (name === "recommendations")
          details.recommendations = list(recommendedMovies(movie))
        else if (name === "release_dates")
          details.release_dates = withoutId(releaseDates(movie, today))
        else if (name === "external_ids")
          details.external_ids = { imdb_id: details.imdb_id, wikidata_id: null }
      }
      return details
    })
  }
  private person(context: OperationContext): Response {
    const appended = this.appended(context)
    const raw = context.params.person_id ?? ""
    const person = /^\d+$/.test(raw) ? personById.get(Number(raw)) : undefined
    if (!person) return notFound()
    const details: Record<string, unknown> = personDetails(person)
    if (appended.includes("movie_credits"))
      details.movie_credits = withoutId(personMovieCredits(person, this.today()))
    return jsonRes(200, details)
  }
  private tv(context: OperationContext): Response {
    const appended = this.appended(context)
    const raw = context.params.series_id ?? ""
    const show = /^\d+$/.test(raw) ? showById.get(Number(raw)) : undefined
    if (!show) return notFound()
    const details: Record<string, unknown> = tvDetails(show)
    if (appended.includes("credits")) details.credits = withoutId(tvCredits(show))
    return jsonRes(200, details)
  }
  private searchMovie(context: OperationContext): Response {
    const page = pageOf(context)
    const query = normalize(context.url.searchParams.get("query") ?? "")
    const year =
      context.url.searchParams.get("primary_release_year") ?? context.url.searchParams.get("year")
    const today = this.today()
    const hits = movies
      .map((movie) => ({ movie, score: matchScore(query, movie.title) }))
      .filter(
        ({ movie, score }) =>
          score > 0 && (!year || releaseDate(movie, today).startsWith(`${year}-`)),
      )
      .sort((a, b) => b.score - a.score || b.movie.pop - a.movie.pop || a.movie.id - b.movie.id)
    return jsonRes(
      200,
      paginate(hits, page, ({ movie }) => movieListItem(movie, today)),
    )
  }
  private searchTv(context: OperationContext): Response {
    const page = pageOf(context)
    const query = normalize(context.url.searchParams.get("query") ?? "")
    const year = context.url.searchParams.get("first_air_date_year")
    const hits = shows
      .map((show) => ({ show, score: matchScore(query, show.name) }))
      .filter(({ show, score }) => score > 0 && (!year || show.date.startsWith(`${year}-`)))
      .sort((a, b) => b.score - a.score || b.show.pop - a.show.pop || a.show.id - b.show.id)
    return jsonRes(
      200,
      paginate(hits, page, ({ show }) => tvListItem(show)),
    )
  }
  private searchMulti(context: OperationContext): Response {
    const page = pageOf(context)
    const query = normalize(context.url.searchParams.get("query") ?? "")
    const today = this.today()
    const hits: { score: number; pop: number; id: number; item: () => unknown }[] = []
    for (const movie of movies) {
      const score = matchScore(query, movie.title)
      if (score > 0)
        hits.push({
          score,
          pop: movie.pop,
          id: movie.id,
          item: () => ({ ...movieListItem(movie, today), media_type: "movie" }),
        })
    }
    for (const show of shows) {
      const score = matchScore(query, show.name)
      if (score > 0)
        hits.push({
          score,
          pop: show.pop,
          id: show.id,
          item: () => ({ ...tvListItem(show), media_type: "tv" }),
        })
    }
    for (const person of people) {
      const score = matchScore(query, person.name)
      if (score > 0)
        hits.push({
          score,
          pop: person.pop,
          id: person.id,
          item: () => ({ ...personListItem(person, today), media_type: "person" }),
        })
    }
    hits.sort((a, b) => b.score - a.score || b.pop - a.pop || a.id - b.id)
    return jsonRes(
      200,
      paginate(hits, page, (hit) => hit.item()),
    )
  }
  private list(
    context: OperationContext,
    keep: (movie: MovieRecord, today: number) => boolean,
    rank: ((movie: MovieRecord, today: number) => number | string) | undefined,
  ): Response {
    const page = pageOf(context)
    const today = this.today()
    const score = rank ?? SORTS.popularity ?? ((movie: MovieRecord) => movie.pop)
    const kept = movies
      .filter((movie) => keep(movie, today))
      .sort((a, b) => compare(score(b, today), score(a, today)) || a.id - b.id)
    return jsonRes(
      200,
      paginate(kept, page, (movie) => movieListItem(movie, today)),
    )
  }
  private dated(context: OperationContext, from: number, to: number): Response {
    const page = pageOf(context)
    const today = this.today()
    const kept = movies
      .filter((movie) => {
        const day = releaseDay(movie, today) - today
        return day >= from && day <= to
      })
      .sort((a, b) => b.pop - a.pop || a.id - b.id)
    return jsonRes(200, {
      dates: { maximum: isoDay(today + to), minimum: isoDay(today + from) },
      ...paginate(kept, page, (movie) => movieListItem(movie, today)),
    })
  }
  private trending(context: OperationContext): Response {
    const window = context.params.time_window
    if (window !== "day" && window !== "week") return notFound()
    const page = pageOf(context)
    const today = this.today()
    // 1970-01-01 was a Thursday; +3 starts each trending week on a Monday.
    const bucket = window === "day" ? today : Math.floor((today + 3) / 7)
    const score = (movie: MovieRecord) => {
      const age = today - releaseDay(movie, today)
      return movie.pop * (0.4 + unit(`trend:${window}:${bucket}:${movie.id}`)) * (age < 90 ? 3 : 1)
    }
    const kept = movies
      .filter((movie) => releaseDay(movie, today) <= today + 7)
      .map((movie) => ({ movie, score: score(movie) }))
      .sort((a, b) => b.score - a.score || a.movie.id - b.movie.id)
    return jsonRes(
      200,
      paginate(kept, page, ({ movie }) => ({
        ...movieListItem(movie, today),
        media_type: "movie",
      })),
    )
  }
  private discover(context: OperationContext): Response {
    const page = pageOf(context)
    const today = this.today()
    const params = context.url.searchParams
    const [field = "popularity", direction = "desc"] = (
      params.get("sort_by") || "popularity.desc"
    ).split(".")
    const sort = SORTS[field]
    if (!sort || (direction !== "asc" && direction !== "desc"))
      throw new TmdbFailure(invalidParameters())
    const genres = ids(params.get("with_genres"))
    const without = ids(params.get("without_genres"))
    const cast = ids(params.get("with_cast"))
    const crew = ids(params.get("with_crew"))
    const anyone = ids(params.get("with_people"))
    const language = params.get("with_original_language")
    const year = numberParam(context, "primary_release_year") ?? numberParam(context, "year")
    const gte =
      dateParam(context, "primary_release_date.gte") ?? dateParam(context, "release_date.gte")
    const lte =
      dateParam(context, "primary_release_date.lte") ?? dateParam(context, "release_date.lte")
    const ranges: [string, (movie: MovieRecord) => number][] = [
      ["vote_average", (movie) => movie.vote],
      ["vote_count", (movie) => movie.votes],
      ["with_runtime", (movie) => movie.runtime],
    ]
    const bounds = ranges.map(
      ([name, value]) =>
        [value, numberParam(context, `${name}.gte`), numberParam(context, `${name}.lte`)] as const,
    )
    const personIds = (movie: MovieRecord, which: "cast" | "crew") =>
      movie[which].map(([index]) => people[index]?.id)
    const matches = (filter: { all: number[]; any: boolean } | undefined, values: unknown[]) =>
      !filter ||
      (filter.any
        ? filter.all.some((id) => values.includes(id))
        : filter.all.every((id) => values.includes(id)))
    const kept = movies.filter((movie) => {
      const day = releaseDay(movie, today)
      if (genres && !matches(genres, movie.genres)) return false
      if (without?.all.some((id) => movie.genres.includes(id))) return false
      if (!matches(cast, personIds(movie, "cast"))) return false
      if (!matches(crew, personIds(movie, "crew"))) return false
      if (!matches(anyone, [...personIds(movie, "cast"), ...personIds(movie, "crew")])) return false
      if (language && movie.lang !== language) return false
      if (year !== undefined && !releaseDate(movie, today).startsWith(`${year}-`)) return false
      if (gte !== undefined && day < gte) return false
      if (lte !== undefined && day > lte) return false
      return bounds.every(
        ([value, min, max]) =>
          (min === undefined || value(movie) >= min) && (max === undefined || value(movie) <= max),
      )
    })
    const sign = direction === "asc" ? 1 : -1
    kept.sort((a, b) => sign * compare(sort(a, today), sort(b, today)) || a.id - b.id)
    return jsonRes(
      200,
      paginate(kept, page, (movie) => movieListItem(movie, today)),
    )
  }
}
const compare = (a: number | string, b: number | string): number =>
  typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b))
const withoutId = <T extends { id: number }>({ id: _id, ...rest }: T) => rest

/** Deterministic placeholder artwork: the colors and shape come from the file path. */
export const placeholderSvg = (size: string, file: string): string | undefined => {
  if (!KNOWN_SIZES.has(size) || !/^[pbrls][A-Za-z0-9]{6,40}\.svg$/.test(file)) return undefined
  const kind = file[0]
  const ratio = kind === "b" || kind === "s" ? 9 / 16 : kind === "l" ? 0.4 : 1.5
  const fallback = kind === "b" ? 1280 : kind === "l" ? 500 : 780
  const measure = Number(size.slice(1)) || fallback
  const width = size.startsWith("h") ? Math.round(measure / ratio) : measure
  const height = size.startsWith("h") ? measure : Math.round(measure * ratio)
  const hue = Math.floor(unit(`hue:${file}`) * 360)
  const accent = (hue + 40 + Math.floor(unit(`accent:${file}`) * 140)) % 360
  const x = 20 + Math.floor(unit(`x:${file}`) * 60)
  const y = 20 + Math.floor(unit(`y:${file}`) * 60)
  const r = 12 + Math.floor(unit(`r:${file}`) * 20)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="hsl(${hue},55%,30%)"/><stop offset="1" stop-color="hsl(${accent},60%,58%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${x}%" cy="${y}%" r="${r}%" fill="#fff" fill-opacity=".18"/></svg>`
}
const image = (size: string, file: string): Response => {
  const svg = placeholderSvg(size, file)
  if (!svg)
    return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } })
  return new Response(svg, {
    headers: {
      "content-type": "image/svg+xml",
      "cache-control": "public, max-age=31536000, immutable",
      "access-control-allow-origin": "*",
      etag: `"${hex(`${size}/${file}`, 16)}"`,
    },
  })
}
