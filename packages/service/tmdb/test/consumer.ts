/**
 * The client a small movie app uses to refresh its catalog: plain `fetch` with the v4 read
 * access token as a bearer token, TMDB's status envelope surfaced as an error, and image URLs
 * built from `/configuration`.
 */
export class TmdbClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | undefined,
    message: string,
  ) {
    super(message)
  }
}
export type Movie = {
  id: number
  title: string
  overview: string
  release_date: string
  poster_path: string | null
  backdrop_path: string | null
  genre_ids: number[]
  popularity: number
  vote_average: number
}
export type Page<T> = { page: number; results: T[]; total_pages: number; total_results: number }
export type Video = { key: string; site: string; type: string; official: boolean; name: string }

export const tmdbClient = (fetchImpl: typeof fetch, baseUrl: string, token: string) => {
  const get = async <T>(path: string, params: Record<string, string | number> = {}) => {
    const url = new URL(`${baseUrl}/3${path}`)
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value))
    const response = await fetchImpl(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    })
    const body = (await response.json()) as T & { status_code?: number; status_message?: string }
    if (!response.ok)
      throw new TmdbClientError(
        response.status,
        body.status_code,
        body.status_message ?? `TMDB ${response.status}`,
      )
    return body as T
  }
  return {
    configuration: () =>
      get<{ images: { secure_base_url: string; poster_sizes: string[] } }>("/configuration"),
    search: (query: string, page = 1) =>
      get<Page<Movie>>("/search/movie", { query, page, language: "en-US", include_adult: "false" }),
    discover: (params: Record<string, string | number>) =>
      get<Page<Movie>>("/discover/movie", { language: "en-US", ...params }),
    popular: (page = 1) => get<Page<Movie>>("/movie/popular", { page, language: "en-US" }),
    nowPlaying: () =>
      get<Page<Movie> & { dates: { minimum: string; maximum: string } }>("/movie/now_playing"),
    upcoming: () =>
      get<Page<Movie> & { dates: { minimum: string; maximum: string } }>("/movie/upcoming"),
    trending: (window: "day" | "week") => get<Page<Movie>>(`/trending/movie/${window}`),
    genres: () => get<{ genres: { id: number; name: string }[] }>("/genre/movie/list"),
    movie: (id: number) =>
      get<
        Movie & {
          runtime: number
          genres: { id: number; name: string }[]
          videos: { results: Video[] }
          credits: { cast: { id: number; name: string; character: string }[] }
          release_dates: { results: { iso_3166_1: string }[] }
        }
      >(`/movie/${id}`, {
        append_to_response: "videos,credits,images,similar,recommendations,release_dates",
      }),
    videos: (id: number) => get<{ id: number; results: Video[] }>(`/movie/${id}/videos`),
    person: (id: number) => get<{ id: number; name: string; biography: string }>(`/person/${id}`),
    /** The app picks the first official YouTube trailer, then any YouTube trailer. */
    trailerKey: (videos: Video[]) =>
      (
        videos.find(
          (video) => video.site === "YouTube" && video.type === "Trailer" && video.official,
        ) ?? videos.find((video) => video.site === "YouTube" && video.type === "Trailer")
      )?.key,
    imageUrl: (base: string, size: string, path: string | null) =>
      path ? `${base}${size}${path}` : undefined,
  }
}
