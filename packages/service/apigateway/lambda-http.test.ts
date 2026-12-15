import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { createRuntime, httpLambdaInvoker } from "./src/index.js"
import { serveTarget } from "./src/server.js"

const FN = (name: string) => `arn:aws:lambda:us-east-1:000000000000:function:${name}`

type Received = { path: string; headers: Headers; body: unknown }

/**
 * A stand-in for the Lambda emulator's HTTP surface, answering the way
 * `packages/service/lambda` does on the wire: 200 with `X-Amz-Function-Error` for a function
 * error, and `x-amzn-errortype` plus `{"Type":"User","message"}` for a refused invocation.
 */
const received: Received[] = []
const lambda = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url)
    const match = /^\/2015-03-31\/functions\/([^/]+)\/invocations$/.exec(url.pathname)
    if (request.method !== "POST" || !match) return new Response("not found", { status: 404 })
    const raw = await request.text()
    const event = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    received.push({ path: url.pathname, headers: request.headers, body: event })
    const name = (decodeURIComponent(match[1] ?? "").split(":")[6] ?? "") as string
    const ids = { "content-type": "application/json", "x-amzn-requestid": "req-1" }
    if (name === "orders") {
      const id = (event.pathParameters as Record<string, string> | undefined)?.id
      return Response.json(
        { statusCode: 201, headers: { "x-order": "yes" }, body: JSON.stringify({ id }) },
        { headers: { ...ids, "x-amz-executed-version": "$LATEST" } },
      )
    }
    if (name === "boom")
      return Response.json(
        { errorType: "Error", errorMessage: "kaboom", trace: [] },
        { headers: { ...ids, "x-amz-function-error": "Unhandled" } },
      )
    if (name === "empty") return new Response(null, { status: 200, headers: ids })
    if (name === "throttled")
      return Response.json(
        { __type: "com.amazonaws.lambda#TooManyRequestsException", message: "Rate exceeded" },
        { status: 429, headers: ids },
      )
    return Response.json(
      { Type: "User", message: `Function not found: ${FN(name)}` },
      { status: 404, headers: { ...ids, "x-amzn-errortype": "ResourceNotFoundException" } },
    )
  },
})
const endpoint = `http://127.0.0.1:${lambda.port}`

afterAll(() => lambda.stop(true))
afterEach(() => {
  received.length = 0
})

const routes = [
  { method: "GET", path: "/orders/{id}", functionArn: FN("orders") },
  { method: "GET", path: "/boom", functionArn: FN("boom") },
  { method: "GET", path: "/missing", functionArn: FN("missing") },
]

describe("httpLambdaInvoker", () => {
  test("POSTs the event to the Invoke path for the function ARN and parses the result", async () => {
    const invoke = httpLambdaInvoker(`${endpoint}/`)
    const result = await invoke({
      functionName: FN("orders"),
      payload: { pathParameters: { id: "7" } },
    })
    expect(result).toEqual({
      statusCode: 200,
      payload: {
        statusCode: 201,
        headers: { "x-order": "yes" },
        body: JSON.stringify({ id: "7" }),
      },
    })
    expect(received).toHaveLength(1)
    const [call] = received
    expect(call?.path).toBe(`/2015-03-31/functions/${encodeURIComponent(FN("orders"))}/invocations`)
    expect(call?.headers.get("x-amz-invocation-type")).toBe("RequestResponse")
    expect(call?.headers.get("content-type")).toBe("application/json")
    expect(call?.headers.has("x-emulates-namespace")).toBe(false)
    expect(call?.body).toEqual({ pathParameters: { id: "7" } })
  })

  test("sends the invocation type and namespace when given", async () => {
    const invoke = httpLambdaInvoker(endpoint, { namespace: "worker-3" })
    await invoke({ functionName: FN("orders"), payload: {}, invocationType: "Event" })
    expect(received[0]?.headers.get("x-amz-invocation-type")).toBe("Event")
    expect(received[0]?.headers.get("x-emulates-namespace")).toBe("worker-3")
  })

  test("reports X-Amz-Function-Error and an empty payload as undefined", async () => {
    const invoke = httpLambdaInvoker(endpoint)
    const failed = await invoke({ functionName: FN("boom"), payload: {} })
    expect(failed.statusCode).toBe(200)
    expect(failed.functionError).toBe("Unhandled")
    expect(failed.payload).toEqual({ errorType: "Error", errorMessage: "kaboom", trace: [] })
    const empty = await invoke({ functionName: FN("empty"), payload: {} })
    expect(empty).toEqual({ statusCode: 200, payload: undefined })
  })

  test("rejects a refused invocation with the AWS error code as the error name", async () => {
    const invoke = httpLambdaInvoker(endpoint)
    const missing = await invoke({ functionName: FN("missing"), payload: {} }).catch((e) => e)
    expect(missing).toBeInstanceOf(Error)
    expect(missing.name).toBe("ResourceNotFoundException")
    expect(missing.message).toBe(`Function not found: ${FN("missing")}`)
    const throttled = await invoke({ functionName: FN("throttled"), payload: {} }).catch((e) => e)
    expect(throttled.name).toBe("TooManyRequestsException")
    expect(throttled.message).toBe("Rate exceeded")
  })

  test("goes through the injected fetch", async () => {
    const urls: string[] = []
    const invoke = httpLambdaInvoker("http://lambda.invalid", {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(String(input))
        return fetch(String(input).replace("http://lambda.invalid", endpoint), init)
      }) as typeof fetch,
    })
    expect((await invoke({ functionName: FN("orders"), payload: {} })).statusCode).toBe(200)
    expect(urls).toEqual([
      `http://lambda.invalid/2015-03-31/functions/${encodeURIComponent(FN("orders"))}/invocations`,
    ])
  })
})

describe("API Gateway dispatching AWS_PROXY over HTTP", () => {
  const gateway = () => {
    const runtime = createRuntime({ invokeLambda: httpLambdaInvoker(endpoint) })
    const { invokePath } = runtime.instance().registerApi({ name: "orders", routes })
    return (path: string) =>
      runtime.fetch(new Request(`http://apigateway.local${invokePath}${path}`))
  }

  test("a proxied request answers with the function's response", async () => {
    const response = await gateway()("/orders/7")
    expect(response.status).toBe(201)
    expect(response.headers.get("x-order")).toBe("yes")
    expect(await response.json()).toEqual({ id: "7" })
    expect(received[0]?.body).toMatchObject({ resource: "/orders/{id}" })
  })

  test("a FunctionError answers 502", async () => {
    const response = await gateway()("/boom")
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ message: "Internal server error" })
    expect(response.headers.get("x-emulates-reason")).toContain("Unhandled")
  })

  test("an unknown function answers 500", async () => {
    const response = await gateway()("/missing")
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ message: "Internal server error" })
    expect(response.headers.get("x-emulates-reason")).toContain("ResourceNotFoundException")
  })
})

describe("serveTarget lambda-endpoint", () => {
  const common = { adminKey: undefined, seed: undefined, onLog: undefined }
  const previous = process.env.EMULATES_LAMBDA_ENDPOINT
  afterEach(() => {
    if (previous === undefined) delete process.env.EMULATES_LAMBDA_ENDPOINT
    else process.env.EMULATES_LAMBDA_ENDPOINT = previous
  })

  const call = async (values: Record<string, string | undefined>) => {
    const runtime = await serveTarget.create(values, common)
    const { invokePath } = (
      runtime.instance() as unknown as {
        registerApi(spec: { name: string; routes: typeof routes }): { invokePath: string }
      }
    ).registerApi({ name: "orders", routes })
    return runtime.fetch(new Request(`http://apigateway.local${invokePath}/orders/9`))
  }

  test("declares the --lambda-endpoint flag", () => {
    expect(serveTarget.options?.["lambda-endpoint"]).toMatchObject({
      type: "string",
      value: "<url>",
    })
  })

  test("--lambda-endpoint dispatches to the Lambda endpoint", async () => {
    delete process.env.EMULATES_LAMBDA_ENDPOINT
    const response = await call({ "lambda-endpoint": endpoint })
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ id: "9" })
  })

  test("EMULATES_LAMBDA_ENDPOINT is the fallback, and the flag wins over it", async () => {
    process.env.EMULATES_LAMBDA_ENDPOINT = endpoint
    expect((await call({})).status).toBe(201)
    const flagged = await call({ "lambda-endpoint": "http://127.0.0.1:1" })
    expect(flagged.status).toBe(500)
    expect(received).toHaveLength(1)
  })

  test("without either, a proxied request answers 500 naming invokeLambda", async () => {
    delete process.env.EMULATES_LAMBDA_ENDPOINT
    const response = await call({})
    expect(response.status).toBe(500)
    expect(response.headers.get("x-emulates-reason")).toContain("invokeLambda")
    expect(received).toHaveLength(0)
  })
})
