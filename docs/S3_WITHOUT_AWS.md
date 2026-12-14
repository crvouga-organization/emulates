# Test S3 uploads without an AWS account

A useful upload test checks what the application can read back. It catches errors such as writing to the wrong object key or encoding binary data as text.

## Connect the application’s storage client

Install the service package and follow its [SDK setup](https://mockingbird.codes/services/s3). Point the SDK endpoint at the local server and enable `forcePathStyle`. Configure the test client explicitly so it cannot fall back to a live bucket.

```sh
npm install -D @crvouga/mockingbird-service-s3
```

## Use the same assertion for upload and download

Create a test bucket and adapt your application’s upload and download functions to the signatures below. This helper expects downloaded bytes and exercises a payload containing a zero byte and a non-ASCII value.

```ts
import { deepStrictEqual } from "node:assert"

export async function verifyUpload(
  put: (key: string, body: Uint8Array) => Promise<unknown>,
  get: (key: string) => Promise<Uint8Array>,
) {
  const key = "probe/payload.bin"
  const bytes = Uint8Array.of(0, 42, 255)
  await put(key, bytes)
  deepStrictEqual([...await get(key)], [...bytes])
}
```

Give each worker a separate bucket or namespace. Add a missing-object case if your app distinguishes that error from other failures. Validate cloud permissions separately and consult the [service README](https://github.com/crvouga-organization/mockingbird/blob/main/packages/service/s3/README.md) for operation gaps.
