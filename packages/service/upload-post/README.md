# emulates/upload-post

> **Upload-Post emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/upload-post).

An offline emulator for the unversioned [profile list](https://docs.upload-post.com/api/user-profiles) and [scheduled video upload](https://docs.upload-post.com/api/upload-video/) endpoints. It never contacts a social platform, queues delivery or fetches a video URL. Use only fake keys and local files.

## Install

```sh
npm install -D emulates
npx emulates-upload-post serve
```

## Usage

```ts
import { createServer } from "emulates/upload-post/server"

const server = await createServer({
  clock: { now: () => Date.parse("2030-01-02T14:00:00Z") },
  callers: [{
    id: "local",
    key: "fake-key",
    profiles: [{ username: "demo", social_accounts: {
      tiktok: {}, youtube: {}, instagram: {},
    } }],
  }],
})
try {
  const headers = { Authorization: "Apikey fake-key" }
  const response = await fetch(server.url + "/api/uploadposts/users", { headers })
  console.log(await response.json())
} finally {
  await server.close()
}
```

The standalone CLI `emulates-upload-post serve` defaults to port 8947 and the same demo profile and key with a real-time clock. Seed callers at boot to model missing platform keys, empty strings, nulls or objects with `reauth_required: true`. Each caller ID and key must be unique.

Send multipart `POST /api/upload` with a nonempty local `video` file named with an MP4 extension, `user`, `title`, a future UTC `scheduled_date` ending in Z within 365 days, and repeated `platform[]` fields for connected TikTok, YouTube or Instagram accounts. Additional text fields are captured verbatim. A successful request returns HTTP 202 with `success` and `job_id`. Reusing an `Idempotency-Key` for the same caller returns the original job until reset.

## Recovery tests

- Call `server.runtime.applyPreset("rate_limit", undefined, { after: 3 })` to return 429 on submission four.
- Call `server.runtime.applyPreset("lost_response")` to truncate the next upload response after the handler runs.
- Inspect `server.runtime.instance().jobs.list({ order: "oldest" })` or `GET /__admin/state`. Each row contains the caller ID, job ID, fields, platforms and file name, MIME type and byte count. The emulator does not store media bytes or validate codecs.
- Call `await server.runtime.reset()` to clear jobs and retries. Boot profiles remain available.

Run `bun test` in this package for the daily loopback consumer. The fixture is a locally generated single black frame. No live parity runs are enabled. Error messages, local connection validation and injected faults are emulator conventions. Immediate posting, OAuth, delivery, analytics and webhooks are outside this subset.

## API

- `UploadPostAPI` implements Fetch and reset. `createRuntime` adds isolated namespaces, a clock and admin controls.
- `document`, `operationIds` and `supportedOperationIds` describe the [contract](./openapi.yaml) and [coverage](./SUPPORT.md).
- `emulates/upload-post/server` exports `createServer`, `serveTarget` and `DEFAULT_PORT`.
