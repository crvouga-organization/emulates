# Free infra: hosted Postgres, S3, email and SMS for side projects

Get a database, object storage, email, SMS, payments and more for a toy project from one URL.
There is no signup, card or vendor account. Keep the SDKs your app already uses and change only
the base URL each one talks to.

<!-- search: free hosted infra side project toy project hosted fleet fleet.emulates.dev postgres database url s3 r2 resend twilio verify sms email inbox captured outbox drop-in replacement no signup agent contract -->

<!-- agent-contract:start -->
### Agent contract

Follow this without asking a person to restate it.

**Choose.** Prefer an in-process emulator, then a [local fleet](FLEETS.md). Call
`https://fleet.emulates.dev` only when another machine must open a URL and you
cannot leave a process running. It is not a production host. There is no signup.

**Create.** `POST https://fleet.emulates.dev/v1/fleets` with an empty body (or `{}`).
`?ephemeral=1` (or `true`) expires the fleet after seven idle days even when it has data.
Unknown or duplicate query parameters return `400`. `201` returns JSON:

- `id`
- `adminToken` — bearer token for reset, status, delete, and the inbox. Store it
  like a password. It cannot be recovered. Never put it in a URL or a log.
- `retentionDays` — `0` keeps a non-empty fleet. An empty fleet expires after
  seven idle days.
- `urls` — one base URL per API-host service. Append the vendor path, including
  its leading slash. A URL that starts with `/` drops the fleet prefix. Keys:
  `airtable`, `expo-push`, `resend`, `s3`, `slack`, `stripe`, `tmdb`,
  `turnstile`, `twilio`, `youtube`.
- `origins.google`, `origins.oidc`, `origins.github` — sign-in origins (`default` namespace only).
  They answer 404 until the first call to a `urls` entry or a non-outbox `/admin/*` call
  (such as `POST /admin/google/clients` or `POST /admin/github/repositories`).
  `/status`, `/reset`, and `/admin/*/outbox` do not materialize an unused fleet.
- `databaseUrl` — Postgres connection string. `tcpUrls.postgres` is the same
  string. TLS is required (`sslmode=verify-full`).

When an SDK must call a path at the domain root, send `x-emulates-fleet: <id>`
and `x-emulates-service: <service>` to `https://fleet.emulates.dev` instead.

**Point the SDK.** `DATABASE_URL` = `databaseUrl`. S3 `endpoint` = `urls.s3`,
`forcePathStyle: true`, credentials `fixture`/`fixture` for presigned URLs, and a
`Buffer`, `Uint8Array`, string, or `aws-chunked` body up to 256 KiB. Set `RESEND_BASE_URL` = `urls.resend`
before importing that SDK; any `re_…` key works. Rewrite
`https://<product>.twilio.com/…` to `urls.twilio/<product>/…`. Point a Stripe
`httpClient` at `urls.stripe`. The OIDC issuer is `origins.google` or
`origins.oidc`. GitHub's OAuth endpoints and API base are `origins.github` (full
REST: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`).
TMDB uses bearer `mock_tmdb_token` and paths under `/3/`. YouTube uses
`mock_youtube_key` and paths under `/youtube/v3/`.

**Control.** Send `Authorization: Bearer <adminToken>`. Control endpoints reject query
parameters with `400`. `POST /v1/fleets/<id>/reset` empties the namespace in
`x-emulates-namespace` (default `default`, 1–64 characters from `A-Z`, `a-z`, `0-9`, `_`, `.`, `-`).
`GET /v1/fleets/<id>/status` reads usage, `state` (`pending`, `active`, `cold`, `archived`),
`retentionDays`, and `limits`. `DELETE /v1/fleets/<id>` removes the fleet.
`GET /v1/fleets/<id>/admin/resend/outbox`, `/admin/twilio/outbox`, and
`/admin/slack/outbox` return `{ "messages": [...] }`.
`POST /v1/fleets/<id>/admin/turnstile/issue` mints a synthetic Turnstile token
(`GET .../attempts` lists checks).
`POST /v1/fleets/<id>/admin/stripe/checkout/sessions/<cs_id>/complete` (or `/expire`)
completes or expires a Stripe Checkout Session.
`POST /v1/fleets/<id>/admin/google/clients` (or `oidc`) registers a client (`default`
namespace only); `redirectUris` must match exactly.
`POST /v1/fleets/<id>/admin/github/repositories` (or `scenarios`, `refs/move`) seeds GitHub
(`default` namespace only).

**Stop.** One fleet allows 120 requests a minute, 2,000 a UTC day, 20 namespaces,
and 5 MB of state. Uploads are at most 256 KiB. Responses are at most 1 MiB.
`fleet.emulates.dev` is server-to-server and rejects third-party browser `Origin` headers with `403`.
Error responses are JSON `{ "error": "...", "code": "..." }`.
A timed `429` includes `Retry-After` in seconds. A missing fleet is `404`. Do not
guess ids. A slow upload is `408`. A large upload is `413`. State full is `507`. Nothing is
delivered, charged, or posted. Webhooks stay off. Redis is not hosted. Use
synthetic data only.

Per-service examples are the rest of [this guide](FREE_INFRA.md). Changes to the
host follow [GOALS.md](../sites/fleet/GOALS.md).
<!-- agent-contract:end -->

## What you get

One `POST https://fleet.emulates.dev/v1/fleets` (or the button on [emulates.dev/fleet](https://emulates.dev/fleet))
returns a fleet: one private URL per service, a PostgreSQL connection string and an admin token.

| Service | Replaces | What the app sets |
| --- | --- | --- |
| PostgreSQL | Neon, Supabase, RDS, Railway Postgres | `DATABASE_URL` = `databaseUrl` |
| S3 | AWS S3, Cloudflare R2, MinIO | S3 client `endpoint` = `urls.s3`, `forcePathStyle: true` |
| Resend | Resend email | `RESEND_BASE_URL` = `urls.resend` |
| Twilio | Twilio SMS, Verify and Lookup | an `httpClient` that sends `https://<product>.twilio.com/…` to `urls.twilio/<product>/…` |
| Stripe | Stripe test mode | an `httpClient` that sends to `urls.stripe` |
| Sign in with Google | Google OAuth / OpenID Connect | issuer = `origins.google` |
| OpenID Connect | Auth0, Keycloak, any OIDC provider | issuer = `origins.oidc` |
| GitHub | GitHub OAuth apps and the REST API | OAuth and API base URL = `origins.github` |
| TMDB | The Movie Database API v3 | base URL = `urls.tmdb`, token `mock_tmdb_token` |
| YouTube | YouTube Data API v3 | base URL = `urls.youtube`, key `mock_youtube_key` |
| Slack, Airtable, Expo Push, Turnstile | Their public APIs | the SDK's base URL = `urls.<service>` |

Each emulator answers the vendor's own API, with the same paths, IDs, errors and status codes,
so the official SDKs work against it. It is not the vendor. Nothing reaches a real inbox, phone,
card network or chat.

## Create a fleet

```js
const created = await fetch("https://fleet.emulates.dev/v1/fleets", { method: "POST" })
if (!created.ok) throw new Error(`Fleet creation failed: ${created.status}`)
const { id, adminToken, urls, databaseUrl } = await created.json()
```

Store the response like a password. The admin token cannot be recovered. A side project
usually keeps the values in its `.env.local`:

```sh
DATABASE_URL=postgresql://postgres:…@db.emulates.dev:5432/postgres?sslmode=verify-full
S3_ENDPOINT=https://fleet.emulates.dev/f/<id>/s3
RESEND_BASE_URL=https://fleet.emulates.dev/f/<id>/resend
TWILIO_BASE_URL=https://fleet.emulates.dev/f/<id>/twilio
STRIPE_BASE_URL=https://fleet.emulates.dev/f/<id>/stripe
```

A non-empty fleet keeps its data: idle fleets move to cold storage and wake on the next request.
Empty fleets, and fleets created with `?ephemeral=1`, expire after seven idle days. The creation
response says which applies in `retentionDays` (`0` means kept).

## PostgreSQL

`databaseUrl` is a standard connection string over verified TLS. Pass it to the driver or ORM
the app already uses.

```js
import pg from "pg"

const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
await db.connect()
await db.query("create table if not exists notes (id serial primary key, body text)")
await db.query("insert into notes (body) values ($1)", ["hello"])
console.log((await db.query("select * from notes")).rows)
await db.end()
```

Every acknowledged commit is durable before the client hears back. The database belongs to the
`default` namespace: resetting `default` empties it, and other namespaces leave it alone. See the
[PostgreSQL emulator](https://emulates.dev/services/postgres) for supported SQL.

The same URL can feed a logical replication subscriber such as a [Zero](https://zero.rocicorp.dev)
cache: point its upstream database at `databaseUrl`. The wire server answers
`replication=database` connections with `pgoutput` changes. A fleet holds at most two slots, and
a slot keeps up to 4 MB of unconfirmed changes. Slots live in memory, so a sleeping or restarted
fleet drops them and the subscriber copies the tables again. A replication stream stays connected,
so it spends the TCP active-seconds budget for as long as it runs.

## S3 and R2

Point the S3 client's endpoint at `urls.s3` with path-style addressing. Any access key works. An
R2 client is an S3 client, so it changes the same way.

```js
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
})
await s3.send(new PutObjectCommand({ Bucket: "uploads", Key: "hello.txt", Body: "hi" }))
const object = await s3.send(new GetObjectCommand({ Bucket: "uploads", Key: "hello.txt" }))
console.log(await object.Body.transformToString())
```

ETags, ranges, `content-length`, `content-encoding`, `x-amz-meta-*` metadata, protocol XML
responses, and safe stored content types come back as S3 sends them. Types a browser could run on
`GetObject`/`HeadObject`, such as HTML, XML, SVG and JavaScript, are served as `text/plain`.
Streaming `aws-chunked` uploads, small multipart uploads (no 5 MiB part floor), `PostObject`, and
V4 presigned URLs signed with `fixture`/`fixture` all work within the 256 KiB upload cap. Bucket
notification listeners are refused.

## Email with Resend

The `resend` SDK reads `RESEND_BASE_URL` once, when it is first imported. Set it in the
environment, not in code that runs after the import.

```js
// RESEND_BASE_URL=https://fleet.emulates.dev/f/<id>/resend node email.mjs
import { Resend } from "resend"

const resend = new Resend("re_test")
const { data, error } = await resend.emails.send({
  from: "App <app@example.com>",
  to: "user@example.com",
  subject: "Your sign-in link",
  html: "<a href='https://example.com/magic'>Sign in</a>",
})
console.log(error ?? data.id)
```

Any `re_…` key works. The email lands in the fleet's [captured inbox](#the-captured-inbox).

## SMS and verification codes with Twilio

twilio-node builds a host per product (`api.twilio.com`, `verify.twilio.com`,
`lookups.twilio.com`). Give the client an `httpClient` that moves that host into the path:

```js
import twilio from "twilio"

const base = process.env.TWILIO_BASE_URL

// https://verify.twilio.com/v2/... becomes <fleet twilio URL>/verify/v2/...
class FleetClient extends twilio.RequestClient {
  request(opts) {
    const uri = opts.uri.replace(/^https:\/\/(\w+)\.twilio\.com/, `${base}/$1`)
    return super.request({ ...opts, uri })
  }
}

const client = twilio("AC00000000000000000000000000000000", "fixture-token", {
  httpClient: new FleetClient(),
})
await client.messages.create({ to: "+15005550006", from: "+15005550001", body: "Hello" })
const service = await client.verify.v2.services.create({ friendlyName: "My app" })
await client.verify.v2.services(service.sid).verifications.create({ to: "+15005550006", channel: "sms" })
```

Texts and Verify codes land in the captured inbox, and `verificationChecks.create` approves the
captured code. Status callbacks and inbound webhooks are not sent.

## Sign in with Google, OpenID Connect and GitHub

Sign-in needs pages, redirects and cookies, which the API host never serves. Each fleet therefore
gets an origin of its own per provider, listed in `origins`:

```json
{
  "google": "https://google-s….emulates.dev",
  "oidc": "https://oidc-s….emulates.dev",
  "github": "https://github-s….emulates.dev"
}
```

An origin names the fleet without being its key: it reaches that one emulator, never the fleet's
other services, its controls or its database. Anyone who sees a sign-in page can use that
provider, so treat it like the rest of the fleet: synthetic accounts only. Every page says it is a
test sign-in, and none asks for a password.

A new fleet starts on its first call on `fleet.emulates.dev`: any request to one of its `urls`, or
any call with its admin token, such as registering a client below. Until then its origins answer
404 and say so. An app that only signs in with GitHub should make one such call at setup.

Register the app's callback once with the admin token. The match is exact, scheme, port and path
included:

```http
POST https://fleet.emulates.dev/v1/fleets/<id>/admin/google/clients
Authorization: Bearer <adminToken>
Content-Type: application/json

{ "id": "my-app", "name": "My app", "secret": "fixture-secret",
  "redirectUris": ["http://localhost:3000/auth/callback"] }
```

Then point the OIDC client at the issuer. Discovery, the chooser, consent, the code exchange,
`id_token` verification against JWKS and userinfo work as they do against Google:

```js
import * as client from "openid-client"

const config = await client.discovery(new URL(origins.google), "my-app", "fixture-secret")
```

The chooser offers `test.user@example.test` and `second.user@example.test`. Add others with
`POST …/admin/google/accounts` and `{ "id", "name", "email" }`; `GET` on either path lists them.
`oidc` takes the same calls. RS256 signing keys are stored in the fleet snapshot so issued
`id_token`s stay valid across idle sleep and restarts.

GitHub's origin serves both the OAuth app flow and the REST API, so a token from sign-in works
on `/user`, `/repos/…` and the rest. Point the OAuth endpoints (`/login/oauth/authorize`,
`/login/oauth/access_token`) and the API base URL (Octokit's `baseUrl`) at `origins.github`. Any
client id and secret work until you seed OAuth apps. Seed repositories with
`POST …/admin/github/repositories`. Webhook deliveries are recorded and readable through the API's
`/hooks/<id>/deliveries`, never sent.

## Movies and trailers with TMDB and YouTube

TMDB and YouTube serve one synthetic catalog: invented films, people, shows, channels and
trailers, the same on every fleet. A TMDB movie's `videos` with `site: "YouTube"` resolve on the
YouTube API with the same title, so a trailer lookup works end to end. Point the base URLs at
`urls.tmdb` (paths start with `/3/`) and `urls.youtube` (paths start with `/youtube/v3/`) and use
the emulators' fixed credentials: `Authorization: Bearer mock_tmdb_token` (or `?api_key=`) and
`?key=mock_youtube_key`.

```js
const tmdb = (path) =>
  fetch(`${process.env.TMDB_BASE_URL}/3${path}`, {
    headers: { authorization: `Bearer ${process.env.TMDB_API_READ_ACCESS_TOKEN}` },
  }).then((r) => r.json())

const { results } = await tmdb("/movie/popular")
const movie = await tmdb(`/movie/${results[0].id}?append_to_response=videos,credits`)
```

Poster and thumbnail paths point at the emulators' own placeholder images, which the hosted copy
serves as text: render real artwork only against the real APIs.

## The captured inbox

Email sent through Resend and texts sent through Twilio are kept per namespace. Only the fleet's
admin token can read them:

```http
GET https://fleet.emulates.dev/v1/fleets/<id>/admin/resend/outbox
GET https://fleet.emulates.dev/v1/fleets/<id>/admin/twilio/outbox
Authorization: Bearer <adminToken>
x-emulates-namespace: default
```

Each answers `{ "messages": [...] }`. A Resend message has `to`, `subject`, `html` and `text`. A
Twilio message has `to`, `body`, `kind` (`sms` or `verify`) and, for Verify, `code`. The
[fleet page](https://emulates.dev/fleet) shows the same inbox, with buttons to send a test email
and a test SMS.

A message is in the inbox as soon as the send call returns. End-to-end tests can read it once
instead of polling:

```js
const read = async (service) => {
  const response = await fetch(`https://fleet.emulates.dev/v1/fleets/${id}/admin/${service}/outbox`, {
    headers: { authorization: `Bearer ${adminToken}` },
  })
  if (!response.ok) throw new Error("Inbox unavailable")
  return (await response.json()).messages
}

const code = (await read("twilio")).find((m) => m.kind === "verify")?.code
```

[`emulates/notifications`](NOTIFICATIONS.md) reads the same inbox. Give it each `adminUrl` and a
transport that adds the token, then call `list` once after the app sends:

```ts
import { createNotificationHarness } from "emulates/notifications"

const api = `https://fleet.emulates.dev/v1/fleets/${id}`
const harness = createNotificationHarness({
  services: {
    resend: { url: urls.resend, adminUrl: `${api}/admin/resend` },
    twilio: { url: urls.twilio, adminUrl: `${api}/admin/twilio` },
  },
  fetch: (request) => {
    const headers = new Headers(request.headers)
    headers.set("authorization", `Bearer ${adminToken}`)
    return fetch(request.url, { headers })
  },
  pollIntervalMs: 0,
})
const [email] = await harness.list({ channel: "email", to: "user@example.com" })
```

Avoid `waitFor` against a hosted fleet. It polls ten times a second, which spends the fleet's
120 requests a minute in seconds.

## Tests and namespaces

Every request may carry `x-emulates-namespace: <name>`, with 1 to 64 letters, digits, dots,
underscores or hyphens. Each namespace has its own state in every HTTP service, so parallel
test workers can share one fleet. `POST /v1/fleets/<id>/reset` with the admin token and a
namespace header empties that namespace everywhere. `DELETE /v1/fleets/<id>` removes the fleet.
See [hosted fleets](https://emulates.dev/fleet#ci) for a CI example.

## Limits

| Per fleet | |
| --- | --- |
| Requests | 120 a minute and 2,000 a UTC day across HTTP services |
| State | 5 MB of service state in total, 20 namespaces |
| Transport | 256 KiB uploads, 1 MiB responses, 3 seconds to answer |

The service is free because it is cheap to run, and sponsors fund it. Shared daily pools and
per-source shares keep one project from using up everyone's capacity. A timed `429` carries
`Retry-After`. When the budget runs low, new fleets pause before existing fleets are slowed.
[Operations](https://github.com/crvouga-organization/emulates/blob/main/sites/fleet/README.md)
lists every limit.

## What it is not

- **Not private.** A fleet URL is a password: anyone holding one can read and change the fleet.
  Use synthetic data and fake credentials only.
- **Not the vendor.** Nothing is delivered, charged or posted. Behavior follows each emulator's
  [coverage](https://emulates.dev/services); report gaps as [issues](REPORTING_ISSUES.md).
- **No outbound calls.** Webhooks, status callbacks and upstream proxying are off on the hosted
  copy. Redis and the rest of the catalog are not hosted.
- **Toy-sized storage.** S3 holds small objects only (see the limits): database backups,
  Litestream replicas and large media need real storage.
- **No SLA.** It is built so that acknowledged writes are never lost, but it is a free service.

Everything above, without limits and with webhooks, runs on your own machine with
[a local fleet](FLEETS.md).
