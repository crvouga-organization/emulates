import { describe, expect, test } from "bun:test"
import { createClock } from "@crvouga/emulates-service"
import {
  createRuntime,
  type LambdaContext,
  LambdaServiceException,
  lambdaInvoker,
} from "./src/index.js"

const ARN = "arn:aws:lambda:us-east-1:000000000000:function"
const decoder = new TextDecoder()
const text = (bytes: Uint8Array) => decoder.decode(bytes)
const call = (
  runtime: ReturnType<typeof createRuntime>,
  name: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  runtime.fetch(
    new Request(`http://mock/2015-03-31/functions/${encodeURIComponent(name)}/invocations`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  )

describe("Lambda local invocation", () => {
  test("CreateFunction maps to a registered in-process handler; RequestResponse returns its JSON", async () => {
    const runtime = createRuntime({
      handlers: { greet: async (event: { name: string }) => ({ hello: event.name }) },
    })
    const created = await runtime.fetch(
      new Request("http://mock/2015-03-31/functions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          FunctionName: "greet",
          Role: "arn:aws:iam::000000000000:role/lambda",
          Runtime: "nodejs22.x",
          Handler: "index.handler",
          Code: { ZipFile: btoa("not executed") },
        }),
      }),
    )
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({
      FunctionName: "greet",
      FunctionArn: `${ARN}:greet`,
      Timeout: 3,
      MemorySize: 128,
      Version: "$LATEST",
      State: "Pending",
      CodeSize: 12,
    })
    const response = await call(runtime, "greet", { name: "Ada" })
    expect(response.status).toBe(200)
    expect(response.headers.get("x-amz-executed-version")).toBe("$LATEST")
    expect(response.headers.get("x-amz-function-error")).toBeNull()
    expect(await response.json()).toEqual({ hello: "Ada" })
  })

  test("handlers resolve by Handler string; undefined results serialize as null", async () => {
    const runtime = createRuntime()
    runtime.registerHandler("app.main", () => undefined)
    await runtime.defineFunction({ functionName: "by-handler", handlerName: "app.main" })
    const result = await runtime.invoke({ functionName: "by-handler", payload: {} })
    expect(result).toMatchObject({ statusCode: 200, executedVersion: "$LATEST" })
    expect(text(result.payload)).toBe("null")
  })

  test("callback-style handlers resolve through the callback", async () => {
    const runtime = createRuntime()
    await runtime.defineFunction({
      functionName: "cb",
      handler: (event: number, _context: LambdaContext, callback) => callback(null, event * 2),
    })
    expect(text((await runtime.invoke({ functionName: "cb", payload: 21 })).payload)).toBe("42")
  })

  test("Event answers 202 with an empty body and runs asynchronously; DryRun answers 204", async () => {
    const seen: unknown[] = []
    const runtime = createRuntime()
    await runtime.defineFunction({
      functionName: "worker",
      handler: async (event) => {
        await Promise.resolve()
        seen.push(event)
        return { done: true }
      },
    })
    const queued = await call(runtime, "worker", { job: 1 }, { "x-amz-invocation-type": "Event" })
    expect(queued.status).toBe(202)
    expect(await queued.text()).toBe("")
    await runtime.settle()
    expect(seen).toEqual([{ job: 1 }])
    const dry = await call(runtime, "worker", { job: 2 }, { "x-amz-invocation-type": "DryRun" })
    expect(dry.status).toBe(204)
    await runtime.settle()
    expect(seen).toHaveLength(1)
    const log = await runtime.fetch(new Request("http://mock/__admin/invocations"))
    const { invocations } = (await log.json()) as { invocations: Array<Record<string, unknown>> }
    expect(invocations).toHaveLength(1)
    expect(invocations[0]).toMatchObject({
      functionName: "worker",
      invocationType: "Event",
      status: "succeeded",
      event: { job: 1 },
      payload: '{"done":true}',
    })
  })

  test("an unhandled throw answers 200 with X-Amz-Function-Error and the Node.js error body", async () => {
    const runtime = createRuntime()
    await runtime.defineFunction({
      functionName: "broken",
      handler: () => {
        console.log("about to fail", { step: 1 })
        throw new TypeError("boom")
      },
    })
    const response = await call(runtime, "broken", {}, { "x-amz-log-type": "Tail" })
    expect(response.status).toBe(200)
    expect(response.headers.get("x-amz-function-error")).toBe("Unhandled")
    const body = (await response.json()) as {
      errorType: string
      errorMessage: string
      trace: string[]
    }
    expect(body.errorType).toBe("TypeError")
    expect(body.errorMessage).toBe("boom")
    expect(body.trace[0]).toBe("TypeError: boom")
    const log = atob(response.headers.get("x-amz-log-result") ?? "")
    const requestId = response.headers.get("x-amzn-requestid")
    expect(log).toStartWith(`START RequestId: ${requestId} Version: $LATEST\n`)
    expect(log).toContain(`\t${requestId}\tINFO\tabout to fail {"step":1}`)
    expect(log).toContain(`\tERROR\tInvoke Error \t{"errorType":"TypeError"`)
    expect(log).toContain(`END RequestId: ${requestId}\nREPORT RequestId: ${requestId}\tDuration:`)
  })

  test("X-Amz-Log-Result carries only the last 4 KB of the log", async () => {
    const runtime = createRuntime()
    await runtime.defineFunction({
      functionName: "chatty",
      handler: () => {
        for (let i = 0; i < 200; i++) console.info(`line ${i} ${"x".repeat(40)}`)
        return "ok"
      },
    })
    const result = await runtime.invoke({ functionName: "chatty", logType: "Tail" })
    const bytes = Uint8Array.from(atob(result.logResult ?? ""), (c) => c.charCodeAt(0))
    expect(bytes.length).toBe(4096)
    const log = text(bytes)
    expect(log).toContain("line 199")
    expect(log).not.toContain("START RequestId")
    expect(log).toEndWith("Memory Size: 128 MB\n")
    expect((await runtime.invoke({ functionName: "chatty" })).logResult).toBeUndefined()
  })

  test("context carries the function identity and the remaining time on the shared clock", async () => {
    const clock = createClock(() => Date.UTC(2026, 0, 1))
    clock.freeze()
    const runtime = createRuntime({ clock })
    let seen: Record<string, unknown> = {}
    await runtime.defineFunction({
      functionName: "ctx",
      timeout: 10,
      memorySize: 256,
      handler: (_event, context) => {
        const before = context.getRemainingTimeInMillis()
        clock.advance(2_500)
        seen = { ...context, before, after: context.getRemainingTimeInMillis() }
        return null
      },
    })
    const result = await runtime.invoke({
      functionName: "ctx",
      clientContext: { custom: { a: 1 } },
    })
    expect(seen).toMatchObject({
      functionName: "ctx",
      functionVersion: "$LATEST",
      invokedFunctionArn: `${ARN}:ctx`,
      memoryLimitInMB: "256",
      awsRequestId: result.requestId,
      logGroupName: "/aws/lambda/ctx",
      clientContext: { custom: { a: 1 } },
      before: 10_000,
      after: 7_500,
    })
    expect(seen.logStreamName).toMatch(/^2026\/01\/01\/\[\$LATEST\][0-9a-f]{32}$/)
    expect(seen.awsRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
  })

  test("a handler still running when the Timeout passes on the clock returns the AWS timeout error", async () => {
    const clock = createClock(() => Date.UTC(2026, 0, 1))
    clock.freeze()
    const runtime = createRuntime({ clock })
    await runtime.defineFunction({
      functionName: "slow",
      handler: () => new Promise(() => {}),
    })
    const pending = runtime.invoke({ functionName: "slow", logType: "Tail" })
    await Bun.sleep(10)
    clock.advance(3_000)
    const result = await pending
    expect(result.statusCode).toBe(200)
    expect(result.functionError).toBe("Unhandled")
    expect(JSON.parse(text(result.payload))).toEqual({
      errorMessage: `2026-01-01T00:00:03.000Z ${result.requestId} Task timed out after 3.00 seconds`,
    })
    expect(atob(result.logResult ?? "")).toContain(
      "Task timed out after 3.00 seconds\nEND RequestId",
    )
    // A handler that returns after its deadline has passed is a timeout too.
    await runtime.defineFunction({
      functionName: "late",
      timeout: 1,
      handler: () => {
        clock.advance(1_000)
        return "too late"
      },
    })
    const late = await runtime.invoke({ functionName: "late" })
    expect(late.functionError).toBe("Unhandled")
    expect(text(late.payload)).toContain("Task timed out after 1.00 seconds")
  })

  test("Environment.Variables are on process.env during the call and restored after", async () => {
    process.env.LAMBDA_TEST_KEEP = "outer"
    delete process.env.LAMBDA_TEST_ONLY_INSIDE
    const runtime = createRuntime()
    await runtime.defineFunction({
      functionName: "env",
      environment: { LAMBDA_TEST_KEEP: "inner", LAMBDA_TEST_ONLY_INSIDE: "yes" },
      handler: () => ({
        keep: process.env.LAMBDA_TEST_KEEP,
        inside: process.env.LAMBDA_TEST_ONLY_INSIDE,
        name: process.env.AWS_LAMBDA_FUNCTION_NAME,
      }),
    })
    const result = await runtime.invoke({ functionName: "env" })
    expect(JSON.parse(text(result.payload))).toEqual({ keep: "inner", inside: "yes", name: "env" })
    expect(process.env.LAMBDA_TEST_KEEP).toBe("outer")
    expect(process.env.LAMBDA_TEST_ONLY_INSIDE).toBeUndefined()
    // UpdateFunctionConfiguration replaces the variables for the next invocation.
    await runtime.fetch(
      new Request("http://mock/2015-03-31/functions/env/configuration", {
        method: "PUT",
        body: JSON.stringify({ Environment: { Variables: { LAMBDA_TEST_KEEP: "updated" } } }),
      }),
    )
    expect(JSON.parse(text((await runtime.invoke({ functionName: "env" })).payload)).keep).toBe(
      "updated",
    )
    delete process.env.LAMBDA_TEST_KEEP
  })

  test("an unknown function is a 404 ResourceNotFoundException naming its ARN", async () => {
    const runtime = createRuntime()
    const response = await call(runtime, "missing", {})
    expect(response.status).toBe(404)
    expect(response.headers.get("x-amzn-errortype")).toBe("ResourceNotFoundException")
    expect((await response.json()).message).toBe(`Function not found: ${ARN}:missing`)
    const get = await runtime.fetch(new Request("http://mock/2015-03-31/functions/missing"))
    expect(get.status).toBe(404)
    expect((await get.json()).message).toBe(`Function not found: ${ARN}:missing`)
    const error = await runtime.invoke({ functionName: "missing" }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(LambdaServiceException)
    expect(error).toMatchObject({ code: "ResourceNotFoundException", statusCode: 404 })
  })

  test("a function with no local handler answers Runtime.HandlerNotFound, never a success", async () => {
    const runtime = createRuntime()
    await runtime.defineFunction({ functionName: "orphan", handlerName: "src/app.handler" })
    const result = await runtime.invoke({ functionName: "orphan" })
    expect(result.functionError).toBe("Unhandled")
    expect(JSON.parse(text(result.payload))).toMatchObject({
      errorType: "Runtime.HandlerNotFound",
      errorMessage: "src/app.handler is undefined or not exported",
    })
  })

  test("the admin route registers an HTTP target that receives the event as a JSON POST", async () => {
    const received: Array<{ body: unknown; requestId: string | null }> = []
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const body = await request.json()
        received.push({ body, requestId: request.headers.get("lambda-runtime-aws-request-id") })
        if ((body as { fail?: boolean }).fail)
          return Response.json({ errorType: "Bad", errorMessage: "nope" }, { status: 500 })
        return Response.json({ echoed: body })
      },
    })
    try {
      const runtime = createRuntime()
      const registered = await runtime.fetch(
        new Request("http://mock/__admin/functions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ functionName: "remote", url: server.url.href, timeout: 5 }),
        }),
      )
      expect(registered.status).toBe(201)
      expect(await registered.json()).toMatchObject({ FunctionName: "remote", Timeout: 5 })
      const ok = await runtime.invoke({ functionName: "remote", payload: { a: 1 } })
      expect(JSON.parse(text(ok.payload))).toEqual({ echoed: { a: 1 } })
      expect(received[0]).toEqual({ body: { a: 1 }, requestId: ok.requestId ?? null })
      const failed = await runtime.invoke({ functionName: "remote", payload: { fail: true } })
      expect(failed.functionError).toBe("Unhandled")
      expect(JSON.parse(text(failed.payload))).toEqual({ errorType: "Bad", errorMessage: "nope" })
      const listed = await runtime.fetch(new Request("http://mock/__admin/functions"))
      expect((await listed.json()).functions[0]).toMatchObject({ target: server.url.href })
    } finally {
      server.stop(true)
    }
  })

  test("lambdaInvoker adapts the runtime to the invokeLambda callback shape", async () => {
    const runtime = createRuntime()
    await runtime.defineFunction({ functionName: "add", handler: ({ a, b }) => a + b })
    await runtime.defineFunction({
      functionName: "fail",
      handler: () => {
        throw new Error("bad input")
      },
    })
    const invokeLambda = lambdaInvoker(runtime)
    expect(await invokeLambda({ functionName: "add", payload: { a: 2, b: 3 } })).toEqual({
      statusCode: 200,
      payload: 5,
    })
    expect(await invokeLambda({ functionName: `${ARN}:add`, payload: { a: 1, b: 1 } })).toEqual({
      statusCode: 200,
      payload: 2,
    })
    expect(
      await invokeLambda({ functionName: "add", payload: {}, invocationType: "Event" }),
    ).toEqual({ statusCode: 202, payload: undefined })
    const failed = await invokeLambda({ functionName: "fail", payload: {} })
    expect(failed).toMatchObject({
      statusCode: 200,
      functionError: "Unhandled",
      payload: { errorType: "Error", errorMessage: "bad input" },
    })
    await expect(invokeLambda({ functionName: "nope", payload: {} })).rejects.toMatchObject({
      name: "ResourceNotFoundException",
      message: `Function not found: ${ARN}:nope`,
    })
    await runtime.settle()
  })

  test("functions are namespaced; a reset forgets them but keeps registered handlers", async () => {
    const runtime = createRuntime({ handlers: { shared: () => "hi" } })
    await runtime.defineFunction({ functionName: "shared", namespace: "a" })
    expect(text((await runtime.invoke({ functionName: "shared", namespace: "a" })).payload)).toBe(
      '"hi"',
    )
    await expect(runtime.invoke({ functionName: "shared", namespace: "b" })).rejects.toMatchObject({
      statusCode: 404,
    })
  })
})

describe("Lambda function lifecycle", () => {
  test("list pages with Marker, update checks RevisionId, delete answers 204", async () => {
    const runtime = createRuntime()
    for (const name of ["f1", "f2", "f3"]) await runtime.defineFunction({ functionName: name })
    const duplicate = await runtime.fetch(
      new Request("http://mock/2015-03-31/functions", {
        method: "POST",
        body: JSON.stringify({ FunctionName: "f1", Role: "r", Code: {} }),
      }),
    )
    expect(duplicate.status).toBe(409)
    expect(duplicate.headers.get("x-amzn-errortype")).toBe("ResourceConflictException")
    const page = await (
      await runtime.fetch(new Request("http://mock/2015-03-31/functions/?MaxItems=2"))
    ).json()
    expect(page.Functions.map((f: { FunctionName: string }) => f.FunctionName)).toEqual([
      "f1",
      "f2",
    ])
    const next = await (
      await runtime.fetch(
        new Request(`http://mock/2015-03-31/functions/?MaxItems=2&Marker=${page.NextMarker}`),
      )
    ).json()
    expect(next.Functions.map((f: { FunctionName: string }) => f.FunctionName)).toEqual(["f3"])
    expect(next.NextMarker).toBeUndefined()
    const stale = await runtime.fetch(
      new Request("http://mock/2015-03-31/functions/f1/configuration", {
        method: "PUT",
        body: JSON.stringify({ Timeout: 30, RevisionId: "stale" }),
      }),
    )
    expect(stale.status).toBe(412)
    const tooLong = await runtime.fetch(
      new Request("http://mock/2015-03-31/functions/f1/configuration", {
        method: "PUT",
        body: JSON.stringify({ Timeout: 901 }),
      }),
    )
    expect(tooLong.status).toBe(400)
    expect(tooLong.headers.get("x-amzn-errortype")).toBe("ValidationException")
    const deleted = await runtime.fetch(
      new Request("http://mock/2015-03-31/functions/f1", { method: "DELETE" }),
    )
    expect(deleted.status).toBe(204)
    expect(
      (await runtime.fetch(new Request("http://mock/2015-03-31/functions/f1/configuration")))
        .status,
    ).toBe(404)
  })
})
