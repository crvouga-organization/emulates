# emulates/tmdb

> **TMDB emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/tmdb).

WIP TMDB API v3 for apps that read a movie catalog: search, discover, lists, trending, movie,
person and series details, and image URLs the emulator serves itself. The catalog is a
synthetic one built from a seeded [Faker](https://fakerjs.dev) vocabulary, so every title,
person, company and overview is made up.

## Install

```sh
bun add emulates
```

## Usage

TMDB publishes no official JavaScript SDK, so the application calls it with `fetch`. Only the
base URL and the token change:

```ts
import { createServer } from "emulates/tmdb/server"

const server = await createServer()

// Application code: TMDB_BASE_URL=server.url, TMDB_API_READ_ACCESS_TOKEN=mock_tmdb_token
const tmdb = (path: string) =>
  fetch(`${server.url}/3${path}`, {
    headers: { authorization: "Bearer mock_tmdb_token", accept: "application/json" },
  }).then((response) => response.json())

const { images } = await tmdb("/configuration")
const { results } = await tmdb("/discover/movie?with_genres=18&sort_by=popularity.desc&page=1")
const movie = await tmdb(`/movie/${results[0].id}?append_to_response=videos,credits,images`)
const poster = `${images.secure_base_url}w500${movie.poster_path}` // served by the emulator
const trailer = movie.videos.results.find((video: { type: string }) => video.type === "Trailer")
console.log(movie.title, poster, trailer?.key) // the key is a video id on emulates/youtube

await server.close()
```

For a separate application process, run `emulates-tmdb serve --port 12126` and point the
app's TMDB base URL at `http://localhost:12126` (TMDB has no standard base-URL environment
variable; most apps hard-code `https://api.themoviedb.org`). The emulator accepts
`Authorization: Bearer mock_tmdb_token` (a v4 read access token) or `?api_key=mock_tmdb_token`
(a v3 key). Configure other synthetic credentials with `apiKeys`.

Build image URLs from `GET /3/configuration`, as TMDB recommends, rather than hard-coding
`https://image.tmdb.org/t/p/`: the emulator's `images.secure_base_url` points at its own
`/__admin/blobs/t/p/` tree, which serves small SVG placeholders whose colors are derived from
the file path.

### Routes

| Route | Behavior |
| --- | --- |
| `GET /3/configuration` | Image base URLs (on the emulator) and TMDB's size lists. |
| `GET /3/search/movie`, `/3/search/tv` | Every query word must prefix a title word; exact titles, then prefixes, then popularity. `year`, `primary_release_year`, `first_air_date_year` filter. |
| `GET /3/search/multi` | Movies, series and people (with `known_for`), each with `media_type`. |
| `GET /3/discover/movie` | `sort_by` (all 14 TMDB values), `with_genres`/`without_genres` (`,` = and, `\|` = or), `with_cast`, `with_crew`, `with_people`, `with_original_language`, `primary_release_year`, `year`, `primary_release_date.gte/.lte`, `release_date.gte/.lte`, `vote_average.gte/.lte`, `vote_count.gte/.lte`, `with_runtime.gte/.lte`. |
| `GET /3/movie/popular`, `/top_rated` | Released movies by popularity; top rated needs 200 votes. |
| `GET /3/movie/now_playing`, `/upcoming` | Releases in the last 42 days (to 3 days ahead) and the next 35 days, with `dates`. |
| `GET /3/trending/movie/{day\|week}` | Popularity reshuffled per clock day or Monday-start week; recent releases weigh more. |
| `GET /3/genre/movie/list`, `/3/genre/tv/list` | TMDB's real genre ids and names. |
| `GET /3/movie/{id}` | Details; `append_to_response` supports `videos`, `credits`, `images`, `similar`, `recommendations`, `release_dates` and `external_ids` (unknown names are ignored, more than 20 is status 27). |
| `GET /3/movie/{id}/videos\|credits\|images\|similar\|recommendations\|release_dates` | The same objects on their own (paged where TMDB pages). |
| `GET /3/person/{id}` | Details; `append_to_response=movie_credits`. |
| `GET /3/tv/{id}` | Series details with seasons; `append_to_response=credits`. |
| `GET /__admin/blobs/t/p/{size}/{file}` | Placeholder artwork for any size in `/configuration` (404 otherwise). Not a TMDB endpoint. |

Every list pages 20 results with `page`, `total_pages` and `total_results`; `total_pages` is at
least 1 and at most 500, a page past the end is empty, and `page` outside 1–500 is
`400 {"success":false,"status_code":22,...}`. `language` and `region` are accepted and do not
change the (English) text.

Errors use TMDB's envelope `{success:false,status_code,status_message}`: 401 status 7 for a
missing or unknown token, 404 status 34 for unknown ids and paths, 400 status 22/23/27 for bad
pages, dates and appends, and 422 status 5 for an unknown `sort_by` or a malformed id list.

### The synthetic catalog

300 movies (about 400 YouTube videos), 150 people and 40 series. `scripts/generate-corpus.ts`
runs Faker with a fixed seed and checks in only the vocabulary (`src/generated/corpus.ts`:
adjectives, nouns, verbs, cities, places, first and last names, job titles, companies,
networks; 2.5 KB gzipped). At startup the emulator derives ids, titles, dates, genres, credits
and numbers from those words and the same seed (`src/spine.ts`, `src/catalog.ts`), so the
catalog is identical on every boot and in every namespace. `tmdb.corpus.test.ts` fails if a
fresh Faker run differs from the checked-in file. Regenerate with `bun run generate:corpus`.

The first 40 movies are a "current slate" whose release dates are offsets from the emulator
clock's day, so now playing and upcoming always have entries; move the clock to see them
open. Their videos' `published_at` move with them.

Each movie's videos are YouTube videos: `site` is `YouTube` and `key` is an 11-character id
that [`emulates/youtube`](../youtube/README.md) serves with the same title and publish time.
The YouTube emulator copies `src/spine.ts` at generation time, so the two agree without
sharing state.

### Controls

The catalog is read-only and has no state collections; reset, snapshots and the Timeline have
nothing to restore. The clock moves release-relative lists, statuses and trending. Namespaces
are selected by `x-emulates-namespace`, `/__admin/ns/{name}`, or the token via
`PUT /__admin/credentials`; tokens never reach the journal.

Presets: `unauthorized` (401 status 7), `suspended_key` (401 status 10), `rate_limited` (429
status 25 with `retry-after`), `maintenance` (503 status 46), `server_error` (500 status 11),
`connection_drop`. There are no webhooks.

### Evidence

Acceptance tests drive the emulator with a plain `fetch` client sending a bearer token
(`test/consumer.ts`), in process and over HTTP. Property tests run every parity-enabled
operation against two independent instances and detect a divergent one. No TMDB credentials
are configured, so behavior is derived from the public v3 reference; `bun scripts/parity.ts`
needs `TMDB_API_READ_ACCESS_TOKEN` and compares configuration, taxonomies, envelopes and list
fields only. Live parity has not been run.

### Deliberately not modelled

Real titles, people and artwork; translations (`language` does not change text) and regional
certifications beyond the movie's home country and the US; adult content; collections,
keywords, reviews, watch providers, changes, lists, accounts, sessions, ratings and every
write endpoint; TV seasons and episodes as their own endpoints; JPEG/PNG artwork (placeholders
are SVG with `.svg` paths); TMDB's fuzzy search ranking.

## API

- `TmdbAPI`: FetchAPI with `fetch` and `reset`.
- `createRuntime`: shared admin, namespace, clock, fault and journal runtime (`apiKeys` option).
- `TMDB_NAMESPACE`: service name. `TMDB_PRESETS`: named fault controls.
- `DEFAULT_TMDB_TOKEN`: the accepted default credential.
- `tmdbCredential`: reads the bearer token or `api_key`. `tmdbError`: builds TMDB's envelope.
- `placeholderSvg`: the artwork the image route serves.
- `CORPUS`, `movies`, `people`, `shows`: the vocabulary and the derived catalog.
- `MOVIE_GENRES`, `TV_GENRES`: TMDB's genre taxonomies.
- `document`, `operationIds`, `supportedOperationIds`: generated contract metadata.
- `createServer`, `serveTarget`, `DEFAULT_PORT` from `./server`: Node server/CLI target
  (default port 12126).

Public types: `TmdbAPIOptions`, `TmdbCorpus`, `CorpusWords`, `MovieRecord`, `PersonRecord`,
`ShowRecord`, `SpineMovie`, `SpineVideo`, `OperationId`, `SupportedOperationId`.
