# Test S3 uploads

Store a file with the AWS SDK, read it back, and upload through a presigned URL, with no AWS account.

<!-- search: s3 upload presigned url aws sdk r2 minio bucket getSignedUrl NoSuchKey -->

```sh
npm install -D emulates @aws-sdk/client-s3 @aws-sdk/s3-request-presigner vitest
```

```ts
import { CreateBucketCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import { createServer } from "emulates/s3/server"
import { afterAll, beforeAll, expect, test } from "vitest"

const server = await createServer()
const s3 = new S3Client({
  endpoint: server.url,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
})

beforeAll(() => s3.send(new CreateBucketCommand({ Bucket: "uploads" })))
afterAll(() => server.close())

test("stores the bytes and the content type", async () => {
  const bytes = Uint8Array.of(0, 42, 255)
  await s3.send(
    new PutObjectCommand({ Bucket: "uploads", Key: "a.bin", Body: bytes, ContentType: "image/png" }),
  )
  const object = await s3.send(new GetObjectCommand({ Bucket: "uploads", Key: "a.bin" }))
  expect(object.ContentType).toBe("image/png")
  expect(await object.Body?.transformToByteArray()).toEqual(bytes)
})

test("a browser can upload with a presigned URL", async () => {
  const put = new PutObjectCommand({ Bucket: "uploads", Key: "b.txt" })
  const url = await getSignedUrl(s3, put, { expiresIn: 60 })
  const uploaded = await fetch(url, { method: "PUT", body: "hello" })
  expect(uploaded.status).toBe(200)
  const object = await s3.send(new GetObjectCommand({ Bucket: "uploads", Key: "b.txt" }))
  expect(await object.Body?.transformToString()).toBe("hello")
})

test("a missing file is NoSuchKey", async () => {
  const missing = s3.send(new GetObjectCommand({ Bucket: "uploads", Key: "nope" }))
  await expect(missing).rejects.toMatchObject({ name: "NoSuchKey" })
})
```

Point your app's S3 client at `server.url` in the same way. `forcePathStyle` keeps the bucket name in the path, because `uploads.127.0.0.1` is not a host. Pass the credentials explicitly so a test can never fall back to a real account.

Presigned URLs are checked against `fixture` / `fixture`. Other requests are accepted with any key. To check every signature, start the server with `authentication: "strict"`.

The emulator does not evaluate IAM policies. Test permissions against a real bucket. The [S3 page](https://emulates.dev/services/s3) lists the supported operations.
