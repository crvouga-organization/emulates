import { describe, expect, test } from "bun:test"
import { createClock } from "@crvouga/emulates-service"
import { createRuntime, type InvokeLambda, type RuntimeOptions } from "./src/index.js"

// biome-ignore lint/suspicious/noExplicitAny: response bodies and events are arbitrary JSON in tests
type Json = any

const NOW = 1_800_000_000_000
const FN = "arn:aws:lambda:us-east-1:000000000000:function:handler"
const URI = `arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/${FN}/invocations`

type Call = { functionName: string; payload: Record<string, unknown> }

/** A runtime with a recording Lambda that echoes the proxy event back as JSON. */
const setup = (options: RuntimeOptions & { respond?: (call: Call) => unknown } = {}) => {
  const calls: Call[] = []
  const clock = createClock(() => NOW)
  const invokeLambda: InvokeLambda = async (input) => {
    const call = input as Call
    calls.push(call)
    return {
      statusCode: 200,
      payload: options.respond
        ? options.respond(call)
        : { statusCode: 200, body: JSON.stringify({ resource: call.payload.resource }) },
    }
  }
  const runtime = createRuntime({ clock, invokeLambda, ...options })
  const rest = async (method: string, path: string, body?: unknown) => {
    const response = await runtime.fetch(
      new Request(`http://apigateway.local${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
    const text = await response.text()
    return {
      status: response.status,
      headers: response.headers,
      body: (text ? JSON.parse(text) : undefined) as Record<string, Json>,
    }
  }
  const invoke = (path: string, init: RequestInit = {}) =>
    runtime.fetch(new Request(`http://apigateway.local${path}`, init))
  return { runtime, clock, calls, rest, invoke }
}

/** Create an API with the given resource paths (parents first), one method each, and deploy. */
const build = async (
  rest: ReturnType<typeof setup>["rest"],
  routes: Array<{ path: string; method: string; apiKeyRequired?: boolean }>,
  stage = "prod",
) => {
  const api = (await rest("POST", "/restapis", { name: "fixture" })).body
  const ids: Record<string, string> = { "/": api.rootResourceId }
  for (const route of routes) {
    let current = "/"
    for (const part of route.path.split("/").filter(Boolean)) {
      const next = current === "/" ? `/${part}` : `${current}/${part}`
      if (!ids[next])
        ids[next] = (
          await rest("POST", `/restapis/${api.id}/resources/${ids[current]}`, { pathPart: part })
        ).body.id
      current = next
    }
    const methodPath = `/restapis/${api.id}/resources/${ids[current]}/methods/${route.method}`
    await rest("PUT", methodPath, {
      authorizationType: "NONE",
      apiKeyRequired: route.apiKeyRequired === true,
    })
    await rest("PUT", `${methodPath}/integration`, {
      type: "AWS_PROXY",
      httpMethod: "POST",
      uri: URI,
    })
  }
  await rest("POST", `/restapis/${api.id}/deployments`, { stageName: stage })
  return { id: api.id as string, ids, base: `/restapis/${api.id}/${stage}/_user_request_` }
}

describe("management plane", () => {
  test("CreateRestApi answers 201 with an EDGE API, a root resource and HEADER key source", async () => {
    const { rest } = setup()
    const created = await rest("POST", "/restapis", { name: "pets", description: "d" })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({
      name: "pets",
      description: "d",
      apiKeySource: "HEADER",
      endpointConfiguration: { types: ["EDGE"] },
      disableExecuteApiEndpoint: false,
      createdDate: NOW / 1000,
    })
    expect(created.body.id).toMatch(/^[a-z0-9]{10}$/)
    const resources = await rest("GET", `/restapis/${created.body.id}/resources`)
    expect(resources.body.item).toEqual([{ id: created.body.rootResourceId, path: "/" }])
  })

  test("CreateRestApi without a name is a BadRequestException", async () => {
    const { rest } = setup()
    const response = await rest("POST", "/restapis", {})
    expect(response.status).toBe(400)
    expect(response.headers.get("x-amzn-errortype")).toBe("BadRequestException")
  })

  test("GetRestApi reads one API and answers NotFoundException for an unknown id", async () => {
    const { rest } = setup()
    const created = (await rest("POST", "/restapis", { name: "a" })).body
    expect((await rest("GET", `/restapis/${created.id}`)).body).toEqual(created)
    const missing = await rest("GET", "/restapis/nope")
    expect(missing.status).toBe(404)
    expect(missing.headers.get("x-amzn-errortype")).toBe("NotFoundException")
    expect(missing.body.message).toBe("Invalid API identifier specified 000000000000:nope")
  })

  test("GetRestApis pages with limit and position", async () => {
    const { rest } = setup()
    for (const name of ["a", "b", "c"]) await rest("POST", "/restapis", { name })
    const first = await rest("GET", "/restapis?limit=2")
    expect(first.body.item.map((api: { name: string }) => api.name)).toEqual(["a", "b"])
    expect(first.body.position).toBe("2")
    const second = await rest("GET", `/restapis?limit=2&position=${first.body.position}`)
    expect(second.body.item.map((api: { name: string }) => api.name)).toEqual(["c"])
    expect(second.body.position).toBeUndefined()
    expect((await rest("GET", "/restapis?limit=501")).status).toBe(400)
  })

  test("CreateResource nests literal, {param} and {proxy+} path parts under a parent", async () => {
    const { rest } = setup()
    const api = (await rest("POST", "/restapis", { name: "a" })).body
    const pets = await rest("POST", `/restapis/${api.id}/resources/${api.rootResourceId}`, {
      pathPart: "pets",
    })
    expect(pets.status).toBe(201)
    expect(pets.body).toMatchObject({
      parentId: api.rootResourceId,
      pathPart: "pets",
      path: "/pets",
    })
    const id = await rest("POST", `/restapis/${api.id}/resources/${pets.body.id}`, {
      pathPart: "{id}",
    })
    expect(id.body.path).toBe("/pets/{id}")
    const proxy = await rest("POST", `/restapis/${api.id}/resources/${api.rootResourceId}`, {
      pathPart: "{proxy+}",
    })
    expect(proxy.body.path).toBe("/{proxy+}")
    const listed = await rest("GET", `/restapis/${api.id}/resources`)
    expect(listed.body.item.map((resource: { path: string }) => resource.path)).toEqual([
      "/",
      "/pets",
      "/pets/{id}",
      "/{proxy+}",
    ])
    expect((await rest("GET", `/restapis/${api.id}/resources/${id.body.id}`)).body).toEqual(id.body)
  })

  test("CreateResource rejects bad path parts, duplicates, second variables and greedy children", async () => {
    const { rest } = setup()
    const api = (await rest("POST", "/restapis", { name: "a" })).body
    const under = (parent: string, pathPart: string) =>
      rest("POST", `/restapis/${api.id}/resources/${parent}`, { pathPart })
    expect((await under(api.rootResourceId, "a/b")).status).toBe(400)
    await under(api.rootResourceId, "pets")
    const duplicate = await under(api.rootResourceId, "pets")
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.message).toBe(
      "Another resource with the same parent already has this name: pets",
    )
    const proxy = (await under(api.rootResourceId, "{proxy+}")).body
    expect((await under(api.rootResourceId, "{id}")).status).toBe(400)
    expect((await under(proxy.id, "child")).status).toBe(400)
    expect((await under("missing", "x")).status).toBe(404)
  })

  test("PutMethod stores NONE authorization and apiKeyRequired; duplicates conflict", async () => {
    const { rest } = setup()
    const api = (await rest("POST", "/restapis", { name: "a" })).body
    const path = `/restapis/${api.id}/resources/${api.rootResourceId}/methods/GET`
    const put = await rest("PUT", path, { authorizationType: "NONE", apiKeyRequired: true })
    expect(put.status).toBe(201)
    expect(put.body).toEqual({ httpMethod: "GET", authorizationType: "NONE", apiKeyRequired: true })
    expect((await rest("GET", path)).body).toEqual(put.body)
    expect((await rest("PUT", path, { authorizationType: "NONE" })).status).toBe(409)
    const iam = await rest(
      "PUT",
      `/restapis/${api.id}/resources/${api.rootResourceId}/methods/POST`,
      {
        authorizationType: "AWS_IAM",
      },
    )
    expect(iam.status).toBe(400)
    expect(iam.body.message).toContain("not modelled")
    const embedded = await rest("GET", `/restapis/${api.id}/resources?embed=methods`)
    expect(embedded.body.item[0].resourceMethods.GET.apiKeyRequired).toBe(true)
    const plain = await rest("GET", `/restapis/${api.id}/resources`)
    expect(plain.body.item[0].resourceMethods).toEqual({ GET: {} })
  })

  test("PutIntegration accepts AWS_PROXY to a Lambda function and rejects everything else", async () => {
    const { rest } = setup()
    const api = (await rest("POST", "/restapis", { name: "a" })).body
    const method = `/restapis/${api.id}/resources/${api.rootResourceId}/methods/ANY`
    expect(
      (
        await rest("PUT", `${method}/integration`, {
          type: "AWS_PROXY",
          httpMethod: "POST",
          uri: URI,
        })
      ).status,
    ).toBe(404)
    await rest("PUT", method, { authorizationType: "NONE" })
    const put = await rest("PUT", `${method}/integration`, {
      type: "AWS_PROXY",
      httpMethod: "POST",
      uri: URI,
    })
    expect(put.status).toBe(201)
    expect(put.body).toEqual({
      type: "AWS_PROXY",
      httpMethod: "POST",
      uri: URI,
      passthroughBehavior: "WHEN_NO_MATCH",
      timeoutInMillis: 29000,
      cacheNamespace: api.rootResourceId,
      cacheKeyParameters: [],
      connectionType: "INTERNET",
    })
    expect((await rest("GET", `${method}/integration`)).body).toEqual(put.body)
    const mock = await rest("PUT", `${method}/integration`, { type: "MOCK" })
    expect(mock.status).toBe(400)
    const badUri = await rest("PUT", `${method}/integration`, {
      type: "AWS_PROXY",
      httpMethod: "POST",
      uri: "https://example.com",
    })
    expect(badUri.status).toBe(400)
  })

  test("CreateDeployment needs integrated methods and creates the named stage", async () => {
    const { rest } = setup()
    const api = (await rest("POST", "/restapis", { name: "a" })).body
    const empty = await rest("POST", `/restapis/${api.id}/deployments`, { stageName: "prod" })
    expect(empty.status).toBe(400)
    expect(empty.body.message).toBe("The REST API doesn't contain any methods")
    const method = `/restapis/${api.id}/resources/${api.rootResourceId}/methods/GET`
    await rest("PUT", method, { authorizationType: "NONE" })
    const bare = await rest("POST", `/restapis/${api.id}/deployments`, { stageName: "prod" })
    expect(bare.body.message).toBe("No integration defined for method")
    await rest("PUT", `${method}/integration`, { type: "AWS_PROXY", httpMethod: "POST", uri: URI })
    const deployed = await rest("POST", `/restapis/${api.id}/deployments`, {
      stageName: "prod",
      description: "first",
      variables: { color: "blue" },
    })
    expect(deployed.status).toBe(201)
    expect(deployed.body).toEqual({
      id: deployed.body.id,
      description: "first",
      createdDate: NOW / 1000,
    })
    const stage = await rest("GET", `/restapis/${api.id}/stages/prod`)
    expect(stage.body).toMatchObject({
      stageName: "prod",
      deploymentId: deployed.body.id,
      variables: { color: "blue" },
    })
  })

  test("CreateStage points a new stage at a deployment; duplicates and unknown deployments fail", async () => {
    const { rest } = setup()
    const { id } = await build(rest, [{ path: "/", method: "GET" }])
    const deployment = (await rest("POST", `/restapis/${id}/deployments`, {})).body
    const created = await rest("POST", `/restapis/${id}/stages`, {
      stageName: "dev",
      deploymentId: deployment.id,
      variables: { a: "1" },
    })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({
      stageName: "dev",
      deploymentId: deployment.id,
      variables: { a: "1" },
    })
    const again = { stageName: "dev", deploymentId: deployment.id }
    expect((await rest("POST", `/restapis/${id}/stages`, again)).status).toBe(409)
    const unknown = { stageName: "qa", deploymentId: "nope" }
    expect((await rest("POST", `/restapis/${id}/stages`, unknown)).status).toBe(404)
  })

  test("CreateApiKey generates a value, defaults to disabled and hides the value on reads", async () => {
    const { rest } = setup()
    const created = await rest("POST", "/apikeys", { name: "partner" })
    expect(created.status).toBe(201)
    expect(created.body).toMatchObject({ name: "partner", enabled: false, stageKeys: [] })
    expect(created.body.value).toMatch(/^[A-Za-z0-9]{40}$/)
    const read = await rest("GET", `/apikeys/${created.body.id}`)
    expect(read.body.value).toBeUndefined()
    expect((await rest("GET", `/apikeys/${created.body.id}?includeValue=true`)).body.value).toBe(
      created.body.value,
    )
    expect((await rest("GET", "/apikeys/missing")).status).toBe(404)
    expect((await rest("POST", "/apikeys", { value: "short" })).status).toBe(400)
  })

  test("GetApiKeys filters by nameQuery prefix and includes values on request", async () => {
    const { rest } = setup()
    await rest("POST", "/apikeys", { name: "partner-a", value: "a".repeat(20) })
    await rest("POST", "/apikeys", { name: "other", value: "b".repeat(20) })
    const listed = await rest("GET", "/apikeys?nameQuery=partner&includeValues=true")
    expect(
      listed.body.item.map((key: { name: string; value: string }) => [key.name, key.value]),
    ).toEqual([["partner-a", "a".repeat(20)]])
    expect((await rest("GET", "/apikeys")).body.item[0].value).toBeUndefined()
    expect((await rest("POST", "/apikeys", { value: "a".repeat(20) })).status).toBe(409)
  })

  test("CreateUsagePlan validates its API stages", async () => {
    const { rest } = setup()
    const { id } = await build(rest, [{ path: "/", method: "GET" }])
    const plan = await rest("POST", "/usageplans", {
      name: "gold",
      apiStages: [{ apiId: id, stage: "prod" }],
    })
    expect(plan.status).toBe(201)
    expect(plan.body).toMatchObject({ name: "gold", apiStages: [{ apiId: id, stage: "prod" }] })
    expect(plan.body.id).toMatch(/^[a-z0-9]{6}$/)
    const bad = await rest("POST", "/usageplans", {
      name: "x",
      apiStages: [{ apiId: id, stage: "nope" }],
    })
    expect(bad.status).toBe(400)
  })

  test("CreateUsagePlanKey attaches an API key and answers with the key's id, name and value", async () => {
    const { rest } = setup()
    const { id } = await build(rest, [{ path: "/", method: "GET" }])
    const plan = (
      await rest("POST", "/usageplans", { name: "p", apiStages: [{ apiId: id, stage: "prod" }] })
    ).body
    const key = (await rest("POST", "/apikeys", { name: "k", enabled: true })).body
    const linked = await rest("POST", `/usageplans/${plan.id}/keys`, {
      keyId: key.id,
      keyType: "API_KEY",
    })
    expect(linked.status).toBe(201)
    expect(linked.body).toEqual({ id: key.id, type: "API_KEY", name: "k", value: key.value })
    expect(
      (await rest("POST", `/usageplans/${plan.id}/keys`, { keyId: key.id, keyType: "API_KEY" }))
        .status,
    ).toBe(409)
    expect(
      (await rest("POST", "/usageplans/nope/keys", { keyId: key.id, keyType: "API_KEY" })).status,
    ).toBe(404)
    expect(
      (await rest("POST", `/usageplans/${plan.id}/keys`, { keyId: "nope", keyType: "API_KEY" }))
        .status,
    ).toBe(404)
  })

  test("operations outside the modelled set fail explicitly with UnknownOperationException", async () => {
    const { rest } = setup()
    const api = (await rest("POST", "/restapis", { name: "a" })).body
    const deleted = await rest("DELETE", `/restapis/${api.id}`)
    expect(deleted.status).toBe(400)
    expect(deleted.headers.get("x-amzn-errortype")).toBe("UnknownOperationException")
    expect(deleted.body.message).toBe("Unsupported operation DeleteRestApi")
    expect((await rest("GET", "/usageplans")).headers.get("x-amzn-errortype")).toBe(
      "UnknownOperationException",
    )
  })
})

describe("data plane", () => {
  test("routes prefer literal resources, then {param}, then {proxy+}, with ANY as a method fallback", async () => {
    const { rest, invoke, calls } = setup()
    const { base } = await build(rest, [
      { path: "/pets/mine", method: "GET" },
      { path: "/pets/{id}", method: "GET" },
      { path: "/{proxy+}", method: "ANY" },
    ])
    const resource = async (path: string, method = "GET") =>
      (await (await invoke(`${base}${path}`, { method })).json()).resource
    expect(await resource("/pets/mine")).toBe("/pets/mine")
    expect(await resource("/pets/7")).toBe("/pets/{id}")
    expect(calls.at(-1)?.payload.pathParameters).toEqual({ id: "7" })
    expect(await resource("/pets/7/toys/1")).toBe("/{proxy+}")
    expect(calls.at(-1)?.payload.pathParameters).toEqual({ proxy: "pets/7/toys/1" })
    expect(await resource("/anything", "DELETE")).toBe("/{proxy+}")
    expect(calls.at(-1)?.functionName).toBe(FN)
  })

  test("an unknown path or method answers 403 Missing Authentication Token", async () => {
    const { rest, invoke } = setup()
    const { base } = await build(rest, [
      { path: "/pets", method: "GET" },
      { path: "/files/{proxy+}", method: "ANY" },
    ])
    for (const [path, method] of [
      ["/nope", "GET"],
      ["/pets", "POST"],
      ["/files", "GET"],
      ["/", "GET"],
    ] as const) {
      const response = await invoke(`${base}${path}`, { method })
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ message: "Missing Authentication Token" })
      expect(response.headers.get("x-amzn-errortype")).toBe("MissingAuthenticationTokenException")
    }
    const unknownStage = await invoke(base.replace("/prod/", "/qa/"))
    expect(unknownStage.status).toBe(403)
    expect(await unknownStage.json()).toEqual({ message: "Forbidden" })
  })

  test("a stage serves its deployment's snapshot until it is redeployed", async () => {
    const { rest, invoke } = setup()
    const { id, ids, base } = await build(rest, [{ path: "/a", method: "GET" }])
    const method = `/restapis/${id}/resources/${ids["/a"]}/methods/POST`
    await rest("PUT", method, { authorizationType: "NONE" })
    await rest("PUT", `${method}/integration`, { type: "AWS_PROXY", httpMethod: "POST", uri: URI })
    expect((await invoke(`${base}/a`, { method: "POST" })).status).toBe(403)
    await rest("POST", `/restapis/${id}/deployments`, { stageName: "prod" })
    expect((await invoke(`${base}/a`, { method: "POST" })).status).toBe(200)
  })

  test("apiKeyRequired accepts only enabled keys on a usage plan for the API stage", async () => {
    const { rest, invoke, calls } = setup()
    const { id, base } = await build(rest, [
      { path: "/secure", method: "GET", apiKeyRequired: true },
    ])
    await build(rest, [{ path: "/", method: "GET" }], "other")
    const plan = (
      await rest("POST", "/usageplans", { name: "p", apiStages: [{ apiId: id, stage: "prod" }] })
    ).body
    const good = (
      await rest("POST", "/apikeys", { name: "good", enabled: true, value: "g".repeat(20) })
    ).body
    const disabled = (await rest("POST", "/apikeys", { value: "d".repeat(20) })).body
    await rest("POST", "/apikeys", { enabled: true, value: "u".repeat(20) })
    for (const key of [good, disabled])
      await rest("POST", `/usageplans/${plan.id}/keys`, { keyId: key.id, keyType: "API_KEY" })
    const call = (key?: string) =>
      invoke(`${base}/secure`, key ? { headers: { "x-api-key": key } } : {})
    for (const key of [undefined, "wrong-key-value-123456", "d".repeat(20), "u".repeat(20)]) {
      const response = await call(key)
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ message: "Forbidden" })
    }
    expect(calls).toHaveLength(0)
    expect((await call("g".repeat(20))).status).toBe(200)
    const identity = (calls[0] as Call).payload.requestContext as Json
    expect(identity.identity).toMatchObject({ apiKey: "g".repeat(20), apiKeyId: good.id })
  })

  test("the proxy event carries the request, path parameters, stage variables and context", async () => {
    const { rest, invoke, calls, runtime } = setup()
    const api = runtime.instance().registerApi({
      name: "events",
      stage: "live",
      stageVariables: { env: "test" },
      routes: [{ method: "POST", path: "/orders/{id}", functionArn: FN }],
    })
    void rest
    const response = await invoke(`${api.invokePath}/orders/42?tag=a&tag=b&one=1`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "fixture-agent",
        "x-forwarded-for": "203.0.113.9, 10.0.0.1",
      },
      body: '{"qty":2}',
    })
    expect(response.status).toBe(200)
    const event = calls[0]?.payload as Record<string, Json>
    expect(event).toMatchObject({
      resource: "/orders/{id}",
      path: "/orders/42",
      httpMethod: "POST",
      queryStringParameters: { tag: "b", one: "1" },
      multiValueQueryStringParameters: { tag: ["a", "b"], one: ["1"] },
      pathParameters: { id: "42" },
      stageVariables: { env: "test" },
      body: '{"qty":2}',
      isBase64Encoded: false,
    })
    expect(event.headers["content-type"]).toBe("application/json")
    expect(event.multiValueHeaders["user-agent"]).toEqual(["fixture-agent"])
    expect(event.requestContext).toMatchObject({
      accountId: "000000000000",
      apiId: api.restApiId,
      resourceId: api.resources["/orders/{id}"],
      resourcePath: "/orders/{id}",
      httpMethod: "POST",
      stage: "live",
      path: "/live/orders/42",
      protocol: "HTTP/1.1",
      domainName: `${api.restApiId}.execute-api.us-east-1.amazonaws.com`,
      requestTimeEpoch: NOW,
      requestTime: "15/Jan/2027:08:00:00 +0000",
      identity: {
        sourceIp: "203.0.113.9",
        userAgent: "fixture-agent",
        apiKey: null,
        apiKeyId: null,
      },
    })
    expect(event.requestContext.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(typeof event.requestContext.extendedRequestId).toBe("string")
    const get = runtime.instance().registerApi({
      name: "nulls",
      routes: [{ method: "GET", path: "/", functionArn: FN }],
    })
    await invoke(`${get.invokePath}`)
    expect(calls[1]?.payload).toMatchObject({
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      pathParameters: null,
      stageVariables: null,
      body: null,
      isBase64Encoded: false,
    })
  })

  test("bodies whose content-type is a binary media type arrive base64 encoded", async () => {
    const { invoke, calls, runtime } = setup()
    const api = runtime.instance().registerApi({
      name: "bin",
      binaryMediaTypes: ["image/*"],
      routes: [{ method: "POST", path: "/upload", functionArn: FN }],
    })
    const bytes = new Uint8Array([0, 255, 1, 128])
    await invoke(`${api.invokePath}/upload`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: bytes,
    })
    expect(calls[0]?.payload).toMatchObject({ body: "AP8BgA==", isBase64Encoded: true })
    await invoke(`${api.invokePath}/upload`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hi",
    })
    expect(calls[1]?.payload).toMatchObject({ body: "hi", isBase64Encoded: false })
  })

  test("the proxy result maps to status, merged headers and a (base64-decoded) body", async () => {
    let result: unknown
    const { invoke, runtime } = setup({ respond: () => result })
    const api = runtime.instance().registerApi({
      name: "out",
      routes: [{ method: "GET", path: "/", functionArn: FN }],
    })
    result = {
      statusCode: 201,
      headers: { "x-single": "s", "x-both": "from-headers" },
      multiValueHeaders: { "x-both": ["m1", "m2"], "set-cookie": ["a=1", "b=2"] },
      body: "created",
    }
    const response = await invoke(api.invokePath)
    expect(response.status).toBe(201)
    expect(await response.text()).toBe("created")
    expect(response.headers.get("x-single")).toBe("s")
    expect(response.headers.get("x-both")).toBe("m1, m2")
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"])
    expect(response.headers.get("content-type")).toBe("application/json")
    result = {
      statusCode: 200,
      isBase64Encoded: true,
      body: "AP8BgA==",
      headers: { "content-type": "image/png" },
    }
    const binary = await invoke(api.invokePath)
    expect(new Uint8Array(await binary.arrayBuffer())).toEqual(new Uint8Array([0, 255, 1, 128]))
    expect(binary.headers.get("content-type")).toBe("image/png")
    result = new TextEncoder().encode(JSON.stringify({ statusCode: 204 }))
    expect((await invoke(api.invokePath)).status).toBe(204)
  })

  test("a malformed proxy result or a FunctionError answers 502 Internal server error", async () => {
    let result: { statusCode: number; payload: unknown; functionError?: string } = {
      statusCode: 200,
      payload: null,
    }
    const { invoke, runtime } = setup({
      invokeLambda: async () => result,
    })
    const api = runtime.instance().registerApi({
      name: "bad",
      routes: [{ method: "GET", path: "/", functionArn: FN }],
    })
    for (const payload of [
      "not json",
      JSON.stringify({ statusCode: 200, body: "a function returned a JSON string" }),
      new TextEncoder().encode("{"),
      [1, 2],
      42,
      {},
      { statusCode: "abc" },
      { statusCode: 200, body: { nested: true } },
      { statusCode: 200, headers: { a: { b: 1 } } },
    ]) {
      result = { statusCode: 200, payload }
      const response = await invoke(api.invokePath)
      expect(response.status).toBe(502)
      expect(await response.json()).toEqual({ message: "Internal server error" })
    }
    result = { statusCode: 200, payload: { errorMessage: "boom" }, functionError: "Unhandled" }
    const failed = await invoke(api.invokePath)
    expect(failed.status).toBe(502)
    expect(await failed.json()).toEqual({ message: "Internal server error" })
    expect(failed.headers.get("x-emulates-reason")).toContain("Unhandled")
  })

  test("without an injected invokeLambda the integration answers 500 and says why", async () => {
    const runtime = createRuntime({ clock: createClock(() => NOW) })
    const api = runtime.instance().registerApi({
      name: "none",
      routes: [{ method: "GET", path: "/", functionArn: FN }],
    })
    const response = await runtime.fetch(new Request(`http://apigateway.local${api.invokePath}`))
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ message: "Internal server error" })
    expect(response.headers.get("x-emulates-reason")).toContain("invokeLambda")
  })

  test("a failing invoker (for example an unknown function) answers 500", async () => {
    const { invoke, runtime } = setup({
      invokeLambda: async () => {
        throw new Error("ResourceNotFoundException: Function not found")
      },
    })
    const api = runtime.instance().registerApi({
      name: "missing",
      routes: [{ method: "GET", path: "/", functionArn: FN }],
    })
    const response = await invoke(api.invokePath)
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ message: "Internal server error" })
  })

  test("an integration running past 29 s on the shared clock answers 504", async () => {
    const clock = createClock(() => NOW)
    let mode: "slow" | "fast" | "hang" = "slow"
    const runtime = createRuntime({
      clock,
      invokeLambda: async () => {
        if (mode === "slow") clock.advance(29_000)
        if (mode === "fast") clock.advance(28_999)
        if (mode === "hang") await new Promise(() => {})
        return { statusCode: 200, payload: { statusCode: 200, body: "ok" } }
      },
    })
    const api = runtime.instance().registerApi({
      name: "slow",
      routes: [{ method: "GET", path: "/", functionArn: FN }],
    })
    const call = () => runtime.fetch(new Request(`http://apigateway.local${api.invokePath}`))
    const slow = await call()
    expect(slow.status).toBe(504)
    expect(await slow.json()).toEqual({ message: "Endpoint request timed out" })
    mode = "fast"
    expect((await call()).status).toBe(200)
    mode = "hang"
    const pending = call()
    await Bun.sleep(30)
    clock.advance(29_000)
    expect((await pending).status).toBe(504)
  })

  test("POST /__admin/rest-apis registers an API, its routes and keys in one call, per namespace", async () => {
    const { runtime, invoke, calls } = setup()
    const registered = await runtime.fetch(
      new Request("http://apigateway.local/__admin/rest-apis", {
        method: "POST",
        headers: { "content-type": "application/json", "x-emulates-namespace": "worker-1" },
        body: JSON.stringify({
          name: "admin",
          stage: "v1",
          routes: [{ method: "GET", path: "/items/{id}", functionArn: FN, apiKeyRequired: true }],
          apiKeys: [{ name: "client", value: "k".repeat(24) }],
        }),
      }),
    )
    expect(registered.status).toBe(201)
    const api = await registered.json()
    expect(api).toMatchObject({
      stage: "v1",
      invokePath: `/restapis/${api.restApiId}/v1/_user_request_`,
      apiKeys: [{ name: "client", value: "k".repeat(24) }],
    })
    const ok = await invoke(`${api.invokePath}/items/1`, {
      headers: { "x-api-key": "k".repeat(24), "x-emulates-namespace": "worker-1" },
    })
    expect(ok.status).toBe(200)
    expect(calls[0]?.payload.headers).not.toHaveProperty("x-emulates-namespace")
    const elsewhere = await invoke(`${api.invokePath}/items/1`, {
      headers: { "x-api-key": "k".repeat(24) },
    })
    expect(elsewhere.status).toBe(403)
    const listed = await runtime.fetch(
      new Request("http://apigateway.local/__admin/rest-apis?namespace=worker-1"),
    )
    expect((await listed.json()).restApis[0].stages[0].invokePath).toBe(api.invokePath)
    const invalid = await runtime.fetch(
      new Request("http://apigateway.local/__admin/rest-apis", { method: "POST", body: "{}" }),
    )
    expect(invalid.status).toBe(400)
  })
})
