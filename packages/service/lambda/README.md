# emulates/lambda

> **Amazon Lambda emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/lambda).

Function lifecycle and **local invocation** for AWS Lambda (REST-JSON API `2015-03-31`). ESM; Node 22+
or Bun 1.2+. Functions are created through the AWS API (or an admin route) and each is mapped to a
local handler: an in-process JavaScript function or an HTTP target URL. Uploaded code is stored as
metadata and never executed.

## Usage

```ts
import { CreateFunctionCommand, InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda"
import { createServer } from "emulates/lambda/server"

const server = await createServer({
  // Keyed by function name or by the function's `Handler` string.
  handlers: { orders: async (event, context) => ({ id: event.id, fn: context.functionName }) },
})
const lambda = new LambdaClient({
  endpoint: server.url,
  region: "us-east-1",
  credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
})

await lambda.send(
  new CreateFunctionCommand({
    FunctionName: "orders",
    Role: "arn:aws:iam::000000000000:role/lambda",
    Runtime: "nodejs22.x",
    Handler: "index.handler",
    Code: { ZipFile: new Uint8Array() }, // stored, not run
  }),
)
const out = await lambda.send(
  new InvokeCommand({ FunctionName: "orders", Payload: new TextEncoder().encode('{"id":7}') }),
)
// out.StatusCode === 200, out.ExecutedVersion === "$LATEST"
// JSON.parse(new TextDecoder().decode(out.Payload)) → { id: 7, fn: "orders" }

await server.close()
```

An HTTP target instead of in-process code:

```sh
curl -X POST "$URL/__admin/functions" -H 'content-type: application/json' \
  -d '{"functionName":"orders","url":"http://127.0.0.1:3000/orders","timeout":10}'
```

### Calling Lambda from another emulator

`lambdaInvoker(runtime, { namespace? })` adapts a runtime to the callback Step Functions and API
Gateway accept:

```ts
import { createRuntime, lambdaInvoker } from "emulates/lambda"

const lambda = createRuntime()
await lambda.defineFunction({ functionName: "add", handler: ({ a, b }) => a + b })
const invokeLambda = lambdaInvoker(lambda)
// (input: { functionName: string; payload: unknown; invocationType?: "RequestResponse" | "Event" })
//   => Promise<{ statusCode: number; payload: unknown; functionError?: string }>
await invokeLambda({ functionName: "add", payload: { a: 2, b: 3 } })
// { statusCode: 200, payload: 5 }
```

The payload comes back parsed from JSON (`undefined` for an empty `Event` body). A function error
resolves with `functionError: "Unhandled"` and the error body as `payload`; an invocation the API
refuses (unknown function, malformed request) rejects with `LambdaServiceException`
(`name`/`code` = AWS error code, `statusCode`).

## What is modelled

| Operation | Route | Behaviour |
| --- | --- | --- |
| CreateFunction | `POST /2015-03-31/functions` | 201 with the FunctionConfiguration (`State: Pending`, `StateReasonCode: Creating`); stored as `Active`. Defaults `Timeout` 3, `MemorySize` 128, `Handler` `index.handler`, `Runtime` `nodejs22.x`. `CodeSha256`/`CodeSize` come from `Code.ZipFile`. Duplicate name → 409 `ResourceConflictException` `Function already exist: <name>`. |
| GetFunction | `GET /2015-03-31/functions/{name}` | `{ Configuration, Code: { RepositoryType: "S3" }, Tags }`. |
| GetFunctionConfiguration | `GET .../{name}/configuration` | The stored configuration. |
| ListFunctions | `GET /2015-03-31/functions/` | Creation order; `MaxItems` (default 50) and an opaque `Marker`/`NextMarker`. |
| UpdateFunctionConfiguration | `PUT .../{name}/configuration` | Merges `Role`, `Handler`, `Description`, `Runtime`, `Timeout`, `MemorySize`, `Environment` (replaced whole), `TracingConfig`, `DeadLetterConfig`, `KMSKeyArn`, `VpcConfig`, `EphemeralStorage`, `LoggingConfig`; new `RevisionId`; a stale `RevisionId` → 412 `PreconditionFailedException`. |
| DeleteFunction | `DELETE /2015-03-31/functions/{name}` | 204. |
| Invoke | `POST .../{name}/invocations` | See below. |

`FunctionName` may be a name, `name:$LATEST`, a partial ARN (`<account>:function:<name>`) or a full
ARN. An unknown function, or any qualifier other than `$LATEST`, is 404
`ResourceNotFoundException` with the message `Function not found: arn:aws:lambda:<region>:<account>:function:<name>[:<qualifier>]`.
`Timeout` outside 1–900 and `MemorySize` outside 128–10240 are 400 `ValidationException`.

### Invoke

- `X-Amz-Invocation-Type: RequestResponse` (default): 200; the body is `JSON.stringify` of the
  handler's result (`null` for `undefined`); `X-Amz-Executed-Version: $LATEST`.
- `Event`: 202 with an empty body; the handler runs after the response. `runtime.settle()` waits
  for every pending asynchronous invocation.
- `DryRun`: 204; nothing runs.
- An unhandled throw or rejection: 200 with `X-Amz-Function-Error: Unhandled` and the Node.js
  runtime's body `{ errorType, errorMessage, trace }` (`errorType` is the error's `name`).
- A function with **no local handler** answers what the Node.js runtime answers for a missing
  export: 200, `X-Amz-Function-Error: Unhandled`, `{ errorType: "Runtime.HandlerNotFound",
  errorMessage: "<Handler> is undefined or not exported" }`. It never fabricates a success.
- `X-Amz-Log-Type: Tail` (synchronous calls only): `X-Amz-Log-Result` is base64 of the last 4 KB of
  the invocation log: `START RequestId: <id> Version: $LATEST`, captured `console` lines as
  `<ISO time>\t<id>\t<LEVEL>\t<message>`, an `Invoke Error` line on failure, `END` and `REPORT`
  (duration on the emulator clock, billed duration, memory size).
- A body that is not JSON → 400 `InvalidRequestContentException`; an empty body is the event `{}`.
- `X-Amz-Client-Context` (base64 JSON) becomes `context.clientContext`.
- Every invocation is recorded; `GET /__admin/invocations` lists them with status
  `running | succeeded | failed | timed_out`.

### Handlers

Resolution order: the function's HTTP target (admin route or `defineFunction` with a URL), then a
handler registered under the **function name**, then one registered under its **`Handler` string**.
Register with the `handlers` runtime option, `runtime.registerHandler(key, target)` or
`runtime.defineFunction({ functionName, handler, ... })`. Handlers are code, not state: they are
shared by every namespace and survive reset; functions are per-namespace state.

- **In-process**: `(event, context) => result | Promise<result>`. A handler declaring a third
  parameter is called callback-style (`callback(error, result)`).
- **HTTP target**: the event is `POST`ed as JSON with `lambda-runtime-aws-request-id`,
  `lambda-runtime-deadline-ms` and `lambda-runtime-invoked-function-arn` headers. A 2xx body is the
  result (an `x-amz-function-error` response header is passed through). A non-2xx JSON body with
  `errorMessage` is returned as an `Unhandled` function error; any other failure is an `Unhandled`
  error with `errorType: "EmulatesHttpTargetError"`. The `fetch` used is injectable (`fetch` option).

`context` carries `functionName`, `functionVersion` (`$LATEST`), `invokedFunctionArn` (with the
qualifier when one was used), `memoryLimitInMB` (a string, as the Node.js runtime sets it),
`awsRequestId` (UUID, also the `x-amzn-RequestId` response header), `logGroupName`
(`/aws/lambda/<name>`), `logStreamName` (`YYYY/MM/DD/[$LATEST]<hex>`, one per function),
`callbackWaitsForEmptyEventLoop` and `getRemainingTimeInMillis()`.

**Timeouts** follow the namespace clock (`createRuntime({ clock })`, `/__admin/clock`): the deadline
is the start plus `Timeout` seconds; `getRemainingTimeInMillis()` counts down on that clock. When the
clock reaches the deadline while the handler is still running, or the handler settles after it,
the invocation answers 200, `X-Amz-Function-Error: Unhandled` and
`{ "errorMessage": "<deadline ISO> <requestId> Task timed out after 3.00 seconds" }`. The handler
itself cannot be stopped and keeps running in the background. With a frozen clock a hanging handler
waits until the clock is advanced.

**Environment variables** (`Environment.Variables`, plus `AWS_LAMBDA_FUNCTION_NAME`,
`AWS_LAMBDA_FUNCTION_VERSION`, `AWS_LAMBDA_FUNCTION_MEMORY_SIZE`, `AWS_LAMBDA_LOG_GROUP_NAME`,
`AWS_LAMBDA_LOG_STREAM_NAME`, `AWS_REGION`, `_HANDLER`) are set on `process.env` for the duration
of an in-process call and the previous values are restored afterwards (at the timeout for a handler
that is still running). Hosts without `process` skip this. `console` output is captured the same
way and still reaches the real console. Both are process-global: overlapping in-process invocations
can see each other's variables, and a captured line goes to the most recently started invocation.
HTTP targets do not receive the environment; they run in their own process.

### Evidence and best guesses

Checked against the AWS Lambda Developer Guide (Invoke and synchronous/asynchronous invocation,
Node.js context object, `troubleshooting-execution`, `lambda-runtime-environment`): `200` plus
`X-Amz-Function-Error` for function errors, `202`/`204` for `Event`/`DryRun`, up to 4 KB of base64
logs in `LogResult`, the context properties, the `START`/`END`/`REPORT` lines and the old-style
timeout message `<ISO> <requestId> Task timed out after 3.00 seconds` returned as `errorMessage`.

**Best guesses, not verified against live AWS** (no oracle run is recorded):

- Error message texts: `Function not found: <arn>`, `Function already exist: <name>`, the
  `ValidationException` constraint wording, `InvalidRequestContentException` for a non-JSON body,
  and the `PreconditionFailedException` text.
- Newer managed runtimes may answer a timeout with `errorType: "Sandbox.Timedout"` and
  `errorMessage: "RequestId: <id> Error: Task timed out after 3.00 seconds"`; the emulator uses the
  documented old-style body.
- `trace` (not `stackTrace`) in the unhandled-error body, as the Node.js runtime returns it.
- `X-Amz-Executed-Version` is sent only for `RequestResponse`; an empty `Event`/sync body is the
  event `{}`.
- The `CreateFunction` response is `Pending` and every later read is `Active`, with no delay.

## Deliberately not modelled

Running uploaded code (zip or container image) and `UpdateFunctionCode`; layers; versions,
`PublishVersion` and aliases (only `$LATEST` exists); provisioned and reserved concurrency,
throttling and scaling; cold starts and init duration; payload size limits; async retries,
`MaximumEventAgeInSeconds`, dead-letter queues and destinations for `Event` invocations; event source
mappings; resource policies (`AddPermission`); function URLs; response streaming; SnapStart; VPC
networking; IAM enforcement; CloudWatch Logs delivery; billing and quotas. Other Lambda operations
fail with `UnknownOperationException`.

## Install

```sh
bun add emulates
```

## API

- `createRuntime(options?)`: in-process Fetch API and shared state controls, plus
  `registerHandler(key, target)`, `unregisterHandler(key)`, `defineFunction(definition)`,
  `invoke({ functionName, payload?, invocationType?, logType?, qualifier?, clientContext?, namespace? })`
  (resolves `{ statusCode, payload: Uint8Array, functionError?, executedVersion?, logResult?, requestId? }`)
  and `settle()`. Options add `handlers` (by function name or `Handler` string) and `fetch` (for
  HTTP targets).
- `lambdaInvoker(runtime, options?)`: the `invokeLambda` callback for other emulators.
- `LambdaServiceException`: what `invoke` and `lambdaInvoker` reject with when Lambda refuses the call.
- `HandlerRegistry`: the handler map a runtime shares across namespaces.
- `LambdaAPI(options?)`: low-level AWS transport instance with `fetch` and `reset`.
- `createServer(options?)` from the `/server` entry: HTTP listener with `url`, `runtime`, and `close()`.
- `document`, `operationIds`, and `supportedOperationIds`: generated transport contract metadata.
- Admin routes: `POST /__admin/functions` (`{ functionName, url?, handler?, runtime?, role?,
  timeout?, memorySize?, environment? }`: create or update a function, optionally with an HTTP
  target), `GET /__admin/functions`, `GET /__admin/invocations`.
