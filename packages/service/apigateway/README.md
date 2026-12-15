# emulates/apigateway

> **Amazon API Gateway REST API emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/apigateway).

Stateful local emulator of Amazon API Gateway **REST APIs (v1)**: the management plane the AWS SDK
calls, and a data plane that routes requests on deployed stages to Lambda proxy (`AWS_PROXY`)
integrations. ESM; Node 22+ or Bun 1.2+.

## Usage

```ts
import {
  APIGatewayClient,
  CreateDeploymentCommand,
  CreateResourceCommand,
  CreateRestApiCommand,
  PutIntegrationCommand,
  PutMethodCommand,
} from "@aws-sdk/client-api-gateway"
import { createRuntime as createLambda, lambdaInvoker } from "emulates/lambda"
import { createServer } from "emulates/apigateway/server"

// Test setup: a Lambda emulator, and API Gateway dispatching AWS_PROXY integrations to it.
const lambda = createLambda()
await lambda.defineFunction({
  functionName: "orders",
  handler: (event) => ({ statusCode: 200, body: JSON.stringify({ id: event.pathParameters.id }) }),
})
const emulator = await createServer({ invokeLambda: lambdaInvoker(lambda) })
const apigateway = new APIGatewayClient({
  endpoint: emulator.url,
  region: "us-east-1",
  credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
})

// Application or infrastructure code: the SDK calls it already makes.
const api = await apigateway.send(new CreateRestApiCommand({ name: "orders" }))
const order = await apigateway.send(
  new CreateResourceCommand({ restApiId: api.id, parentId: api.rootResourceId, pathPart: "{id}" }),
)
const route = { restApiId: api.id, resourceId: order.id, httpMethod: "GET" }
await apigateway.send(new PutMethodCommand({ ...route, authorizationType: "NONE" }))
await apigateway.send(
  new PutIntegrationCommand({
    ...route,
    type: "AWS_PROXY",
    integrationHttpMethod: "POST",
    uri: "arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/arn:aws:lambda:us-east-1:000000000000:function:orders/invocations",
  }),
)
await apigateway.send(new CreateDeploymentCommand({ restApiId: api.id, stageName: "prod" }))

// The deployed stage: /restapis/{restApiId}/{stage}/_user_request_/{path}
const response = await fetch(`${emulator.url}/restapis/${api.id}/prod/_user_request_/7`)
console.log(response.status, await response.json()) // 200 { id: "7" }

await emulator.close() // after the test
```

State lives in SQLite collections and participates in the shared runtime's namespace isolation,
reset, timeline, clock, journal, metrics and fault controls. No AWS account is needed.

### Register an API in one call

For tests that only need routes, `runtime.instance(namespace?).registerApi(spec)` (or
`POST /__admin/rest-apis` with the same JSON body, namespaced like every admin route) creates the
API, its resources, `AWS_PROXY` methods, a deployment, the stage (default `test`) and, when
`apiKeys` is given, enabled keys on one usage plan for that stage. Every step runs through the same
operations the SDK uses. `GET /__admin/rest-apis` lists APIs with their stages and invoke paths.

```ts
import { createRuntime } from "emulates/apigateway"

const runtime = createRuntime()
const { invokePath, apiKeys } = runtime.instance().registerApi({
  name: "orders",
  stage: "prod",
  stageVariables: { env: "local" },
  binaryMediaTypes: ["image/*"],
  routes: [
    { method: "GET", path: "/orders/{id}", functionArn: "arn:aws:lambda:us-east-1:000000000000:function:orders", apiKeyRequired: true },
    { method: "ANY", path: "/{proxy+}", functionArn: "arn:aws:lambda:us-east-1:000000000000:function:fallback" },
  ],
  apiKeys: [{ name: "client" }],
})
await runtime.fetch(new Request(`http://emulator${invokePath}/orders/7`, { headers: { "x-api-key": apiKeys[0]?.value ?? "" } }))
```

### Wiring Lambda

Services never import each other. Pass the dispatcher as a runtime (or server) option:

```ts
type InvokeLambda = (input: {
  functionName: string // the function ARN from the integration uri
  payload: unknown // the proxy event
  invocationType?: "RequestResponse" | "Event" // always "RequestResponse" here
}) => Promise<{ statusCode: number; payload: unknown; functionError?: string }>
```

`lambdaInvoker(runtime)` from `emulates/lambda` has exactly this shape. `payload` is the
function's result already parsed from JSON (raw bytes are parsed here too). Without `invokeLambda`,
a request that reaches an integration answers `500 {"message":"Internal server error"}` with an
`x-emulates-reason` header naming the option; it never fabricates a success.

#### Over HTTP: `emulates serve` and fleets

A served emulator cannot receive a function, so point it at a Lambda emulator's URL instead:
`--lambda-endpoint <url>` on `serve` (or the `EMULATES_LAMBDA_ENDPOINT` environment variable; the
flag wins). Each `AWS_PROXY` integration then calls the Lambda `Invoke` API at that endpoint, with
the integration's function ARN as the name, so the function must exist there.

```sh
npx emulates-lambda serve --port 8928 &
npx emulates-apigateway serve --lambda-endpoint http://127.0.0.1:8928
```

In a fleet config the flag goes in the entry's `options`:

```json
{
  "services": {
    "lambda": { "port": 8928 },
    "apigateway": { "port": 8927, "options": { "lambda-endpoint": "http://127.0.0.1:8928" } }
  }
}
```

In code, `httpLambdaInvoker(endpoint, { namespace?, fetch? })` builds the same callback:
`POST {endpoint}/2015-03-31/functions/{functionName}/invocations` with the event as JSON and
`X-Amz-Invocation-Type`. The payload comes back parsed (`undefined` when empty) and
`X-Amz-Function-Error` as `functionError` (a 502 here). A refused invocation, such as an unknown
function, rejects with an `Error` whose `name` is the AWS error code (a 500 here). Invocations go to
the Lambda emulator's default namespace unless `namespace` is passed (sent as
`x-emulates-namespace`); the served flag does not pass one.

```ts
import { createRuntime, httpLambdaInvoker } from "emulates/apigateway"

const runtime = createRuntime({
  invokeLambda: httpLambdaInvoker("http://127.0.0.1:8928", { namespace: "worker-1" }),
})
```

## What is modelled

Management plane (REST JSON, `apigateway.<region>.amazonaws.com`). Errors carry
`x-amzn-errortype` and a `message`, so the SDK raises its modelled exceptions.

| Operation | Route | Behaviour |
| --- | --- | --- |
| CreateRestApi | `POST /restapis` | 201. 10-char lowercase id, a root resource (`/`), `apiKeySource` `HEADER`, `endpointConfiguration.types` `["EDGE"]`, `binaryMediaTypes`, tags. No `name` → 400 `BadRequestException`. `cloneFrom` → 400 (not modelled). |
| GetRestApi / GetRestApis | `GET /restapis[/{id}]` | Unknown id → 404 `NotFoundException` `Invalid API identifier specified <account>:<id>`. Lists page with `limit` (default 25, 1–500) and an opaque `position`, as `item`. |
| GetResources / GetResource | `GET /restapis/{id}/resources[/{resourceId}]` | Creation order. `resourceMethods` lists method names with empty objects unless `embed=methods`. |
| CreateResource | `POST /restapis/{id}/resources/{parentId}` | 201. `pathPart` is a literal (`a-zA-Z0-9._:-`), `{name}` or greedy `{name+}`; anything else → 400. Same name under one parent → 409 `ConflictException`. A second variable sibling → 400. A child of a greedy resource → 400. Unknown parent → 404. |
| PutMethod / GetMethod | `PUT\|GET …/methods/{httpMethod}` | 201. `GET POST PUT PATCH DELETE HEAD OPTIONS ANY`. `authorizationType` required and only `NONE` is modelled (others → 400 naming the gap). `apiKeyRequired`, `requestParameters`, `operationName` stored. Existing method → 409 `Method already exists for this resource`. |
| PutIntegration / GetIntegration | `PUT\|GET …/methods/{httpMethod}/integration` | 201. Only `type: AWS_PROXY` with a Lambda uri `arn:aws:apigateway:<region>:lambda:path/2015-03-31/functions/<function arn>/invocations`; other types → 400 naming the gap. Defaults `timeoutInMillis` 29000 (50–29000), `passthroughBehavior` `WHEN_NO_MATCH`, `cacheNamespace` = resource id. Missing method → 404. Replaces an existing integration. |
| CreateDeployment | `POST /restapis/{id}/deployments` | 201 `{ id, description, createdDate }`. Freezes the API's resources, methods and `binaryMediaTypes`; a stage serves its deployment's snapshot until it is pointed at a newer one. No methods → 400 `The REST API doesn't contain any methods`; a method without integration → 400 `No integration defined for method`. `stageName` creates or repoints that stage (with `variables`, `stageDescription`). |
| CreateStage / GetStage | `POST /restapis/{id}/stages`, `GET …/stages/{name}` | 201. Unknown deployment → 404; existing stage → 409 `Stage already exists`. |
| CreateApiKey | `POST /apikeys` | 201 with the value. Generated value is 40 alphanumerics; a given value under 20 chars → 400; a duplicate value → 409. `enabled` defaults to `false`. `stageKeys` are stored but do not grant access (usage plans do). |
| GetApiKey / GetApiKeys | `GET /apikeys[/{id}]` | The value only with `includeValue` / `includeValues=true`. `nameQuery` is a name prefix. Unknown id → 404. |
| CreateUsagePlan | `POST /usageplans` | 201. Every `apiStages` entry must name an existing stage (→ 400 otherwise). `throttle` and `quota` are stored, not enforced. |
| CreateUsagePlanKey | `POST /usageplans/{planId}/keys` | 201 `{ id, type: "API_KEY", name, value }`. Unknown plan or key → 404; the key already on the plan → 409. |

Every other API Gateway operation (updates, deletes, authorizers, models, domain names, …) answers
400 `UnknownOperationException`; [SUPPORT.md](SUPPORT.md) lists them.

Data plane, at `{emulator}/restapis/{restApiId}/{stage}/_user_request_/{path}` (the LocalStack
URL form; select a namespace with `x-emulates-namespace`, which is not forwarded to the function):

- **Routing.** At each path level a literal resource beats `{param}`, which beats `{proxy+}`; a
  more specific branch that cannot match the rest of the path falls back. `{proxy+}` needs at least
  one segment. The matched resource's method is used, else its `ANY`. No matching resource or
  method → 403 `{"message":"Missing Authentication Token"}` (`x-amzn-errortype:
  MissingAuthenticationTokenException`).
- **API keys.** On an `apiKeyRequired` method, `x-api-key` must be an enabled key attached to a
  usage plan that lists this API and stage; otherwise 403 `{"message":"Forbidden"}`.
- **Proxy event** (payload format 1.0): `resource`, `path`, `httpMethod`, `headers`,
  `multiValueHeaders`, `queryStringParameters` (last value of a repeated key),
  `multiValueQueryStringParameters` (all values), `pathParameters`, `stageVariables`,
  `requestContext` (`accountId`, `apiId`, `resourceId`, `resourcePath`, `httpMethod`, `stage`,
  `requestId`, `extendedRequestId`, `requestTime`, `requestTimeEpoch` from the shared clock,
  `path` `/{stage}/…`, `protocol`, `domainName`, `domainPrefix`, `identity` with `sourceIp` from
  `x-forwarded-for` or `127.0.0.1`, `userAgent`, `apiKey`, `apiKeyId`, other fields `null`),
  `body` and `isBase64Encoded`. Absent maps and bodies are `null`. A body whose `content-type`
  matches one of the deployed `binaryMediaTypes` (`*/*`, `type/*` or exact) is base64 encoded.
- **Proxy result.** `statusCode` (integer, or a numeric string), `headers`, `multiValueHeaders`
  (wins for a name in both), `body` (string) and `isBase64Encoded` (body decoded to bytes) map to
  the response; `content-type` defaults to `application/json`.
- **Failures.** A result that is not a JSON object, lacks a valid `statusCode`, has a non-string
  `body`, non-string headers or invalid base64, or a `functionError` from the invoker → 502
  `{"message":"Internal server error"}`. An invoker that rejects (unknown function, Lambda
  refusing the call) or answers a non-2xx Invoke status → 500 `{"message":"Internal server
  error"}`. Every gateway-generated error carries an `x-emulates-reason` header saying why.
- **Timeout.** The integration's `timeoutInMillis` (default 29 s) is measured on the shared clock.
  The deadline is fixed before the invoker runs; the clock is re-read every 10 wall ms while the
  call is pending, and an answer arriving after the deadline also counts. Past it the request
  answers 504 `{"message":"Endpoint request timed out"}`. In tests, advance the runtime clock past
  the deadline (from inside the fake function or while the call is pending) instead of waiting.

### Best guesses (best guess, not oracle-verified)

No live AWS or LocalStack run backs this package yet; these choices follow the public docs where
they speak and are otherwise educated guesses:

- An unknown REST API id or stage on the data plane answers 403 `{"message":"Forbidden"}` (on AWS
  an unknown API is a DNS failure).
- When the matched resource lacks the method, the emulator does not fall back to a sibling
  `{proxy+}`; it answers 403 Missing Authentication Token.
- Error messages for missing required fields use the Coral `1 validation error detected: Value null
  at '…'` form; the messages for invalid usage-plan stages, invalid key types, unknown deployments
  and duplicate usage-plan keys are guesses.
- 500 (not 502) for an invoker rejection, a non-2xx Invoke status or a missing invoker, mirroring
  API Gateway's configuration-error responses.
- A string `payload` (a function that returned `JSON.stringify(result)`) is malformed → 502.
- `identity.apiKey`/`apiKeyId` are filled only on `apiKeyRequired` methods.
- `binaryMediaTypes` take effect at deployment; a base64 result body is always decoded, whatever
  the request's `Accept` header.
- Ids are deterministic per namespace: 10-char API and key ids, 10-char root resource ids, 6-char
  resource, deployment and usage plan ids.

### Deliberately not modelled

Authorizers (Lambda, Cognito, IAM / SigV4 checks on the data plane), VTL mapping templates and
non-proxy integrations (`AWS`, `HTTP`, `HTTP_PROXY`, `MOCK`, VPC links), request validators and
models, method/integration responses, gateway response customization, usage-plan throttling and
quotas, stage caching, canaries, custom domain names and base path mappings, `execute-api` host
routing, CORS handling, resource policies, `Event` invocation, HTTP APIs and WebSocket APIs (API
Gateway v2), and every management operation not in the table above.

Header names reach the function lower-cased (the Fetch API normalizes them), and repeated request
headers arrive as one comma-joined value; AWS keeps the client's casing and splits repeats in
`multiValueHeaders`.

## Install

```sh
bun add emulates
```

## API

- `ApigatewayAPI(options?)`: low-level AWS transport instance with `fetch`, `reset`, `operate(operation, input)` and `registerApi(spec)`.
- `InvokeLambda`, `RestApiSpec`, `RegisteredApi` and the stored record types.
- `matchRoute(resources, method, path)`: the data-plane route matcher.
- `httpLambdaInvoker(endpoint, options?)`: an `invokeLambda` that calls the Lambda `Invoke` API over HTTP (`options.namespace`, `options.fetch`); what `serve --lambda-endpoint` / `EMULATES_LAMBDA_ENDPOINT` uses.
- `INTEGRATION_TIMEOUT_MS` (29000): the default integration timeout before a 504; `TIMEOUT_POLL_MS` (10): how often a pending integration re-checks the shared clock; `USER_REQUEST` (`"_user_request_"`): the data-plane path segment.

- `createRuntime(options?)`: in-process Fetch API and shared state controls.
- `createServer(options?)` from the `/server` entry: HTTP listener with `url`, `runtime`, and `close()`.
- `document`, `operationIds`, and `supportedOperationIds`: generated transport contract metadata.
