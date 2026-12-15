import { describe, expect, test } from "bun:test"
import {
  CreateFunctionCommand,
  DeleteFunctionCommand,
  GetFunctionCommand,
  GetFunctionConfigurationCommand,
  InvokeCommand,
  LambdaClient,
  ListFunctionsCommand,
  ResourceNotFoundException,
  UpdateFunctionConfigurationCommand,
} from "@aws-sdk/client-lambda"
import { createServer } from "./src/server.js"

const clientFor = (endpoint: string) =>
  new LambdaClient({
    endpoint,
    region: "us-east-1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    maxAttempts: 1,
  })
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const decode = (bytes: Uint8Array | undefined) => JSON.parse(new TextDecoder().decode(bytes))

describe("AWS LambdaClient against the Lambda emulator", () => {
  test("function lifecycle and every invocation type through the SDK", async () => {
    const server = await createServer()
    const lambda = clientFor(server.url)
    const calls: unknown[] = []
    server.runtime.registerHandler("orders", async (event: { id: number }, context) => {
      calls.push(event)
      if (event.id < 0) throw new RangeError("negative id")
      console.log("processing", event.id)
      return { id: event.id, region: process.env.ORDERS_REGION, fn: context.functionName }
    })
    try {
      const created = await lambda.send(
        new CreateFunctionCommand({
          FunctionName: "orders",
          Role: "arn:aws:iam::000000000000:role/lambda",
          Runtime: "nodejs22.x",
          Handler: "index.handler",
          Code: { ZipFile: new TextEncoder().encode("zip bytes are stored, not run") },
          Environment: { Variables: { ORDERS_REGION: "eu" } },
          Tags: { team: "core" },
        }),
      )
      expect(created).toMatchObject({
        FunctionName: "orders",
        FunctionArn: "arn:aws:lambda:us-east-1:000000000000:function:orders",
        Version: "$LATEST",
        PackageType: "Zip",
      })
      const got = await lambda.send(new GetFunctionCommand({ FunctionName: "orders" }))
      expect(got.Configuration?.State).toBe("Active")
      expect(got.Tags).toEqual({ team: "core" })
      expect(
        (await lambda.send(new ListFunctionsCommand({}))).Functions?.map((f) => f.FunctionName),
      ).toEqual(["orders"])

      const invoked = await lambda.send(
        new InvokeCommand({ FunctionName: "orders", Payload: encode({ id: 7 }), LogType: "Tail" }),
      )
      expect(invoked.StatusCode).toBe(200)
      expect(invoked.ExecutedVersion).toBe("$LATEST")
      expect(invoked.FunctionError).toBeUndefined()
      expect(decode(invoked.Payload)).toEqual({ id: 7, region: "eu", fn: "orders" })
      expect(atob(invoked.LogResult ?? "")).toContain("INFO\tprocessing 7")

      const failed = await lambda.send(
        new InvokeCommand({
          FunctionName: "arn:aws:lambda:us-east-1:000000000000:function:orders",
          Payload: encode({ id: -1 }),
        }),
      )
      expect(failed.StatusCode).toBe(200)
      expect(failed.FunctionError).toBe("Unhandled")
      expect(decode(failed.Payload)).toMatchObject({
        errorType: "RangeError",
        errorMessage: "negative id",
      })

      const queued = await lambda.send(
        new InvokeCommand({
          FunctionName: "orders",
          InvocationType: "Event",
          Payload: encode({ id: 8 }),
        }),
      )
      expect(queued.StatusCode).toBe(202)
      const dry = await lambda.send(
        new InvokeCommand({
          FunctionName: "orders",
          InvocationType: "DryRun",
          Payload: encode({ id: 9 }),
        }),
      )
      expect(dry.StatusCode).toBe(204)
      await server.runtime.settle()
      expect(calls).toEqual([{ id: 7 }, { id: -1 }, { id: 8 }])

      const updated = await lambda.send(
        new UpdateFunctionConfigurationCommand({
          FunctionName: "orders",
          Timeout: 30,
          MemorySize: 512,
        }),
      )
      expect(updated).toMatchObject({ Timeout: 30, MemorySize: 512 })
      expect(
        await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: "orders" })),
      ).toMatchObject({ Timeout: 30, Environment: { Variables: { ORDERS_REGION: "eu" } } })

      await lambda.send(new DeleteFunctionCommand({ FunctionName: "orders" }))
      const missing = await lambda
        .send(new InvokeCommand({ FunctionName: "orders", Payload: encode({}) }))
        .catch((error: unknown) => error)
      expect(missing).toBeInstanceOf(ResourceNotFoundException)
      expect((missing as Error).message).toBe(
        "Function not found: arn:aws:lambda:us-east-1:000000000000:function:orders",
      )
      expect((missing as ResourceNotFoundException).$metadata.httpStatusCode).toBe(404)
    } finally {
      lambda.destroy()
      await server.close()
    }
  })
})
