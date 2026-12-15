/**
 * Live parity against api.themoviedb.org. The repository has no TMDB credentials today, so the
 * emulator's behavior is derived from the public v3 reference; with TMDB_API_READ_ACCESS_TOKEN
 * set, this compares the shapes of read-only, catalog-independent responses (configuration
 * sizes, the genre taxonomy, the error envelopes and pagination limits). Titles and ids differ
 * by design: the emulator's catalog is synthetic.
 */
import { CredentialError, loadCredentials } from "@crvouga/emulates-credentials"
import { TmdbAPI } from "../src/index.js"

let token: string
try {
  const credentials = await loadCredentials(
    { provider: "tmdb", fields: { token: "TMDB_API_READ_ACCESS_TOKEN" } },
    { env: process.env },
  )
  token = credentials.values.token as string
} catch (error) {
  if (error instanceof CredentialError) {
    console.error("tmdb: missing TMDB_API_READ_ACCESS_TOKEN")
    process.exit(2)
  }
  throw error
}
const mock = new TmdbAPI()
const live = (path: string, bearer = token) =>
  fetch(`https://api.themoviedb.org${path}`, { headers: { authorization: `Bearer ${bearer}` } })
const local = (path: string, bearer = "mock_tmdb_token") =>
  mock.fetch(
    new Request(`http://tmdb.test${path}`, { headers: { authorization: `Bearer ${bearer}` } }),
  )
const failures: string[] = []
const compare = async (
  label: string,
  path: string,
  pick: (body: unknown) => unknown,
  bearer?: string,
) => {
  const [real, emulated] = await Promise.all([live(path, bearer), local(path, bearer && "wrong")])
  const [a, b] = [pick(await real.json()), pick(await emulated.json())]
  if (real.status !== emulated.status || JSON.stringify(a) !== JSON.stringify(b))
    failures.push(`${label}: live ${real.status}, emulator ${emulated.status}`)
}
const keys = (body: unknown) => Object.keys(body as object).sort()
await compare("configuration sizes", "/3/configuration", (body) => {
  const {
    base_url: _a,
    secure_base_url: _b,
    ...sizes
  } = (body as { images: Record<string, unknown> }).images
  return sizes
})
await compare("movie genres", "/3/genre/movie/list", (body) => body)
await compare("tv genres", "/3/genre/tv/list", (body) => body)
await compare("page cap", "/3/movie/popular?page=501", (body) => body)
await compare("not found", "/3/movie/1", (body) => body)
await compare(
  "search envelope",
  "/3/search/movie?query=emulates-nonexistent-8f47536d",
  (body) => body,
)
await compare("bad token", "/3/configuration", (body) => body, "invalid")
await compare("list fields", "/3/movie/popular", (body) =>
  keys((body as { results: unknown[] }).results[0]),
)
if (failures.length > 0) {
  for (const failure of failures) console.error(`tmdb: ${failure}`)
  process.exit(1)
}
console.log(
  "tmdb: configuration, taxonomies, envelopes and list fields match; catalog is synthetic",
)
