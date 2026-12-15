/**
 * Task dispatch over HTTP to sibling emulators. The Lambda and SQS stand-ins below answer with
 * the wire shapes the Lambda and SQS emulators send (status, `x-amzn-errortype`,
 * `x-amz-function-error`, AWS JSON 1.0 `__type`); the step-functions package does not depend on
 * those packages, so the boundary check forbids importing their servers here.
 */
import { afterEach, describe, expect, test } from "bun:test"
import {
  CreateStateMachineCommand,
  DescribeExecutionCommand,
  SFNClient,
  StartExecutionCommand,
} from "@aws-sdk/client-sfn"
import { listen } from "@crvouga/emulates-adapter-node"
import { httpLambdaInvoker, httpSqsSender } from "./src/index.js"
import { createServer, dispatchEndpoints, serveTarget } from "./src/server.js"

type Seen = { method: string; path: string; headers: Headers; body: string }

const closers: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

const json = (body: unknown, status: number, headers: Record<string, string>) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers })

/** A Lambda stand-in: `echo` echoes, `boom` fails Unhandled, `async` accepts Event, others 404. */
const fakeLambda = () => {
  const seen: Seen[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = await request.text()
      seen.push({ method: request.method, path: url.pathname, headers: request.headers, body })
      const match = /^\/2015-03-31\/functions\/([^/]+)\/invocations$/.exec(url.pathname)
      const name = decodeURIComponent(match?.[1] ?? "")
      const ids = { "content-type": "application/json", "x-amzn-requestid": "req-1" }
      if (name === "echo")
        return json({ echoed: JSON.parse(body) }, 200, {
          ...ids,
          "x-amz-executed-version": "$LATEST",
        })
      if (name === "boom")
        return json({ errorType: "BoomError", errorMessage: "it broke", trace: [] }, 200, {
          ...ids,
          "x-amz-function-error": "Unhandled",
        })
      if (name === "async" && request.headers.get("x-amz-invocation-type") === "Event")
        return new Response(null, { status: 202, headers: { "x-amzn-requestid": "req-2" } })
      return json({ Type: "User", message: `Function not found: ${name}` }, 404, {
        ...ids,
        "x-amzn-errortype": "ResourceNotFoundException",
      })
    },
  })
  closers.push(() => server.stop(true))
  return { url: `http://127.0.0.1:${server.port}`, seen }
}

/** An SQS stand-in speaking AWS JSON 1.0: queue `orders` exists, any other is NonExistentQueue. */
const fakeSqs = () => {
  const seen: Seen[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = await request.text()
      seen.push({ method: request.method, path: url.pathname, headers: request.headers, body })
      const headers = { "content-type": "application/x-amz-json-1.0", "x-amzn-requestid": "r" }
      const input = JSON.parse(body) as { QueueUrl: string; MessageGroupId?: string }
      if (request.headers.get("x-amz-target") !== "AmazonSQS.SendMessage")
        return json({ __type: "UnknownOperationException", message: "nope" }, 400, headers)
      if (!input.QueueUrl.endsWith("/orders") && !input.QueueUrl.endsWith("/orders.fifo"))
        return json(
          {
            __type: "AWS.SimpleQueueService.NonExistentQueue",
            message: "The specified queue does not exist.",
          },
          400,
          headers,
        )
      return json(
        {
          MessageId: "msg-1",
          MD5OfMessageBody: "md5",
          ...(input.MessageGroupId ? { SequenceNumber: "1000" } : {}),
        },
        200,
        headers,
      )
    },
  })
  closers.push(() => server.stop(true))
  return { url: `http://127.0.0.1:${server.port}/`, seen }
}

const sfnClient = (endpoint: string) => {
  const client = new SFNClient({
    endpoint,
    region: "us-east-1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    maxAttempts: 1,
  })
  closers.push(() => client.destroy())
  return client
}

const runOne = async (endpoint: string, task: Record<string, unknown>, input: unknown = {}) => {
  const client = sfnClient(endpoint)
  const name = `m${Math.random().toString(36).slice(2, 10)}`
  const { stateMachineArn } = await client.send(
    new CreateStateMachineCommand({
      name,
      roleArn: "arn:aws:iam::000000000000:role/sfn",
      definition: JSON.stringify({
        StartAt: "Work",
        States: { Work: { Type: "Task", End: true, ...task } },
      }),
    }),
  )
  const { executionArn } = await client.send(
    new StartExecutionCommand({ stateMachineArn, input: JSON.stringify(input) }),
  )
  return client.send(new DescribeExecutionCommand({ executionArn }))
}

describe("httpLambdaInvoker", () => {
  test("POSTs Invoke with the invocation type and namespace, and parses the payload", async () => {
    const lambda = fakeLambda()
    const invoke = httpLambdaInvoker(`${lambda.url}/`, { namespace: "tenant-a" })
    expect(await invoke({ functionName: "echo", payload: { n: 1 } })).toEqual({
      statusCode: 200,
      payload: { echoed: { n: 1 } },
    })
    const [first] = lambda.seen
    expect(first?.method).toBe("POST")
    expect(first?.path).toBe("/2015-03-31/functions/echo/invocations")
    expect(first?.headers.get("x-amz-invocation-type")).toBe("RequestResponse")
    expect(first?.headers.get("x-emulates-namespace")).toBe("tenant-a")
    expect(await invoke({ functionName: "async", payload: {}, invocationType: "Event" })).toEqual({
      statusCode: 202,
      payload: undefined,
    })
  })

  test("FunctionError is returned, refusals throw an Error named by the AWS code", async () => {
    const lambda = fakeLambda()
    const invoke = httpLambdaInvoker(lambda.url)
    const failed = await invoke({ functionName: "boom", payload: {} })
    expect(failed.functionError).toBe("Unhandled")
    expect(failed.payload).toMatchObject({ errorType: "BoomError" })
    expect(lambda.seen[0]?.headers.has("x-emulates-namespace")).toBe(false)
    const error = await invoke({ functionName: "nope:prod", payload: {} }).catch((e) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe("ResourceNotFoundException")
    expect((error as Error).message).toBe("Function not found: nope:prod")
    expect(lambda.seen[1]?.path).toBe("/2015-03-31/functions/nope%3Aprod/invocations")
  })
})

describe("httpSqsSender", () => {
  test("sends over AWS JSON 1.0 and maps the result; errors are named by __type", async () => {
    const sqs = fakeSqs()
    const send = httpSqsSender(sqs.url)
    expect(
      await send({
        queueUrl: "http://sqs.local/000000000000/orders.fifo",
        messageBody: "hi",
        messageGroupId: "g",
        messageDeduplicationId: "d",
        messageAttributes: { k: { DataType: "String", StringValue: "v" } },
        delaySeconds: 0,
      }),
    ).toEqual({ messageId: "msg-1", md5OfMessageBody: "md5", sequenceNumber: "1000" })
    const [first] = sqs.seen
    expect(first?.path).toBe("/")
    expect(first?.headers.get("content-type")).toBe("application/x-amz-json-1.0")
    expect(first?.headers.get("x-amz-target")).toBe("AmazonSQS.SendMessage")
    expect(JSON.parse(first?.body ?? "")).toEqual({
      QueueUrl: "http://sqs.local/000000000000/orders.fifo",
      MessageBody: "hi",
      MessageGroupId: "g",
      MessageDeduplicationId: "d",
      MessageAttributes: { k: { DataType: "String", StringValue: "v" } },
      DelaySeconds: 0,
    })
    const error = await send({ queueUrl: "http://sqs.local/1/missing", messageBody: "x" }).catch(
      (e) => e,
    )
    expect((error as Error).name).toBe("AWS.SimpleQueueService.NonExistentQueue")
  })
})

describe("Task states dispatched over HTTP", () => {
  test("lambda:invoke success, FunctionError and unknown function", async () => {
    const lambda = fakeLambda()
    const server = await createServer({ invokeLambda: httpLambdaInvoker(lambda.url) })
    closers.push(() => server.close())
    const ok = await runOne(
      server.url,
      {
        Resource: "arn:aws:states:::lambda:invoke",
        Parameters: { FunctionName: "echo", "Payload.$": "$" },
        OutputPath: "$.Payload",
      },
      { id: 7 },
    )
    expect(ok.status).toBe("SUCCEEDED")
    expect(JSON.parse(ok.output ?? "null")).toEqual({ echoed: { id: 7 } })

    const boom = await runOne(server.url, {
      Resource: "arn:aws:states:::lambda:invoke",
      Parameters: { FunctionName: "boom" },
    })
    expect(boom.status).toBe("FAILED")
    expect(boom.error).toBe("BoomError")
    expect(JSON.parse(boom.cause ?? "null")).toMatchObject({ errorMessage: "it broke" })

    const missing = await runOne(server.url, {
      Resource: "arn:aws:lambda:us-east-1:000000000000:function:ghost",
    })
    expect(missing.status).toBe("FAILED")
    expect(missing.error).toBe("Lambda.ResourceNotFoundException")
  })

  test("sqs:sendMessage end to end, and a missing queue", async () => {
    const sqs = fakeSqs()
    const server = await createServer({ sendSqsMessage: httpSqsSender(sqs.url) })
    closers.push(() => server.close())
    const sent = await runOne(
      server.url,
      {
        Resource: "arn:aws:states:::sqs:sendMessage",
        Parameters: { QueueUrl: "http://sqs.local/000000000000/orders", "MessageBody.$": "$" },
      },
      { order: 1 },
    )
    expect(sent.status).toBe("SUCCEEDED")
    expect(JSON.parse(sent.output ?? "null")).toMatchObject({
      MessageId: "msg-1",
      MD5OfMessageBody: "md5",
    })
    expect(JSON.parse(sqs.seen[0]?.body ?? "")).toEqual({
      QueueUrl: "http://sqs.local/000000000000/orders",
      MessageBody: '{"order":1}',
    })
    const missing = await runOne(server.url, {
      Resource: "arn:aws:states:::sqs:sendMessage",
      Parameters: { QueueUrl: "http://sqs.local/000000000000/ghost", MessageBody: "x" },
    })
    expect(missing.status).toBe("FAILED")
    expect(missing.error).toBe("SQS.AWS.SimpleQueueService.NonExistentQueue")
  })
})

describe("serveTarget", () => {
  const COMMON = { adminKey: undefined, seed: undefined, onLog: undefined }

  test("declares --lambda-endpoint and --sqs-endpoint", () => {
    expect(serveTarget.options?.["lambda-endpoint"]).toMatchObject({
      type: "string",
      value: "<url>",
    })
    expect(serveTarget.options?.["sqs-endpoint"]).toMatchObject({ type: "string", value: "<url>" })
  })

  test("flags win over env, env fills in when a flag is absent", () => {
    const env = {
      EMULATES_LAMBDA_ENDPOINT: "http://env-lambda",
      EMULATES_SQS_ENDPOINT: "http://env-sqs",
    }
    expect(dispatchEndpoints({ "lambda-endpoint": "http://flag-lambda" }, env)).toEqual({
      lambda: "http://flag-lambda",
      sqs: "http://env-sqs",
    })
    expect(dispatchEndpoints({}, {})).toEqual({ lambda: undefined, sqs: undefined })
  })

  test("create dispatches to the flagged Lambda and the env SQS endpoint", async () => {
    const lambda = fakeLambda()
    const sqs = fakeSqs()
    const previous = process.env.EMULATES_SQS_ENDPOINT
    process.env.EMULATES_SQS_ENDPOINT = sqs.url
    try {
      const runtime = await serveTarget.create({ "lambda-endpoint": lambda.url }, COMMON)
      const server = await listen(runtime, { port: 0 })
      closers.push(() => server.close())
      const invoked = await runOne(server.url, {
        Resource: "arn:aws:states:::lambda:invoke",
        Parameters: { FunctionName: "echo", Payload: { a: 1 } },
        OutputPath: "$.Payload",
      })
      expect(invoked.status).toBe("SUCCEEDED")
      expect(JSON.parse(invoked.output ?? "null")).toEqual({ echoed: { a: 1 } })
      const sent = await runOne(server.url, {
        Resource: "arn:aws:states:::sqs:sendMessage",
        Parameters: { QueueUrl: "http://sqs.local/000000000000/orders", MessageBody: "hi" },
      })
      expect(sent.status).toBe("SUCCEEDED")
      expect(sqs.seen).toHaveLength(1)
    } finally {
      if (previous === undefined) delete process.env.EMULATES_SQS_ENDPOINT
      else process.env.EMULATES_SQS_ENDPOINT = previous
    }
  })

  test("create without flags or env keeps the no-dispatcher States.Runtime failure", async () => {
    const previous = process.env.EMULATES_LAMBDA_ENDPOINT
    delete process.env.EMULATES_LAMBDA_ENDPOINT
    try {
      const runtime = await serveTarget.create({}, COMMON)
      const server = await listen(runtime, { port: 0 })
      closers.push(() => server.close())
      const failed = await runOne(server.url, {
        Resource: "arn:aws:states:::lambda:invoke",
        Parameters: { FunctionName: "echo" },
      })
      expect(failed.status).toBe("FAILED")
      expect(failed.error).toBe("States.Runtime")
    } finally {
      if (previous !== undefined) process.env.EMULATES_LAMBDA_ENDPOINT = previous
    }
  })
})
