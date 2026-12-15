# emulates/youtube

> **YouTube Data API emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/youtube).

WIP YouTube Data API v3 for apps that look up videos: `search.list`, `videos.list` and
`channels.list` with API-key auth, `part` selection, page tokens, Google's error envelope and
quota simulation. Every video is a trailer, teaser, clip or featurette of a movie in
[`emulates/tmdb`](../tmdb/README.md), under the same id TMDB returns as the video `key`.
Channel names come from a seeded [Faker](https://fakerjs.dev) run; nothing names a real channel.

## Install

```sh
bun add emulates
```

## Usage

The application calls the Data API with `fetch` and `?key=`. Only the base URL and key change:

```ts
import { createServer } from "emulates/youtube/server"

const server = await createServer()

// Application code: YOUTUBE_BASE_URL=server.url, YOUTUBE_API_KEY=mock_youtube_key
const youtube = (path: string, params: Record<string, string>) => {
  const url = new URL(`${server.url}/youtube/v3${path}`)
  url.search = new URLSearchParams({ ...params, key: "mock_youtube_key" }).toString()
  return fetch(url).then((response) => response.json())
}

const search = await youtube("/search", {
  part: "snippet",
  q: "official trailer",
  type: "video",
  videoEmbeddable: "true",
  maxResults: "5",
})
const id = search.items[0].id.videoId
const { items } = await youtube("/videos", { part: "snippet,contentDetails,statistics", id })
console.log(items[0].snippet.title, items[0].contentDetails.duration, search.nextPageToken)

await server.close()
```

For a separate application process, run `emulates-youtube serve --port 12127` and point the
app's Data API base URL at `http://localhost:12127` (in place of `https://www.googleapis.com`).
The emulator accepts `?key=mock_youtube_key` or the `x-goog-api-key` header; configure other
synthetic keys with `apiKeys`. Google's client libraries take the base URL as `rootUrl`.

### Routes

| Route | Behavior |
| --- | --- |
| `GET /youtube/v3/search` | `part` (`id`, `snippet`), `q`, `type` (`video`, `channel`; playlists are never returned), `maxResults` 0–50 (default 5), `pageToken`, `order` (`relevance`, `date`, `viewCount`, `title`, `rating`, `videoCount`), `videoEmbeddable`, `relevanceLanguage`, `regionCode`, `channelId`, `publishedAfter`, `publishedBefore`. Relevance: at least half the query words must prefix a word of the title or description; title hits weigh double and an exact phrase in the title ranks first. Videos not yet published by the emulator clock are hidden. |
| `GET /youtube/v3/videos` | `part` (`id`, `snippet`, `contentDetails`, `statistics`, `player`, `status`), `id` (up to 50, unknown ids are omitted) or `chart=mostPopular` with `maxResults` and `pageToken`. |
| `GET /youtube/v3/channels` | `part` (`id`, `snippet`, `contentDetails`, `statistics`, `status`, `brandingSettings`), `id` list or `forHandle`. `items` is absent when nothing matches, as on YouTube. |
| `GET /__admin/blobs/vi/{id}/{file}`, `/__admin/blobs/ch/{id}/{size}.jpg` | SVG placeholder thumbnails at YouTube's sizes. Not YouTube endpoints. |

Responses carry `kind`, an `etag` derived from the body, `pageInfo` and, when there are more
results, `nextPageToken`/`prevPageToken`. Page tokens encode the offset the way YouTube's do
(`CAUQAA` is offset 5); a malformed or out-of-range token is `invalidPageToken`.

Errors use Google's envelope `{error:{code,message,errors:[{message,domain,reason}],status}}`:

| Case | Status | `reason` |
| --- | --- | --- |
| No key | 403 | `forbidden` |
| Unknown key | 400 | `keyInvalid` (domain `usageLimits`) |
| Missing `part` / unknown part | 400 | `required` / `unknownPart` |
| `maxResults` over 50, bad `order` or date | 400 | `invalidParameter` |
| `videoEmbeddable` and other video filters without `type=video` | 400 | `invalidSearchFilter` |
| `videos.list` or `channels.list` with no filter | 400 | `missingRequiredParameter` |
| Quota spent | 403 | `quotaExceeded` (domain `youtube.quota`) |

### Quota

Every authenticated request is charged by the Data API's cost table (search 100, videos and
channels 1) against the namespace's Pacific-time day, even if it then fails validation. With
no limit (the default) nothing runs out; `dailyQuota: 10_000` reproduces the real default.
`GET /__admin/quota` returns `{day, used, limit, remaining}`, and `PUT /__admin/quota
{"limit": 250, "used": 0}` sets either. The `quota_exceeded` preset fails the next request(s)
without touching the count.

### The synthetic catalog

About 400 videos on 40 channels (26 studio channels post official videos, 14 fan channels the
rest). `scripts/generate-corpus.ts` writes two files: `src/generated/corpus.ts`, holding the
Faker channel names and the TMDB emulator's vocabulary and seed, and `src/generated/spine.ts`,
a byte-for-byte copy of the TMDB emulator's `src/spine.ts`. From those the emulator derives
TMDB's movies, video keys, names and publish times, and adds channel ids, durations and
statistics from its own seed. Video titles are `<movie title> | <video name>`.
`youtube.corpus.test.ts` regenerates both files and checks that every TMDB video key resolves
here with the same title and publish time. Regenerate with `bun run generate:corpus` after
changing the TMDB vocabulary or spine.

### Controls

Namespaces are selected by `x-emulates-namespace`, `/__admin/ns/{name}`, or the API key via
`PUT /__admin/credentials`; keys never reach the journal. The quota counters are the only
state (`/__admin/state/usage`, `/__admin/state/settings`), cleared by reset and kept by
snapshots. The clock decides which current-slate videos are published.

Presets: `quota_exceeded` (403), `key_invalid` (400), `rate_limited` (403
`rateLimitExceeded`), `server_error` (500 `backendError`), `connection_drop`. There are no
webhooks.

### Evidence

Acceptance tests drive the emulator with a plain `fetch` client sending `?key=`
(`test/consumer.ts`), in process and over HTTP, including a trailer lookup by movie title.
Property tests run every parity-enabled operation against two independent instances and
detect a divergent one. No YouTube key is configured, so behavior is derived from the public
Data API reference and error documentation; `bun scripts/parity.ts` needs `YOUTUBE_API_KEY` and
compares error reasons and the search envelope only. Live parity has not been run.

### Deliberately not modelled

OAuth and every write method; playlists, comments, captions, activities, subscriptions,
categories and live broadcasts; `fields` filtering; `localizations`, `topicDetails` and other
parts beyond those listed (they are accepted and omitted); region restrictions; YouTube's
search ranking, spelling correction and approximate `totalResults`; real thumbnails (SVG
placeholders behind `.jpg` names).

## API

- `YoutubeAPI`: FetchAPI with `fetch`, `reset`, `quota()`, `setQuota()` and the `usage` and
  `settings` collections.
- `createRuntime`: shared admin, namespace, clock, fault and journal runtime (`apiKeys`,
  `dailyQuota` options) plus `GET`/`PUT /__admin/quota`.
- `YOUTUBE_NAMESPACE`: service name. `YOUTUBE_PRESETS`: named fault controls.
- `DEFAULT_YOUTUBE_KEY`, `QUOTA_COSTS`: the default key and the per-method costs.
- `youtubeKey`: reads `key` or `x-goog-api-key`. `googleError`, `quotaExceeded`: Google's envelope.
- `pageToken`: encodes an offset as YouTube does. `placeholderSvg`: the thumbnail artwork.
- `CORPUS`, `movies`, `videos`, `channels`: the vocabulary and the derived catalog.
- `document`, `operationIds`, `supportedOperationIds`: generated contract metadata.
- `createServer`, `serveTarget`, `DEFAULT_PORT` from `./server`: Node server/CLI target
  (default port 12127).

Public types: `YoutubeAPIOptions`, `QuotaState`, `YoutubeCorpus`, `YoutubeMovie`,
`YoutubeVideo`, `YoutubeChannel`, `OperationId`, `SupportedOperationId`.
