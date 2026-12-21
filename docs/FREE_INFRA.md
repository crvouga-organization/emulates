# Free infra

Use hosted emulators of Postgres, S3, Resend, Twilio, Stripe and more for a toy project or CI. There is no signup and nothing to run.

<!-- search: free hosted infra side project toy project hosted fleet fleet.emulates.dev postgres database url s3 r2 resend twilio verify sms email inbox captured outbox drop-in replacement no signup ci agent contract -->

A **fleet** is your private set of emulators: one URL per service, a Postgres connection string and an admin token. Your app keeps its SDKs and changes only the URLs.

Emulators are not the vendors. Email and texts go to an inbox you can read, and no card is charged. Anyone who has a fleet URL can read and change its data, so use fake data.

If only your own machine needs the emulators, [run them in your tests](GETTING_STARTED.md) or [as a local fleet](FLEETS.md). Those have no limits.

## Create a fleet

Press **Create fleet** on [emulates.dev/fleet](https://emulates.dev/fleet), then **Copy .env**. Or send one request:

```sh
curl -X POST https://fleet.emulates.dev/v1/fleets
```

The response has `id`, `adminToken`, `databaseUrl`, `urls` and `origins`. The examples below read them from these variables, which **Copy .env** fills in:

```sh
EMULATES_FLEET_ID=<id>
EMULATES_ADMIN_TOKEN=<adminToken>
DATABASE_URL=<databaseUrl>
S3_ENDPOINT=https://fleet.emulates.dev/f/<id>/s3
RESEND_BASE_URL=https://fleet.emulates.dev/f/<id>/resend
TWILIO_BASE_URL=https://fleet.emulates.dev/f/<id>/twilio
STRIPE_BASE_URL=https://fleet.emulates.dev/f/<id>/stripe
```

Save the token. It resets and deletes the fleet and reads its inbox, and it cannot be recovered.

A fleet with data in it is kept. An empty one expires after seven idle days, and so does one created with `?ephemeral=1`.

## PostgreSQL

Any Postgres driver, ORM or `psql` works with `DATABASE_URL`.

```js
import pg from "pg"

const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
await db.connect()
await db.query("create table if not exists notes (id serial primary key, body text)")
await db.query("insert into notes (body) values ($1)", ["hello"])
console.log((await db.query("select * from notes")).rows)
await db.end()
```

A commit is stored before your client gets its answer. The [PostgreSQL page](https://emulates.dev/services/postgres) lists the SQL it supports.

Logical replication works too, for example as the upstream database of [Zero](https://zero.rocicorp.dev). A fleet holds two slots, each with up to 4 MB of unconfirmed changes. A fleet that sleeps or restarts drops its slots, and the subscriber copies the tables again. An open stream uses up the shared database time for as long as it is connected.

## S3 and R2

Use path-style addressing and any access key. An R2 client changes in the same way.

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

An upload can be up to 256 KiB. Streaming uploads, multipart uploads, browser form posts and presigned URLs all work within that limit. Sign presigned URLs with `fixture` / `fixture`.

HTML, SVG, XML and JavaScript files come back as `text/plain`, so a fleet cannot host a web page. Bucket notifications are off.

## Resend

The SDK reads `RESEND_BASE_URL` when it is imported, so set it in the environment. Any key that starts with `re_` works.

```js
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

The email is in [the inbox](#read-the-inbox).

## Twilio

Twilio uses a host per product. This client turns each host into a path on the fleet:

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

Texts and Verify codes are in [the inbox](#read-the-inbox), and `verificationChecks.create` accepts the code. Status callbacks and incoming messages are off.

## Stripe

```js
import Stripe from "stripe"

const base = process.env.STRIPE_BASE_URL
if (!base) throw new Error("Set STRIPE_BASE_URL to your fleet's Stripe URL")

const stripe = new Stripe("sk_test_emulates", {
  httpClient: Stripe.createFetchHttpClient((url, init) => {
    const { pathname, search } = new URL(url)
    return fetch(base + pathname + search, init)
  }),
})

const customer = await stripe.customers.create({ email: "test@example.com" })
const saved = await stripe.customers.retrieve(customer.id)
console.log(saved.email)
```

Webhooks are off. To finish a Checkout Session without its page, send `POST …/admin/stripe/checkout/sessions/<cs_id>/complete` (or `/expire`) with the admin token.

## Google and OpenID Connect

Sign-in needs pages and cookies, so each provider has its own origin, listed in `origins`. First register your callback URL. It has to match exactly:

```sh
curl https://fleet.emulates.dev/v1/fleets/$EMULATES_FLEET_ID/admin/google/clients \
  -H "Authorization: Bearer $EMULATES_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"id": "my-app", "name": "My app", "secret": "fixture-secret",
       "redirectUris": ["http://localhost:3000/auth/callback"]}'
```

Then use the origin as the issuer:

```js
import * as client from "openid-client"

const issuer = new URL(process.env.GOOGLE_ISSUER)
const config = await client.discovery(issuer, "my-app", "fixture-secret")
```

The sign-in page offers two test accounts and never asks for a password. Add more with `POST …/admin/google/accounts` and `{"id", "name", "email"}`.

For any other OpenID Connect provider, use `origins.oidc` and `/admin/oidc/…` in the same way.

## GitHub

`origins.github` serves both the OAuth pages and the REST API. Use it for `/login/oauth/authorize`, `/login/oauth/access_token`, and as Octokit's `baseUrl`. A token from sign-in works on the API. Any client id and secret are accepted.

Add repositories with `POST …/admin/github/repositories` and the admin token. Webhook deliveries are recorded at `/hooks/<id>/deliveries` and never sent.

A sign-in origin answers 404 until the fleet has been used once. Registering a client or adding a repository is enough to start it.

## TMDB and YouTube

Both serve the same invented films and trailers, so a trailer key from TMDB resolves on YouTube. The credentials are fixed: `mock_tmdb_token` and `mock_youtube_key`.

```js
const movies = await fetch(`${process.env.TMDB_BASE_URL}/3/movie/popular`, {
  headers: { authorization: "Bearer mock_tmdb_token" },
}).then((response) => response.json())

const film = await fetch(
  `${process.env.TMDB_BASE_URL}/3/movie/${movies.results[0].id}?append_to_response=videos`,
  { headers: { authorization: "Bearer mock_tmdb_token" } },
).then((response) => response.json())
```

YouTube paths start with `/youtube/v3/` and take `?key=mock_youtube_key`. Posters and thumbnails do not load as images.

## Slack, Airtable, Expo Push and Turnstile

Set the SDK's base URL to `urls.slack`, `urls.airtable`, `urls["expo-push"]` or `urls.turnstile`. Each [service page](https://emulates.dev/services) shows the option.

Slack messages are at `…/admin/slack/outbox`. Slack's Socket Mode is off. `POST …/admin/turnstile/issue` creates a Turnstile token to verify.

## Read the inbox

Email from Resend and texts from Twilio stay in the fleet. See them on [emulates.dev/fleet](https://emulates.dev/fleet) while the page is open, or read them in a test:

```js
const api = `https://fleet.emulates.dev/v1/fleets/${process.env.EMULATES_FLEET_ID}`

async function inbox(service) {
  const response = await fetch(`${api}/admin/${service}/outbox`, {
    headers: { authorization: `Bearer ${process.env.EMULATES_ADMIN_TOKEN}` },
  })
  if (!response.ok) throw new Error(`Inbox: ${response.status}`)
  return (await response.json()).messages
}

const [email] = await inbox("resend") // { to, subject, html, text, … }
const code = (await inbox("twilio")).find((message) => message.kind === "verify")?.code
```

A message is there as soon as the call that sent it returns, so read once and do not poll.

The [notifications client](NOTIFICATIONS.md) can read the same inbox. `id`, `urls` and `adminToken` come from the response that created the fleet:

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

Use `list`, not `waitFor`. `waitFor` polls ten times a second and would use up the fleet's 120 requests a minute.

## Use it in CI

Create a fleet for the run, give each worker a namespace, and delete the fleet at the end:

```js
const api = "https://fleet.emulates.dev/v1/fleets"
const created = await fetch(`${api}?ephemeral=1`, { method: "POST" })
if (!created.ok) throw new Error(`Could not create a fleet: ${created.status}`)
const { id, adminToken, urls } = await created.json()
const admin = { authorization: `Bearer ${adminToken}` }

try {
  // Send this header with every request a worker makes.
  const worker = { "x-emulates-namespace": "worker-1" }
  await fetch(`${urls.stripe}/v1/customers`, {
    method: "POST",
    headers: { ...worker, authorization: "Bearer sk_test_emulates" },
    body: new URLSearchParams({ email: "ada@example.com" }),
  })

  // Empties worker-1 in every service and leaves the other workers alone.
  await fetch(`${api}/${id}/reset`, { method: "POST", headers: { ...admin, ...worker } })
} finally {
  await fetch(`${api}/${id}`, { method: "DELETE", headers: admin })
}
```

Postgres and the sign-in origins have only the `default` namespace. Do not print the URLs or the token in CI logs.

## Limits

| | Per fleet |
| --- | --- |
| Requests | 120 a minute, 2,000 a day (UTC) |
| Data | 5 MB in total, 20 namespaces |
| Upload | 256 KiB |
| Response | 1 MiB, started within 3 seconds |

All fleets also share daily limits and a monthly budget. As the budget runs down, the daily limits shrink, then new fleets are paused, and at the end every fleet is paused until the next month. A `429` has a `Retry-After` header when waiting helps. [Sponsors and costs](https://emulates.dev/fleet#funding) shows what is left today, and the [operations notes](https://github.com/crvouga-organization/emulates/blob/main/sites/fleet/README.md) list every limit.

Not available on hosted fleets: webhooks and any other outgoing call, Redis, and services not listed above. A [local fleet](FLEETS.md) has all of them.

There is no uptime promise. Do not use it for production, backups or real user data.

## For coding agents

This section is also in [`llms.txt`](../llms.txt).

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

Per-service examples are in [this guide](FREE_INFRA.md). Changes to the
host follow [GOALS.md](../sites/fleet/GOALS.md).
<!-- agent-contract:end -->
