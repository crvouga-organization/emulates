import { describe, expect, test } from "bun:test"
import {
  CreateStateMachineCommand,
  DescribeExecutionCommand,
  DescribeStateMachineCommand,
  GetExecutionHistoryCommand,
  type HistoryEvent,
  SFNClient,
  StartExecutionCommand,
} from "@aws-sdk/client-sfn"
import { createClock } from "@crvouga/emulates-service"
import { TaskFailure } from "./src/index.js"
import type { InvokeLambda, SendSqsMessage } from "./src/interpreter.js"
import { createServer, type StepFunctionsServerOptions } from "./src/server.js"

const ROLE = "arn:aws:iam::000000000000:role/sfn"
const FN = (name: string) => `arn:aws:lambda:us-east-1:000000000000:function:${name}`
const QUEUE = "https://sqs.us-east-1.amazonaws.com/000000000000/notify"

const boot = async (options: StepFunctionsServerOptions = {}) => {
  const clock = createClock(() => 1_800_000_000_000)
  const server = await createServer({ clock, ...options })
  const client = new SFNClient({
    endpoint: server.url,
    region: "us-east-1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    maxAttempts: 1,
  })
  const create = async (name: string, definition: unknown) =>
    (
      await client.send(
        new CreateStateMachineCommand({
          name,
          roleArn: ROLE,
          definition: JSON.stringify(definition),
        }),
      )
    ).stateMachineArn as string
  const run = async (stateMachineArn: string, input: unknown = {}) => {
    const { executionArn } = await client.send(
      new StartExecutionCommand({ stateMachineArn, input: JSON.stringify(input) }),
    )
    return executionArn as string
  }
  const describe = (executionArn: string) =>
    client.send(new DescribeExecutionCommand({ executionArn }))
  const history = async (executionArn: string) =>
    (await client.send(new GetExecutionHistoryCommand({ executionArn, maxResults: 1000 })))
      .events ?? []
  const close = async () => {
    client.destroy()
    await server.close()
  }
  return { clock, server, client, create, run, describe, history, close }
}
const types = (events: HistoryEvent[]) => events.map((event) => event.type)
const output = async (described: Promise<{ output?: string | undefined }>) =>
  JSON.parse((await described).output ?? "null") as unknown

describe("ASL definitions", () => {
  test("CreateStateMachine and the admin route validate definitions like InvalidDefinition", async () => {
    const sfn = await boot()
    try {
      const invalid = async (definition: string) =>
        sfn.client.send(new CreateStateMachineCommand({ name: "bad", roleArn: ROLE, definition }))
      await expect(invalid("{")).rejects.toMatchObject({
        name: "InvalidDefinition",
        message: expect.stringContaining("INVALID_JSON_DESCRIPTION"),
      })
      await expect(
        invalid(JSON.stringify({ States: { A: { Type: "Succeed" } } })),
      ).rejects.toMatchObject({
        name: "InvalidDefinition",
        message: expect.stringContaining("The field 'StartAt' is required"),
      })
      await expect(
        invalid(JSON.stringify({ StartAt: "A", States: { A: { Type: "Pass", Next: "Nowhere" } } })),
      ).rejects.toMatchObject({
        name: "InvalidDefinition",
        message: expect.stringContaining(
          "MISSING_TRANSITION_TARGET: Missing 'Next' target: Nowhere",
        ),
      })
      const definition = { StartAt: "Done", States: { Done: { Type: "Succeed" } } }
      const arn = await sfn.create("ok", definition)
      expect(arn).toBe("arn:aws:states:us-east-1:000000000000:stateMachine:ok")
      expect(await sfn.create("ok", definition)).toBe(arn)
      await expect(
        sfn.create("ok", { StartAt: "Other", States: { Other: { Type: "Succeed" } } }),
      ).rejects.toMatchObject({ name: "StateMachineAlreadyExists" })
      expect(
        await sfn.client.send(new DescribeStateMachineCommand({ stateMachineArn: arn })),
      ).toMatchObject({
        name: "ok",
        roleArn: ROLE,
        type: "STANDARD",
        status: "ACTIVE",
        definition: JSON.stringify(definition),
      })

      const admin = (body: unknown) =>
        fetch(`${sfn.server.url}/__admin/state-machines`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      const rejected = await admin({
        name: "admin-bad",
        definition: { StartAt: "Missing", States: { A: { Type: "Succeed" } } },
      })
      expect(rejected.status).toBe(400)
      expect(await rejected.json()).toMatchObject({
        error: {
          type: "InvalidDefinition",
          message: expect.stringContaining('State "Missing" is not found'),
        },
      })
      const accepted = await admin({
        name: "admin-ok",
        definition: {
          StartAt: "P",
          States: { P: { Type: "Pass", Result: { via: "admin" }, End: true } },
        },
      })
      expect(accepted.status).toBe(201)
      const { arn: adminArn } = (await accepted.json()) as { arn: string }
      expect(await output(sfn.describe(await sfn.run(adminArn)))).toEqual({ via: "admin" })
    } finally {
      await sfn.close()
    }
  })
})

describe("ASL interpreter", () => {
  test("Pass, Choice, Wait, Succeed and Fail with paths, payload templates and intrinsics", async () => {
    const sfn = await boot()
    try {
      const arn = await sfn.create("flow", {
        StartAt: "Shape",
        States: {
          Shape: {
            Type: "Pass",
            InputPath: "$.order",
            Parameters: {
              "id.$": "$.id",
              "label.$": "States.Format('order {} for {}', $.id, $.customer.name)",
              "parsed.$": "States.StringToJson($.raw)",
              "text.$": "States.JsonToString($.customer)",
              "pair.$": "States.Array($.id, 'x')",
              "execution.$": "$$.Execution.Name",
              constant: { nested: true },
            },
            ResultPath: "$.shaped",
            Next: "Route",
          },
          Route: {
            Type: "Choice",
            Choices: [
              {
                And: [
                  { Variable: "$.order.total", NumericGreaterThanEquals: 100 },
                  { Variable: "$.order.express", BooleanEquals: true },
                  { Not: { Variable: "$.order.coupon", IsPresent: true } },
                ],
                Next: "Hold",
              },
              {
                Or: [
                  { Variable: "$.order.customer.tier", StringEquals: "gold" },
                  { Variable: "$.order.total", NumericLessThanPath: "$.limits.min" },
                ],
                Next: "Reject",
              },
              { Variable: "$.order.note", IsNull: true, Next: "Done" },
            ],
            Default: "Reject",
          },
          Hold: { Type: "Wait", Seconds: 10, Next: "Done" },
          Done: { Type: "Succeed", OutputPath: "$.shaped" },
          Reject: { Type: "Fail", Error: "OrderRejected", Cause: "not eligible" },
        },
      })
      const order = (total: number, extra: Record<string, unknown> = {}) => ({
        order: {
          id: 7,
          total,
          express: true,
          raw: '{"a":1}',
          customer: { name: "Ada", tier: "silver" },
          ...extra,
        },
        limits: { min: 10 },
      })

      const held = await sfn.run(arn, order(150))
      expect((await sfn.describe(held)).status).toBe("RUNNING")
      sfn.clock.advance(9_999)
      expect((await sfn.describe(held)).status).toBe("RUNNING")
      sfn.clock.advance(1)
      const done = await sfn.describe(held)
      expect(done.status).toBe("SUCCEEDED")
      expect(JSON.parse(done.output ?? "")).toEqual({
        id: 7,
        label: "order 7 for Ada",
        parsed: { a: 1 },
        text: '{"name":"Ada","tier":"silver"}',
        pair: [7, "x"],
        execution: held.split(":").at(-1),
        constant: { nested: true },
      })
      expect(types(await sfn.history(held))).toEqual([
        "ExecutionStarted",
        "PassStateEntered",
        "PassStateExited",
        "ChoiceStateEntered",
        "ChoiceStateExited",
        "WaitStateEntered",
        "WaitStateExited",
        "SucceedStateEntered",
        "SucceedStateExited",
        "ExecutionSucceeded",
      ])

      const viaNull = await sfn.describe(
        await sfn.run(arn, order(50, { express: false, note: null })),
      )
      expect(viaNull.status).toBe("SUCCEEDED")
      const rejected = await sfn.describe(await sfn.run(arn, order(5, { express: false })))
      expect(rejected).toMatchObject({
        status: "FAILED",
        error: "OrderRejected",
        cause: "not eligible",
      })

      const strict = await sfn.create("strict", {
        StartAt: "Route",
        States: {
          Route: { Type: "Choice", Choices: [{ Variable: "$.n", NumericEquals: 1, Next: "Ok" }] },
          Ok: { Type: "Succeed" },
        },
      })
      expect(await sfn.describe(await sfn.run(strict, { n: 2 }))).toMatchObject({
        status: "FAILED",
        error: "States.NoChoiceMatched",
      })

      const unsupported = await sfn.create("unsupported", {
        StartAt: "Hash",
        States: {
          Hash: { Type: "Pass", Parameters: { "h.$": "States.Hash($.v, 'SHA-256')" }, End: true },
        },
      })
      const hashed = await sfn.describe(await sfn.run(unsupported, { v: "x" }))
      expect(hashed).toMatchObject({ status: "FAILED", error: "States.Runtime" })
      expect(hashed.cause).toContain("does not implement the intrinsic function States.Hash")

      const mapped = await sfn.create("mapped", {
        StartAt: "Each",
        States: {
          Each: {
            Type: "Map",
            ItemsPath: "$.items",
            Iterator: { StartAt: "I", States: { I: { Type: "Succeed" } } },
            End: true,
          },
        },
      })
      const map = await sfn.describe(await sfn.run(mapped, { items: [1] }))
      expect(map).toMatchObject({ status: "FAILED", error: "States.Runtime" })
      expect(map.cause).toContain("does not interpret Map states")
    } finally {
      await sfn.close()
    }
  })

  test("Task dispatch: lambda:invoke, bare Lambda ARNs, FunctionError, sqs:sendMessage and no dispatcher", async () => {
    const calls: unknown[] = []
    const invokeLambda: InvokeLambda = async (input) => {
      calls.push(input)
      if (input.functionName.endsWith("boom"))
        return {
          statusCode: 200,
          functionError: "Unhandled",
          payload: { errorType: "BoomError", errorMessage: "kaboom" },
        }
      if (input.functionName.endsWith("crash"))
        return {
          statusCode: 200,
          functionError: "Unhandled",
          payload: { errorMessage: "timed out" },
        }
      return { statusCode: 200, payload: { echoed: input.payload } }
    }
    const sent: unknown[] = []
    const sendSqsMessage: SendSqsMessage = async (input) => {
      sent.push(input)
      return { messageId: "m-1", md5OfMessageBody: "d41d8cd98f00b204e9800998ecf8427e" }
    }
    const sfn = await boot({ invokeLambda, sendSqsMessage })
    try {
      const arn = await sfn.create("tasks", {
        StartAt: "Invoke",
        States: {
          Invoke: {
            Type: "Task",
            Resource: "arn:aws:states:::lambda:invoke",
            Parameters: { FunctionName: FN("echo"), "Payload.$": "$" },
            ResultSelector: { "body.$": "$.Payload", "status.$": "$.StatusCode" },
            ResultPath: "$.invoked",
            Next: "Bare",
          },
          Bare: {
            Type: "Task",
            Resource: FN("bare"),
            InputPath: "$.invoked.body",
            ResultPath: "$.bare",
            Next: "Send",
          },
          Send: {
            Type: "Task",
            Resource: "arn:aws:states:::sqs:sendMessage",
            Parameters: { QueueUrl: QUEUE, "MessageBody.$": "$.bare" },
            ResultPath: "$.sent",
            OutputPath: "$.sent",
            End: true,
          },
        },
      })
      const execution = await sfn.run(arn, { id: 1 })
      const result = (await output(sfn.describe(execution))) as Record<string, unknown>
      expect(result).toMatchObject({
        MessageId: "m-1",
        MD5OfMessageBody: "d41d8cd98f00b204e9800998ecf8427e",
        SdkHttpMetadata: { HttpStatusCode: 200 },
        SdkResponseMetadata: { RequestId: expect.any(String) },
      })
      expect(calls).toEqual([
        { functionName: FN("echo"), payload: { id: 1 } },
        { functionName: FN("bare"), payload: { echoed: { id: 1 } } },
      ])
      expect(sent).toEqual([{ queueUrl: QUEUE, messageBody: '{"echoed":{"echoed":{"id":1}}}' }])
      const events = await sfn.history(execution)
      expect(types(events)).toEqual([
        "ExecutionStarted",
        "TaskStateEntered",
        "TaskScheduled",
        "TaskStarted",
        "TaskSucceeded",
        "TaskStateExited",
        "TaskStateEntered",
        "LambdaFunctionScheduled",
        "LambdaFunctionStarted",
        "LambdaFunctionSucceeded",
        "TaskStateExited",
        "TaskStateEntered",
        "TaskScheduled",
        "TaskStarted",
        "TaskSucceeded",
        "TaskStateExited",
        "ExecutionSucceeded",
      ])
      const invoked = JSON.parse(events[4]?.taskSucceededEventDetails?.output ?? "")
      expect(invoked).toMatchObject({
        ExecutedVersion: "$LATEST",
        Payload: { echoed: { id: 1 } },
        SdkHttpMetadata: {
          HttpStatusCode: 200,
          HttpHeaders: { "X-Amz-Executed-Version": "$LATEST" },
        },
        StatusCode: 200,
      })
      expect(events[2]?.taskScheduledEventDetails).toEqual({
        resourceType: "lambda",
        resource: "invoke",
        region: "us-east-1",
        parameters: JSON.stringify({ FunctionName: FN("echo"), Payload: { id: 1 } }),
      })
      expect(events[9]?.lambdaFunctionSucceededEventDetails?.output).toBe(
        '{"echoed":{"echoed":{"id":1}}}',
      )

      const failing = (name: string) =>
        sfn.create(`fail-${name}`, {
          StartAt: "Call",
          States: {
            Call: {
              Type: "Task",
              Resource: "arn:aws:states:::lambda:invoke",
              Parameters: { FunctionName: FN(name), Payload: {} },
              End: true,
            },
          },
        })
      expect(await sfn.describe(await sfn.run(await failing("boom")))).toMatchObject({
        status: "FAILED",
        error: "BoomError",
        cause: JSON.stringify({ errorType: "BoomError", errorMessage: "kaboom" }),
      })
      expect(await sfn.describe(await sfn.run(await failing("crash")))).toMatchObject({
        status: "FAILED",
        error: "Lambda.Unknown",
      })
    } finally {
      await sfn.close()
    }

    const bare = await boot()
    try {
      const arn = await bare.create("no-dispatcher", {
        StartAt: "Call",
        States: {
          Call: {
            Type: "Task",
            Resource: "arn:aws:states:::lambda:invoke",
            Parameters: { FunctionName: "f" },
            End: true,
          },
        },
      })
      const failed = await bare.describe(await bare.run(arn))
      expect(failed).toMatchObject({ status: "FAILED", error: "States.Runtime" })
      expect(failed.cause).toContain("emulates has no invokeLambda dispatcher")
    } finally {
      await bare.close()
    }
  })

  test("Retry backs off on the shared clock and Catch routes {Error, Cause} through ResultPath", async () => {
    let attempts = 0
    const sfn = await boot({
      taskHandlers: {
        "arn:aws:states:::emulates:flaky": async () => {
          attempts++
          throw new TaskFailure("Transient", `attempt ${attempts}`)
        },
      },
    })
    try {
      const arn = await sfn.create("retry", {
        StartAt: "Flaky",
        States: {
          Flaky: {
            Type: "Task",
            Resource: "arn:aws:states:::emulates:flaky",
            Retry: [
              { ErrorEquals: ["Other"], MaxAttempts: 5 },
              {
                ErrorEquals: ["States.TaskFailed"],
                IntervalSeconds: 2,
                BackoffRate: 3,
                MaxAttempts: 2,
                MaxDelaySeconds: 5,
              },
            ],
            Catch: [{ ErrorEquals: ["States.ALL"], ResultPath: "$.error", Next: "Report" }],
            End: true,
          },
          Report: { Type: "Pass", Next: "Stop" },
          Stop: { Type: "Fail", ErrorPath: "$.error.Error", CausePath: "$.error.Cause" },
        },
      })
      const execution = await sfn.run(arn, { keep: true })
      expect(attempts).toBe(1)
      sfn.clock.advance(1_999)
      expect((await sfn.describe(execution)).status).toBe("RUNNING")
      expect(attempts).toBe(1)
      sfn.clock.advance(1)
      expect((await sfn.describe(execution)).status).toBe("RUNNING")
      expect(attempts).toBe(2)
      // 2 * 3 = 6 seconds, capped by MaxDelaySeconds 5.
      sfn.clock.advance(5_000)
      const failed = await sfn.describe(execution)
      expect(attempts).toBe(3)
      expect(failed).toMatchObject({ status: "FAILED", error: "Transient", cause: "attempt 3" })
      const events = await sfn.history(execution)
      expect(types(events)).toEqual([
        "ExecutionStarted",
        "TaskStateEntered",
        "TaskScheduled",
        "TaskStarted",
        "TaskFailed",
        "TaskScheduled",
        "TaskStarted",
        "TaskFailed",
        "TaskScheduled",
        "TaskStarted",
        "TaskFailed",
        "TaskStateExited",
        "PassStateEntered",
        "PassStateExited",
        "FailStateEntered",
        "ExecutionFailed",
      ])
      expect(events[10]?.taskFailedEventDetails).toEqual({
        resourceType: "emulates",
        resource: "flaky",
        error: "Transient",
        cause: "attempt 3",
      })
      expect(JSON.parse(events[11]?.stateExitedEventDetails?.output ?? "")).toEqual({
        keep: true,
        error: { Error: "Transient", Cause: "attempt 3" },
      })
      expect(events[15]?.executionFailedEventDetails).toEqual({
        error: "Transient",
        cause: "attempt 3",
      })
    } finally {
      await sfn.close()
    }
  })

  test("GetExecutionHistory ids, previousEventId and *EventDetails shapes; DescribeExecution reflects the run", async () => {
    const sfn = await boot({
      invokeLambda: async ({ payload }) => ({
        statusCode: 200,
        payload: { doubled: (payload as { n: number }).n * 2 },
      }),
    })
    try {
      const arn = await sfn.create("shapes", {
        StartAt: "Double",
        States: {
          Double: {
            Type: "Task",
            Resource: "arn:aws:states:::lambda:invoke",
            Parameters: { FunctionName: "double", "Payload.$": "$" },
            OutputPath: "$.Payload",
            End: true,
          },
        },
      })
      const execution = await sfn.run(arn, { n: 21 })
      expect(await sfn.describe(execution)).toMatchObject({
        status: "SUCCEEDED",
        input: '{"n":21}',
        output: '{"doubled":42}',
        stopDate: new Date(1_800_000_000_000),
      })
      const events = await sfn.history(execution)
      expect(events.map(({ id, previousEventId }) => [id, previousEventId])).toEqual([
        [1, 0],
        [2, 1],
        [3, 2],
        [4, 3],
        [5, 4],
        [6, 5],
        [7, 6],
      ])
      expect(events[0]?.executionStartedEventDetails).toEqual({
        input: '{"n":21}',
        inputDetails: { truncated: false },
        roleArn: ROLE,
      })
      expect(events[1]?.stateEnteredEventDetails).toEqual({
        name: "Double",
        input: '{"n":21}',
        inputDetails: { truncated: false },
      })
      expect(events[3]?.taskStartedEventDetails).toEqual({
        resourceType: "lambda",
        resource: "invoke",
      })
      expect(events[4]?.taskSucceededEventDetails).toMatchObject({
        resourceType: "lambda",
        resource: "invoke",
        outputDetails: { truncated: false },
      })
      expect(events[5]?.stateExitedEventDetails).toEqual({
        name: "Double",
        output: '{"doubled":42}',
        outputDetails: { truncated: false },
      })
      expect(events[6]?.executionSucceededEventDetails).toEqual({
        output: '{"doubled":42}',
        outputDetails: { truncated: false },
      })
    } finally {
      await sfn.close()
    }
  })

  test("scripted machines keep their scripted outcome even with a definition", async () => {
    const machineArn = "arn:aws:states:us-east-1:000000000000:stateMachine:scripted-def"
    const sfn = await boot({
      stateMachines: [
        {
          name: "scripted-def",
          arn: machineArn,
          definition: JSON.stringify({
            StartAt: "F",
            States: { F: { Type: "Fail", Error: "Never" } },
          }),
          scripted: { status: "SUCCEEDED", output: '{"scripted":true}', afterMs: 0 },
        },
      ],
    })
    try {
      const execution = await sfn.run(machineArn)
      expect(await sfn.describe(execution)).toMatchObject({
        status: "SUCCEEDED",
        output: '{"scripted":true}',
      })
      expect(types(await sfn.history(execution))).toEqual([
        "ExecutionStarted",
        "ExecutionSucceeded",
      ])
    } finally {
      await sfn.close()
    }
  })
})

describe("issue #1273 pipeline", () => {
  test("chained LambdaInvoke tasks, a recovered retry, Catch → Fail and an SQS send end to end", async () => {
    const lambdaCalls: string[] = []
    let verifyFailures = 1
    const handlers: Record<string, (event: Record<string, unknown>) => unknown> = {
      extract: (event) => ({ ...event, extracted: true }),
      verify: (event) => ({ ...event, verified: true }),
      normalize: (event) => ({ ...event, amount: Number(event.amount) }),
      score: (event) => ({ ...event, score: (event.amount as number) > 100 ? "high" : "low" }),
      calculate: (event) => ({ ...event, fee: (event.amount as number) * 0.1 }),
      store: (event) => {
        if (event.reject)
          throw Object.assign(new Error("duplicate record"), { errorType: "StoreConflict" })
        return { ...event, stored: true }
      },
    }
    const invokeLambda: InvokeLambda = async ({ functionName, payload }) => {
      const name = functionName.split(":").at(-1) as string
      lambdaCalls.push(name)
      if (name === "verify" && verifyFailures-- > 0)
        throw Object.assign(new Error("Lambda is unavailable"), { name: "ServiceException" })
      try {
        return { statusCode: 200, payload: handlers[name]?.(payload as Record<string, unknown>) }
      } catch (error) {
        return {
          statusCode: 200,
          functionError: "Unhandled",
          payload: {
            errorType: (error as { errorType: string }).errorType,
            errorMessage: (error as Error).message,
          },
        }
      }
    }
    const messages: { queueUrl: string; messageBody: string }[] = []
    const sendSqsMessage: SendSqsMessage = async (input) => {
      messages.push(input)
      return { messageId: `msg-${messages.length}`, md5OfMessageBody: "fixture-md5" }
    }
    const sfn = await boot({ invokeLambda, sendSqsMessage })
    // What CDK emits for LambdaInvoke({ payloadResponseOnly: true }) and SqsSendMessage({ messageBody: $ }).
    const task = (name: string, next: string) => ({
      Type: "Task",
      Resource: FN(name),
      Retry: [
        {
          ErrorEquals: ["States.TaskFailed", "Lambda.ServiceException"],
          IntervalSeconds: 3,
          BackoffRate: 2,
          MaxAttempts: 2,
        },
      ],
      Catch: [{ ErrorEquals: ["States.ALL"], ResultPath: "$.failure", Next: "PipelineFailed" }],
      Next: next,
    })
    try {
      const arn = await sfn.create("pipeline", {
        StartAt: "Extract",
        States: {
          Extract: task("extract", "Verify"),
          Verify: task("verify", "Normalize"),
          Normalize: task("normalize", "Score"),
          Score: task("score", "Calculate"),
          Calculate: task("calculate", "Store"),
          Store: { ...task("store", "EnqueueNotify"), Retry: [] },
          EnqueueNotify: {
            Type: "Task",
            Resource: "arn:aws:states:::sqs:sendMessage",
            Parameters: { QueueUrl: QUEUE, "MessageBody.$": "$" },
            ResultPath: null,
            Next: "Done",
          },
          Done: { Type: "Succeed" },
          PipelineFailed: { Type: "Fail", Error: "PipelineFailed", CausePath: "$.failure.Cause" },
        },
      })

      const ok = await sfn.run(arn, { id: "doc-1", amount: "250" })
      expect((await sfn.describe(ok)).status).toBe("RUNNING")
      sfn.clock.advance(3_000)
      const succeeded = await sfn.describe(ok)
      expect(succeeded.status).toBe("SUCCEEDED")
      const final = {
        id: "doc-1",
        amount: 250,
        extracted: true,
        verified: true,
        score: "high",
        fee: 25,
        stored: true,
      }
      expect(JSON.parse(succeeded.output ?? "")).toEqual(final)
      expect(lambdaCalls).toEqual([
        "extract",
        "verify",
        "verify",
        "normalize",
        "score",
        "calculate",
        "store",
      ])
      expect(messages).toEqual([{ queueUrl: QUEUE, messageBody: JSON.stringify(final) }])
      const okHistory = types(await sfn.history(ok))
      expect(okHistory.slice(0, 12)).toEqual([
        "ExecutionStarted",
        "TaskStateEntered",
        "LambdaFunctionScheduled",
        "LambdaFunctionStarted",
        "LambdaFunctionSucceeded",
        "TaskStateExited",
        "TaskStateEntered",
        "LambdaFunctionScheduled",
        "LambdaFunctionStarted",
        "LambdaFunctionFailed",
        "LambdaFunctionScheduled",
        "LambdaFunctionStarted",
      ])
      expect(okHistory.slice(-8)).toEqual([
        "TaskStateEntered",
        "TaskScheduled",
        "TaskStarted",
        "TaskSucceeded",
        "TaskStateExited",
        "SucceedStateEntered",
        "SucceedStateExited",
        "ExecutionSucceeded",
      ])

      const rejected = await sfn.run(arn, { id: "doc-2", amount: "5", reject: true })
      const failed = await sfn.describe(rejected)
      expect(failed).toMatchObject({
        status: "FAILED",
        error: "PipelineFailed",
        cause: JSON.stringify({ errorType: "StoreConflict", errorMessage: "duplicate record" }),
      })
      expect(messages).toHaveLength(1)
      expect(types(await sfn.history(rejected)).slice(-6)).toEqual([
        "LambdaFunctionScheduled",
        "LambdaFunctionStarted",
        "LambdaFunctionFailed",
        "TaskStateExited",
        "FailStateEntered",
        "ExecutionFailed",
      ])
    } finally {
      await sfn.close()
    }
  })
})
