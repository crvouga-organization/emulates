/**
 * Live parity against the YouTube Data API. The repository has no YouTube key today, so the
 * emulator's behavior is derived from the public v3 reference; with YOUTUBE_API_KEY set, this
 * compares catalog-independent shapes: error envelopes, page-token format and response kinds.
 * Each run spends about 202 quota units. Video ids and titles differ by design: the emulator's
 * catalog is synthetic.
 */
import { CredentialError, loadCredentials } from "@crvouga/emulates-credentials"
import { YoutubeAPI } from "../src/index.js"

let key: string
try {
  const credentials = await loadCredentials(
    { provider: "youtube", fields: { key: "YOUTUBE_API_KEY" } },
    { env: process.env },
  )
  key = credentials.values.key as string
} catch (error) {
  if (error instanceof CredentialError) {
    console.error("youtube: missing YOUTUBE_API_KEY")
    process.exit(2)
  }
  throw error
}
const mock = new YoutubeAPI()
const failures: string[] = []
const pair = async (query: string, liveKey: string | undefined, mockKey: string | undefined) => {
  const suffix = (value: string | undefined) => (value ? `&key=${value}` : "")
  const [real, emulated] = await Promise.all([
    fetch(`https://www.googleapis.com/youtube/v3/${query}${suffix(liveKey)}`),
    mock.fetch(new Request(`http://youtube.test/youtube/v3/${query}${suffix(mockKey)}`)),
  ])
  return [
    { status: real.status, body: (await real.json()) as Record<string, unknown> },
    { status: emulated.status, body: (await emulated.json()) as Record<string, unknown> },
  ] as const
}
const reason = (body: Record<string, unknown>) =>
  (body.error as { errors?: { reason?: string }[] } | undefined)?.errors?.[0]?.reason
for (const [label, query, live, local] of [
  ["missing key", "search?part=snippet&q=a", undefined, undefined],
  ["missing part", "search?q=a", key, "mock_youtube_key"],
  ["unknown part", "videos?part=bogus&id=a", key, "mock_youtube_key"],
  ["no filter", "videos?part=id", key, "mock_youtube_key"],
] as const) {
  const [real, emulated] = await pair(query, live, local)
  if (real.status !== emulated.status || reason(real.body) !== reason(emulated.body))
    failures.push(
      `${label}: live ${real.status}/${reason(real.body)}, emulator ${emulated.status}/${reason(emulated.body)}`,
    )
}
const [real, emulated] = await pair(
  "search?part=snippet&type=video&q=trailer&maxResults=2",
  key,
  "mock_youtube_key",
)
for (const field of ["kind", "nextPageToken", "pageInfo", "regionCode"])
  if (field in real.body !== field in emulated.body)
    failures.push(`search: ${field} presence differs`)
if (failures.length > 0) {
  for (const failure of failures) console.error(`youtube: ${failure}`)
  process.exit(1)
}
console.log("youtube: error envelopes and search envelope match; catalog is synthetic")
