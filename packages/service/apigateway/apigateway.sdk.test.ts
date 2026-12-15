import { describe, expect, test } from "bun:test"
import {
  APIGatewayClient,
  CreateApiKeyCommand,
  CreateDeploymentCommand,
  CreateResourceCommand,
  CreateRestApiCommand,
  CreateStageCommand,
  CreateUsagePlanCommand,
  CreateUsagePlanKeyCommand,
  DeleteRestApiCommand,
  GetApiKeyCommand,
  GetApiKeysCommand,
  GetResourcesCommand,
  GetRestApiCommand,
  GetRestApisCommand,
  GetStageCommand,
  PutIntegrationCommand,
  PutMethodCommand,
} from "@aws-sdk/client-api-gateway"
import { createClock } from "@crvouga/emulates-service"
import type { InvokeLambda } from "./src/index.js"
import { createServer } from "./src/server.js"

// biome-ignore lint/suspicious/noExplicitAny: response bodies and events are arbitrary JSON in tests
type Json = any

const FN = "arn:aws:lambda:us-east-1:000000000000:function:orders"
const clientFor = (endpoint: string) =>
  new APIGatewayClient({
    endpoint,
    region: "us-east-1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    maxAttempts: 1,
  })

describe("AWS APIGatewayClient against the API Gateway emulator", () => {
  test("builds, deploys and keys a Lambda proxy API that the data plane then serves", async () => {
    const events: Array<Record<string, Json>> = []
    const invokeLambda: InvokeLambda = async ({ functionName, payload }) => {
      events.push(payload as Record<string, Json>)
      return {
        statusCode: 200,
        payload: {
          statusCode: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ functionName, id: (payload as Json).pathParameters?.id }),
        },
      }
    }
    const server = await createServer({ clock: createClock(() => 1_800_000_000_000), invokeLambda })
    const client = clientFor(server.url)
    try {
      const api = await client.send(new CreateRestApiCommand({ name: "orders" }))
      expect(api.id).toMatch(/^[a-z0-9]{10}$/)
      expect(api.createdDate?.getTime()).toBe(1_800_000_000_000)
      expect(
        (await client.send(new GetRestApisCommand({}))).items?.map((each) => each.name),
      ).toEqual(["orders"])
      expect((await client.send(new GetRestApiCommand({ restApiId: api.id }))).name).toBe("orders")
      const root = (await client.send(new GetResourcesCommand({ restApiId: api.id }))).items?.[0]
      expect(root?.path).toBe("/")
      const orders = await client.send(
        new CreateResourceCommand({ restApiId: api.id, parentId: root?.id, pathPart: "orders" }),
      )
      const order = await client.send(
        new CreateResourceCommand({ restApiId: api.id, parentId: orders.id, pathPart: "{id}" }),
      )
      expect(order.path).toBe("/orders/{id}")
      const method = await client.send(
        new PutMethodCommand({
          restApiId: api.id,
          resourceId: order.id,
          httpMethod: "GET",
          authorizationType: "NONE",
          apiKeyRequired: true,
        }),
      )
      expect(method).toMatchObject({ httpMethod: "GET", apiKeyRequired: true })
      const integration = await client.send(
        new PutIntegrationCommand({
          restApiId: api.id,
          resourceId: order.id,
          httpMethod: "GET",
          type: "AWS_PROXY",
          integrationHttpMethod: "POST",
          uri: `arn:aws:apigateway:us-east-1:lambda:path/2015-03-31/functions/${FN}/invocations`,
        }),
      )
      expect(integration).toMatchObject({
        type: "AWS_PROXY",
        httpMethod: "POST",
        timeoutInMillis: 29000,
      })
      const deployment = await client.send(new CreateDeploymentCommand({ restApiId: api.id }))
      await client.send(
        new CreateStageCommand({
          restApiId: api.id,
          stageName: "prod",
          deploymentId: deployment.id,
        }),
      )
      expect(
        (await client.send(new GetStageCommand({ restApiId: api.id, stageName: "prod" })))
          .deploymentId,
      ).toBe(deployment.id)
      const key = await client.send(new CreateApiKeyCommand({ name: "client", enabled: true }))
      const plan = await client.send(
        new CreateUsagePlanCommand({ name: "gold", apiStages: [{ apiId: api.id, stage: "prod" }] }),
      )
      const planKey = await client.send(
        new CreateUsagePlanKeyCommand({ usagePlanId: plan.id, keyId: key.id, keyType: "API_KEY" }),
      )
      expect(planKey).toMatchObject({ id: key.id, type: "API_KEY", value: key.value })
      expect((await client.send(new GetApiKeyCommand({ apiKey: key.id }))).value).toBeUndefined()
      expect(
        (await client.send(new GetApiKeysCommand({ includeValues: true }))).items?.[0]?.value,
      ).toBe(key.value)

      const url = `${server.url}/restapis/${api.id}/prod/_user_request_/orders/7`
      const forbidden = await fetch(url)
      expect(forbidden.status).toBe(403)
      expect(await forbidden.json()).toEqual({ message: "Forbidden" })
      const served = await fetch(url, { headers: { "x-api-key": key.value as string } })
      expect(served.status).toBe(200)
      expect(await served.json()).toEqual({ functionName: FN, id: "7" })
      expect(events[0]).toMatchObject({
        resource: "/orders/{id}",
        path: "/orders/7",
        httpMethod: "GET",
      })
    } finally {
      client.destroy()
      await server.close()
    }
  })

  test("errors surface as the SDK's modelled exceptions", async () => {
    const server = await createServer()
    const client = clientFor(server.url)
    try {
      await expect(
        client.send(new GetRestApiCommand({ restApiId: "missing" })),
      ).rejects.toMatchObject({
        name: "NotFoundException",
        $metadata: { httpStatusCode: 404 },
      })
      const api = await client.send(new CreateRestApiCommand({ name: "dup" }))
      const root = (await client.send(new GetResourcesCommand({ restApiId: api.id }))).items?.[0]
      await client.send(
        new CreateResourceCommand({ restApiId: api.id, parentId: root?.id, pathPart: "a" }),
      )
      await expect(
        client.send(
          new CreateResourceCommand({ restApiId: api.id, parentId: root?.id, pathPart: "a" }),
        ),
      ).rejects.toMatchObject({ name: "ConflictException" })
      await expect(
        client.send(new CreateDeploymentCommand({ restApiId: api.id, stageName: "prod" })),
      ).rejects.toMatchObject({ name: "BadRequestException" })
      await expect(
        client.send(new DeleteRestApiCommand({ restApiId: api.id })),
      ).rejects.toMatchObject({
        name: "UnknownOperationException",
      })
    } finally {
      client.destroy()
      await server.close()
    }
  })
})
