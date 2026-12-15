import {
  AwsError,
  type AwsInput,
  type AwsOperation,
  AwsProtocolAPI,
  type AwsProtocolOptions,
  awsRecord,
  Collection,
} from "@crvouga/emulates-service"
import { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
import type {
  ApiKey,
  ApiStage,
  Deployment,
  Integration,
  InvokeLambda,
  Method,
  RegisteredApi,
  Resource,
  RestApi,
  RestApiSpec,
  Stage,
  UsagePlan,
  UsagePlanKey,
} from "./model.js"
import { proxyEvent, proxyResponse } from "./proxy.js"
import { GREEDY_PART, matchRoute, PATH_PART, VARIABLE_PART } from "./routing.js"

export { type HttpLambdaInvokerOptions, httpLambdaInvoker } from "./lambda-http.js"
export type {
  ApiKey,
  Deployment,
  Integration,
  InvokeLambda,
  Method,
  RegisteredApi,
  Resource,
  RestApi,
  RestApiSpec,
  RouteSpec,
  Stage,
  UsagePlan,
} from "./model.js"
export { matchRoute } from "./routing.js"
export type { Runtime, RuntimeOptions } from "./runtime.js"
export { createRuntime } from "./runtime.js"
export { document, operationIds, supportedOperationIds }

/** API Gateway's default (and, for edge-optimized APIs, maximum) integration timeout. */
export const INTEGRATION_TIMEOUT_MS = 29_000
/** How often a pending integration re-reads the shared clock for its deadline (wall ms). */
export const TIMEOUT_POLL_MS = 10
/** The data-plane URL form: `/restapis/{restApiId}/{stage}/_user_request_/{path}`. */
export const USER_REQUEST = "_user_request_"

export type APIOptions = AwsProtocolOptions & { invokeLambda?: InvokeLambda }

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ANY"]
const LAMBDA_URI =
  /^arn:aws:apigateway:[a-z0-9-]+:lambda:path\/2015-03-31\/functions\/(arn:aws[a-z-]*:lambda:[^/]+)\/invocations$/
const IMPLEMENTED = new Set([
  "CreateRestApi",
  "GetRestApi",
  "GetRestApis",
  "GetResources",
  "GetResource",
  "CreateResource",
  "PutMethod",
  "GetMethod",
  "PutIntegration",
  "GetIntegration",
  "CreateDeployment",
  "CreateStage",
  "GetStage",
  "CreateApiKey",
  "GetApiKey",
  "GetApiKeys",
  "CreateUsagePlan",
  "CreateUsagePlanKey",
])

const badRequest = (message: string) => new AwsError("BadRequestException", message, 400)
const notFound = (message: string) => new AwsError("NotFoundException", message, 404)
const conflict = (message: string) => new AwsError("ConflictException", message, 409)
const nullValue = (operation: string, field: string) =>
  badRequest(
    `1 validation error detected: Value null at '${operation}Input.${field}' failed to satisfy constraint: Member must not be null`,
  )
const text = (input: AwsInput, key: string) =>
  typeof input[key] === "string" ? (input[key] as string) : undefined
const stringMap = (value: unknown): Record<string, string> | undefined => {
  const entries = Object.entries(awsRecord(value)).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  )
  return entries.length ? Object.fromEntries(entries) : undefined
}
const flag = (value: unknown) => value === true || value === "true"
const decode = (value: string) => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

type Result = { status: number; body: unknown }

export class ApigatewayAPI extends AwsProtocolAPI {
  private readonly invokeLambda: InvokeLambda | undefined
  readonly restApis: Collection<RestApi>
  readonly resources: Collection<Resource>
  readonly deployments: Collection<Deployment>
  readonly stages: Collection<Stage>
  readonly apiKeys: Collection<ApiKey>
  readonly usagePlans: Collection<UsagePlan>
  readonly usagePlanKeys: Collection<UsagePlanKey>
  constructor(options: APIOptions = {}) {
    const { invokeLambda, ...rest } = options
    super("apigateway", rest)
    this.invokeLambda = invokeLambda
    const table = <T>(name: string) =>
      new Collection<T>(this.sqlite, this.namespace, `apigateway_${name}`)
    this.restApis = table("restapis")
    this.resources = table("resources")
    this.deployments = table("deployments")
    this.stages = table("stages")
    this.apiKeys = table("apikeys")
    this.usagePlans = table("usageplans")
    this.usagePlanKeys = table("usageplankeys")
  }

  // ---------------------------------------------------------------- management plane

  override route(method: string, pathname: string) {
    const parts = pathname.split("/").filter(Boolean).map(decode)
    const [root, id, sub, subId, leaf, leafId, tail] = parts
    const by = (map: Record<string, string>) => map[method]
    let operation: string | undefined
    const params: AwsInput = {}
    if (root === "restapis") {
      if (id !== undefined) params.restapi_id = id
      if (parts.length === 1) operation = by({ GET: "GetRestApis", POST: "CreateRestApi" })
      else if (parts.length === 2)
        operation = by({ GET: "GetRestApi", PATCH: "UpdateRestApi", DELETE: "DeleteRestApi" })
      else if (sub === "resources") {
        if (subId !== undefined) params.resource_id = subId
        if (leafId !== undefined) params.http_method = leafId
        if (parts.length === 3) operation = by({ GET: "GetResources" })
        else if (parts.length === 4)
          operation = by({
            GET: "GetResource",
            POST: "CreateResource",
            PATCH: "UpdateResource",
            DELETE: "DeleteResource",
          })
        else if (leaf === "methods" && parts.length === 6)
          operation = by({
            PUT: "PutMethod",
            GET: "GetMethod",
            PATCH: "UpdateMethod",
            DELETE: "DeleteMethod",
          })
        else if (leaf === "methods" && tail === "integration" && parts.length === 7)
          operation = by({
            PUT: "PutIntegration",
            GET: "GetIntegration",
            PATCH: "UpdateIntegration",
            DELETE: "DeleteIntegration",
          })
      } else if (sub === "deployments") {
        if (subId !== undefined) params.deployment_id = subId
        operation =
          parts.length === 3
            ? by({ POST: "CreateDeployment", GET: "GetDeployments" })
            : parts.length === 4
              ? by({ GET: "GetDeployment", DELETE: "DeleteDeployment", PATCH: "UpdateDeployment" })
              : undefined
      } else if (sub === "stages") {
        if (subId !== undefined) params.stage_name = subId
        operation =
          parts.length === 3
            ? by({ POST: "CreateStage", GET: "GetStages" })
            : parts.length === 4
              ? by({ GET: "GetStage", DELETE: "DeleteStage", PATCH: "UpdateStage" })
              : undefined
      }
    } else if (root === "apikeys") {
      if (id !== undefined) params.api_Key = id
      operation =
        parts.length === 1
          ? by({ POST: "CreateApiKey", GET: "GetApiKeys" })
          : parts.length === 2
            ? by({ GET: "GetApiKey", PATCH: "UpdateApiKey", DELETE: "DeleteApiKey" })
            : undefined
    } else if (root === "usageplans") {
      if (id !== undefined) params.usageplanId = id
      if (subId !== undefined) params.keyId = subId
      if (parts.length === 1) operation = by({ POST: "CreateUsagePlan", GET: "GetUsagePlans" })
      else if (parts.length === 2)
        operation = by({ GET: "GetUsagePlan", PATCH: "UpdateUsagePlan", DELETE: "DeleteUsagePlan" })
      else if (sub === "keys")
        operation =
          parts.length === 3
            ? by({ POST: "CreateUsagePlanKey", GET: "GetUsagePlanKeys" })
            : parts.length === 4
              ? by({ GET: "GetUsagePlanKey", DELETE: "DeleteUsagePlanKey" })
              : undefined
    }
    return operation ? { operation, params } : undefined
  }

  async dispatch({ operation, input }: AwsOperation): Promise<Response> {
    const { status, body } = this.operate(operation, input)
    const requestId = this.ids.next("req-", 32)
    return new Response(status === 202 ? null : JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        "x-amzn-requestid": requestId,
      },
    })
  }

  /** Run one management operation on plain input, as the wire transport and admin do. */
  operate(operation: string, input: AwsInput): Result {
    if (!IMPLEMENTED.has(operation)) return this.unsupported(operation)
    const ok = (body: unknown): Result => ({ status: 200, body })
    const created = (body: unknown): Result => ({ status: 201, body })
    switch (operation) {
      case "CreateRestApi":
        return created(this.publicApi(this.createRestApi(input)))
      case "GetRestApi":
        return ok(this.publicApi(this.restApi(input)))
      case "GetRestApis":
        return ok(
          this.page(
            this.restApis.list({ order: "oldest" }).map(({ value }) => this.publicApi(value)),
            input,
          ),
        )
      case "GetResources": {
        const api = this.restApi(input)
        const embed = String(input.embed ?? "")
          .split(",")
          .includes("methods")
        return ok(
          this.page(
            this.apiResources(api.id).map((resource) => this.publicResource(resource, embed)),
            input,
          ),
        )
      }
      case "GetResource":
        return ok(
          this.publicResource(
            this.resource(this.restApi(input).id, input),
            String(input.embed ?? "").includes("methods"),
          ),
        )
      case "CreateResource":
        return created(this.publicResource(this.createResource(input), false))
      case "PutMethod":
        return created(this.putMethod(input))
      case "GetMethod":
        return ok(this.method(input).method)
      case "PutIntegration":
        return created(this.putIntegration(input))
      case "GetIntegration": {
        const integration = this.method(input).method.methodIntegration
        if (!integration) throw notFound("Invalid Integration identifier specified")
        return ok(integration)
      }
      case "CreateDeployment":
        return created(this.publicDeployment(this.createDeployment(input)))
      case "CreateStage":
        return created(this.publicStage(this.createStage(input)))
      case "GetStage": {
        const api = this.restApi(input)
        const stage = this.stages.get(`${api.id}/${String(input.stage_name)}`)
        if (!stage) throw notFound("Invalid Stage identifier specified")
        return ok(this.publicStage(stage))
      }
      case "CreateApiKey":
        return created(this.createApiKey(input))
      case "GetApiKey":
        return ok(this.publicKey(this.apiKey(String(input.api_Key)), flag(input.includeValue)))
      case "GetApiKeys": {
        const prefix = text(input, "nameQuery") ?? ""
        return ok(
          this.page(
            this.apiKeys
              .list({ order: "oldest", where: (key) => (key.name ?? "").startsWith(prefix) })
              .map(({ value }) => this.publicKey(value, flag(input.includeValues))),
            input,
          ),
        )
      }
      case "CreateUsagePlan":
        return created(this.createUsagePlan(input))
      case "CreateUsagePlanKey":
        return created(this.createUsagePlanKey(input))
    }
    return this.unsupported(operation)
  }

  private newId(kind: string, length: number) {
    return this.ids
      .next(`${kind}:`, length)
      .slice(kind.length + 1)
      .toLowerCase()
  }
  private seconds() {
    return Math.floor(this.now() / 1000)
  }
  private page<T>(values: T[], input: AwsInput) {
    const offset = input.position === undefined ? 0 : Number(input.position)
    const limit = input.limit === undefined ? 25 : Number(input.limit)
    if (!Number.isInteger(offset) || offset < 0) throw badRequest("Invalid position specified")
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      throw badRequest("Invalid limit specified; the limit must be between 1 and 500")
    const item = values.slice(offset, offset + limit)
    return {
      item,
      ...(offset + limit < values.length ? { position: String(offset + limit) } : {}),
    }
  }

  private restApi(input: AwsInput) {
    const id = String(input.restapi_id ?? "")
    const api = this.restApis.get(id)
    if (!api) throw notFound(`Invalid API identifier specified ${this.accountId}:${id}`)
    return api
  }
  private publicApi(api: RestApi) {
    return api
  }
  private apiResources(restApiId: string) {
    return this.resources
      .list({ order: "oldest", where: (resource) => resource.restApiId === restApiId })
      .map(({ value }) => value)
  }
  private resource(restApiId: string, input: AwsInput) {
    const resource = this.resources.get(`${restApiId}/${String(input.resource_id ?? "")}`)
    if (!resource) throw notFound("Invalid Resource identifier specified")
    return resource
  }
  private publicResource(resource: Resource, embedMethods: boolean) {
    const { restApiId: _api, resourceMethods, ...rest } = resource
    if (!resourceMethods || !Object.keys(resourceMethods).length) return rest
    return {
      ...rest,
      resourceMethods: embedMethods
        ? resourceMethods
        : Object.fromEntries(Object.keys(resourceMethods).map((name) => [name, {}])),
    }
  }

  private createRestApi(input: AwsInput) {
    const name = text(input, "name")
    if (!name) throw nullValue("createRestApi", "name")
    if (input.cloneFrom !== undefined)
      throw badRequest("emulates: cloneFrom is not modelled by this emulator")
    const id = this.newId("restapi", 10)
    const rootResourceId = this.newId("root", 10)
    const endpoint = awsRecord(input.endpointConfiguration)
    const types = Array.isArray(endpoint.types) ? endpoint.types.map(String) : ["EDGE"]
    const binaryMediaTypes = Array.isArray(input.binaryMediaTypes)
      ? input.binaryMediaTypes.map(String)
      : undefined
    const description = text(input, "description")
    const tags = stringMap(input.tags)
    const api: RestApi = {
      id,
      name,
      ...(description !== undefined ? { description } : {}),
      createdDate: this.seconds(),
      apiKeySource: text(input, "apiKeySource") ?? "HEADER",
      endpointConfiguration: { types },
      ...(binaryMediaTypes?.length ? { binaryMediaTypes } : {}),
      disableExecuteApiEndpoint: flag(input.disableExecuteApiEndpoint),
      rootResourceId,
      ...(tags ? { tags } : {}),
    }
    this.restApis.insert(id, api)
    this.resources.insert(`${id}/${rootResourceId}`, {
      id: rootResourceId,
      restApiId: id,
      path: "/",
    })
    return api
  }

  private createResource(input: AwsInput) {
    const api = this.restApi(input)
    const parentId = String(input.resource_id ?? "")
    const parent = this.resources.get(`${api.id}/${parentId}`)
    if (!parent) throw notFound("Invalid Resource identifier specified")
    const pathPart = text(input, "pathPart")
    if (pathPart === undefined) throw nullValue("createResource", "pathPart")
    if (!PATH_PART.test(pathPart))
      throw badRequest(
        "Resource's path part only allow a-zA-Z0-9._- and curly braces at the beginning and the end and an optional plus sign before the closing brace.",
      )
    if (GREEDY_PART.test(parent.pathPart ?? ""))
      throw badRequest(
        `Cannot create a child of a resource with a greedy path variable: ${parent.pathPart}`,
      )
    const siblings = this.apiResources(api.id).filter((resource) => resource.parentId === parent.id)
    if (siblings.some((sibling) => sibling.pathPart === pathPart))
      throw conflict(`Another resource with the same parent already has this name: ${pathPart}`)
    const variable = (part: string | undefined) =>
      VARIABLE_PART.test(part ?? "") || GREEDY_PART.test(part ?? "")
    const sibling = siblings.find((each) => variable(each.pathPart))
    if (variable(pathPart) && sibling)
      throw badRequest(
        `A sibling (${sibling.pathPart}) of this resource already has a variable path part -- only one is allowed`,
      )
    const id = this.newId("resource", 6)
    const resource: Resource = {
      id,
      restApiId: api.id,
      parentId: parent.id,
      pathPart,
      path: parent.path === "/" ? `/${pathPart}` : `${parent.path}/${pathPart}`,
    }
    this.resources.insert(`${api.id}/${id}`, resource)
    return resource
  }

  private method(input: AwsInput) {
    const api = this.restApi(input)
    const resource = this.resource(api.id, input)
    const httpMethod = String(input.http_method ?? "").toUpperCase()
    const method = resource.resourceMethods?.[httpMethod]
    if (!method) throw notFound("Invalid Method identifier specified")
    return { api, resource, method, httpMethod }
  }

  private putMethod(input: AwsInput): Method {
    const api = this.restApi(input)
    const resource = this.resource(api.id, input)
    const httpMethod = String(input.http_method ?? "").toUpperCase()
    if (!HTTP_METHODS.includes(httpMethod)) throw badRequest("Invalid HttpMethod specified")
    const authorizationType = text(input, "authorizationType")
    if (!authorizationType) throw nullValue("putMethod", "authorizationType")
    if (authorizationType !== "NONE")
      throw badRequest(
        `emulates: authorizationType ${authorizationType} is not modelled; only NONE is supported`,
      )
    if (resource.resourceMethods?.[httpMethod])
      throw conflict("Method already exists for this resource")
    const requestParameters = awsRecord(input.requestParameters)
    const operationName = text(input, "operationName")
    const method: Method = {
      httpMethod,
      authorizationType,
      apiKeyRequired: flag(input.apiKeyRequired),
      ...(Object.keys(requestParameters).length
        ? {
            requestParameters: Object.fromEntries(
              Object.entries(requestParameters).map(([key, value]) => [key, value === true]),
            ),
          }
        : {}),
      ...(operationName !== undefined ? { operationName } : {}),
    }
    this.resources.update(`${api.id}/${resource.id}`, {
      ...resource,
      resourceMethods: { ...resource.resourceMethods, [httpMethod]: method },
    })
    return method
  }

  private putIntegration(input: AwsInput): Integration {
    const { api, resource, method, httpMethod } = this.method(input)
    const type = text(input, "type")
    if (!type) throw nullValue("putIntegration", "type")
    if (type !== "AWS_PROXY")
      throw badRequest(
        `emulates: integration type ${type} is not modelled; only AWS_PROXY to Lambda is supported`,
      )
    const integrationMethod = text(input, "httpMethod")
    if (!integrationMethod) throw badRequest("Enumeration value for HttpMethod must be non-empty")
    const uri = text(input, "uri")
    if (!uri)
      throw badRequest(
        "Integrations of type 'AWS_PROXY' currently only supports Lambda function and Firehose stream invocations.",
      )
    if (!LAMBDA_URI.test(uri))
      throw badRequest(
        "emulates: AWS_PROXY uri must be arn:aws:apigateway:<region>:lambda:path/2015-03-31/functions/<function arn>/invocations",
      )
    const timeout =
      input.timeoutInMillis === undefined ? INTEGRATION_TIMEOUT_MS : Number(input.timeoutInMillis)
    if (!Number.isInteger(timeout) || timeout < 50 || timeout > INTEGRATION_TIMEOUT_MS)
      throw badRequest("Timeout should be between 50 ms and 29000 ms")
    const integration: Integration = {
      type,
      httpMethod: integrationMethod.toUpperCase(),
      uri,
      passthroughBehavior: text(input, "passthroughBehavior") ?? "WHEN_NO_MATCH",
      timeoutInMillis: timeout,
      cacheNamespace: text(input, "cacheNamespace") ?? resource.id,
      cacheKeyParameters: Array.isArray(input.cacheKeyParameters)
        ? input.cacheKeyParameters.map(String)
        : [],
      connectionType: "INTERNET",
    }
    this.resources.update(`${api.id}/${resource.id}`, {
      ...resource,
      resourceMethods: {
        ...resource.resourceMethods,
        [httpMethod]: { ...method, methodIntegration: integration },
      },
    })
    return integration
  }

  private createDeployment(input: AwsInput) {
    const api = this.restApi(input)
    const resources = this.apiResources(api.id)
    const methods = resources.flatMap((resource) => Object.values(resource.resourceMethods ?? {}))
    if (!methods.length) throw badRequest("The REST API doesn't contain any methods")
    if (methods.some((method) => !method.methodIntegration))
      throw badRequest("No integration defined for method")
    const id = this.newId("deployment", 6)
    const description = text(input, "description")
    const deployment: Deployment = {
      id,
      restApiId: api.id,
      ...(description !== undefined ? { description } : {}),
      createdDate: this.seconds(),
      snapshot: { resources, binaryMediaTypes: api.binaryMediaTypes ?? [] },
    }
    this.deployments.insert(`${api.id}/${id}`, deployment)
    const stageName = text(input, "stageName")
    if (stageName) {
      const prior = this.stages.get(`${api.id}/${stageName}`)
      const variables = stringMap(input.variables) ?? prior?.variables
      const stageDescription = text(input, "stageDescription") ?? prior?.description
      this.stages.insert(`${api.id}/${stageName}`, {
        restApiId: api.id,
        stageName,
        deploymentId: id,
        ...(stageDescription !== undefined ? { description: stageDescription } : {}),
        ...(variables ? { variables } : {}),
        createdDate: prior?.createdDate ?? this.seconds(),
        lastUpdatedDate: this.seconds(),
      })
    }
    return deployment
  }
  private publicDeployment(deployment: Deployment) {
    const { restApiId: _api, snapshot: _snapshot, ...rest } = deployment
    return rest
  }

  private createStage(input: AwsInput) {
    const api = this.restApi(input)
    const stageName = text(input, "stageName")
    if (!stageName) throw nullValue("createStage", "stageName")
    const deploymentId = text(input, "deploymentId")
    if (!deploymentId) throw nullValue("createStage", "deploymentId")
    if (!this.deployments.has(`${api.id}/${deploymentId}`))
      throw notFound("Invalid Deployment identifier specified")
    if (this.stages.has(`${api.id}/${stageName}`)) throw conflict("Stage already exists")
    const description = text(input, "description")
    const variables = stringMap(input.variables)
    const stage: Stage = {
      restApiId: api.id,
      stageName,
      deploymentId,
      ...(description !== undefined ? { description } : {}),
      ...(variables ? { variables } : {}),
      createdDate: this.seconds(),
      lastUpdatedDate: this.seconds(),
    }
    this.stages.insert(`${api.id}/${stageName}`, stage)
    return stage
  }
  private publicStage(stage: Stage) {
    const { restApiId: _api, ...rest } = stage
    return {
      ...rest,
      cacheClusterEnabled: false,
      cacheClusterStatus: "NOT_AVAILABLE",
      methodSettings: {},
      tracingEnabled: false,
    }
  }

  private apiKey(id: string) {
    const key = this.apiKeys.get(id)
    if (!key) throw notFound("Invalid API Key identifier specified")
    return key
  }
  private publicKey(key: ApiKey, includeValue: boolean) {
    const { value, ...rest } = key
    return includeValue ? { ...rest, value } : rest
  }
  private createApiKey(input: AwsInput) {
    const given = text(input, "value")
    if (given !== undefined && given.length < 20)
      throw badRequest("API Key value should be at least 20 characters")
    if (given !== undefined && this.apiKeys.list({ where: (key) => key.value === given }).length)
      throw conflict("API Key already exists")
    const id = this.newId("apikey", 10)
    const name = text(input, "name")
    const description = text(input, "description")
    const customerId = text(input, "customerId")
    const tags = stringMap(input.tags)
    const stageKeys = Array.isArray(input.stageKeys)
      ? input.stageKeys.map((entry) => {
          const stageKey = awsRecord(entry)
          return `${String(stageKey.restApiId)}/${String(stageKey.stageName)}`
        })
      : []
    const key: ApiKey = {
      id,
      value: given ?? this.ids.next("apikey-value:", 40).slice("apikey-value:".length),
      ...(name !== undefined ? { name } : {}),
      ...(description !== undefined ? { description } : {}),
      enabled: flag(input.enabled),
      createdDate: this.seconds(),
      lastUpdatedDate: this.seconds(),
      stageKeys,
      ...(customerId !== undefined ? { customerId } : {}),
      ...(tags ? { tags } : {}),
    }
    this.apiKeys.insert(id, key)
    return key
  }

  private createUsagePlan(input: AwsInput) {
    const name = text(input, "name")
    if (!name) throw nullValue("createUsagePlan", "name")
    const apiStages: ApiStage[] = (Array.isArray(input.apiStages) ? input.apiStages : []).map(
      (entry) => {
        const given = awsRecord(entry)
        const apiStage = { apiId: String(given.apiId ?? ""), stage: String(given.stage ?? "") }
        if (!this.stages.has(`${apiStage.apiId}/${apiStage.stage}`))
          throw badRequest(
            `Invalid API Stage {api: ${apiStage.apiId}, stage: ${apiStage.stage}} specified for usageplan`,
          )
        return apiStage
      },
    )
    const id = this.newId("usageplan", 6)
    const description = text(input, "description")
    const tags = stringMap(input.tags)
    const plan: UsagePlan = {
      id,
      name,
      ...(description !== undefined ? { description } : {}),
      apiStages,
      ...(input.throttle !== undefined ? { throttle: input.throttle } : {}),
      ...(input.quota !== undefined ? { quota: input.quota } : {}),
      ...(tags ? { tags } : {}),
    }
    this.usagePlans.insert(id, plan)
    return plan
  }

  private createUsagePlanKey(input: AwsInput) {
    const planId = String(input.usageplanId ?? "")
    if (!this.usagePlans.has(planId)) throw notFound("Invalid Usage Plan ID specified")
    const keyId = text(input, "keyId")
    if (!keyId) throw nullValue("createUsagePlanKey", "keyId")
    const keyType = text(input, "keyType")
    if (!keyType) throw nullValue("createUsagePlanKey", "keyType")
    if (keyType !== "API_KEY") throw badRequest(`Invalid key type ${keyType} specified`)
    const key = this.apiKey(keyId)
    if (this.usagePlanKeys.has(`${planId}/${keyId}`))
      throw conflict(`Usage Plan ${planId} already contains API Key ${keyId}`)
    this.usagePlanKeys.insert(`${planId}/${keyId}`, { usagePlanId: planId, keyId })
    return {
      id: key.id,
      type: "API_KEY",
      ...(key.name ? { name: key.name } : {}),
      value: key.value,
    }
  }

  // ---------------------------------------------------------------- programmatic setup

  /**
   * Create a REST API, its resources, `AWS_PROXY` methods, a deployment, a stage and (when
   * `apiKeys` is given) enabled keys on a usage plan, in one call. Every step runs through the
   * same operations the wire API uses, so the result is indistinguishable from SDK setup.
   */
  registerApi(spec: RestApiSpec): RegisteredApi {
    if (!spec || typeof spec.name !== "string" || !spec.name)
      throw badRequest("emulates: name is required")
    if (!Array.isArray(spec.routes) || !spec.routes.length)
      throw badRequest("emulates: routes must list at least one route")
    const stage = spec.stage ?? "test"
    const api = this.createRestApi({
      name: spec.name,
      ...(spec.binaryMediaTypes ? { binaryMediaTypes: spec.binaryMediaTypes } : {}),
    })
    const ids: Record<string, string> = { "/": api.rootResourceId }
    const resourceFor = (path: string) => {
      const parts = path.split("/").filter(Boolean)
      let current = "/"
      for (const part of parts) {
        const next = current === "/" ? `/${part}` : `${current}/${part}`
        ids[next] ??= this.createResource({
          restapi_id: api.id,
          resource_id: ids[current],
          pathPart: part,
        }).id
        current = next
      }
      return ids[current] as string
    }
    for (const route of spec.routes) {
      const resourceId = resourceFor(route.path)
      const keys = { restapi_id: api.id, resource_id: resourceId, http_method: route.method }
      this.putMethod({
        ...keys,
        authorizationType: "NONE",
        apiKeyRequired: route.apiKeyRequired === true,
      })
      this.putIntegration({
        ...keys,
        type: "AWS_PROXY",
        httpMethod: "POST",
        uri: `arn:aws:apigateway:${this.region}:lambda:path/2015-03-31/functions/${route.functionArn}/invocations`,
        ...(route.timeoutInMillis !== undefined ? { timeoutInMillis: route.timeoutInMillis } : {}),
      })
    }
    const deployment = this.createDeployment({
      restapi_id: api.id,
      stageName: stage,
      ...(spec.stageVariables ? { variables: spec.stageVariables } : {}),
    })
    const apiKeys = (spec.apiKeys ?? []).map((given) =>
      this.createApiKey({ ...given, enabled: true }),
    )
    const plan = apiKeys.length
      ? this.createUsagePlan({ name: `${spec.name}-plan`, apiStages: [{ apiId: api.id, stage }] })
      : undefined
    if (plan)
      for (const key of apiKeys)
        this.createUsagePlanKey({ usageplanId: plan.id, keyId: key.id, keyType: "API_KEY" })
    return {
      restApiId: api.id,
      rootResourceId: api.rootResourceId,
      stage,
      deploymentId: deployment.id,
      invokePath: `/restapis/${api.id}/${stage}/${USER_REQUEST}`,
      resources: ids,
      apiKeys: apiKeys.map((key) => ({
        id: key.id,
        ...(key.name !== undefined ? { name: key.name } : {}),
        value: key.value,
      })),
      ...(plan ? { usagePlanId: plan.id } : {}),
    }
  }

  // ---------------------------------------------------------------- data plane

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const parts = url.pathname.split("/")
    // ["", "restapis", "{id}", "{stage}", "_user_request_", ...path]
    if (parts[1] === "restapis" && parts[4] === USER_REQUEST && parts.length >= 5)
      return this.invoke(
        request,
        url,
        decode(parts[2] as string),
        decode(parts[3] as string),
        `/${parts.slice(5).join("/")}`,
      )
    return super.fetch(request)
  }

  private gatewayError(status: number, message: string, type: string | undefined, reason: string) {
    return new Response(JSON.stringify({ message }), {
      status,
      headers: {
        "content-type": "application/json",
        "x-amzn-requestid": this.uuid(),
        ...(type ? { "x-amzn-errortype": type } : {}),
        "x-emulates-reason": reason,
      },
    })
  }

  private uuid() {
    const hex = Array.from(this.ids.next("uuid:", 32).slice(5), (char) =>
      (char.charCodeAt(0) % 16).toString(16),
    ).join("")
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
  }

  /** The API key presented in `x-api-key` when it is enabled and on a usage plan for the stage. */
  private authorizedKey(request: Request, restApiId: string, stage: string) {
    const value = request.headers.get("x-api-key")
    if (!value) return undefined
    const key = this.apiKeys.list({ where: (each) => each.value === value })[0]?.value
    if (!key?.enabled) return undefined
    const plans = this.usagePlanKeys
      .list({ where: (link) => link.keyId === key.id })
      .map(({ value: link }) => this.usagePlans.get(link.usagePlanId))
    const covered = plans.some((plan) =>
      plan?.apiStages.some((each) => each.apiId === restApiId && each.stage === stage),
    )
    return covered ? key : undefined
  }

  private async invoke(
    request: Request,
    url: URL,
    restApiId: string,
    stageName: string,
    path: string,
  ): Promise<Response> {
    const missingToken = (reason: string) =>
      this.gatewayError(
        403,
        "Missing Authentication Token",
        "MissingAuthenticationTokenException",
        reason,
      )
    const api = this.restApis.get(restApiId)
    if (!api)
      return this.gatewayError(403, "Forbidden", "ForbiddenException", `no REST API ${restApiId}`)
    const stage = this.stages.get(`${restApiId}/${stageName}`)
    if (!stage)
      return this.gatewayError(
        403,
        "Forbidden",
        "ForbiddenException",
        `no stage ${stageName} on ${restApiId}`,
      )
    const deployment = this.deployments.get(`${restApiId}/${stage.deploymentId}`)
    if (!deployment) return missingToken(`stage ${stageName} has no deployment`)
    const match = matchRoute(deployment.snapshot.resources, request.method, path)
    if (!match) return missingToken(`no deployed route for ${request.method} ${path}`)
    let apiKey: ApiKey | undefined
    if (match.method.apiKeyRequired) {
      apiKey = this.authorizedKey(request, restApiId, stageName)
      if (!apiKey)
        return this.gatewayError(
          403,
          "Forbidden",
          "ForbiddenException",
          "x-api-key is missing, disabled, or not on a usage plan for this API stage",
        )
    }
    const integration = match.method.methodIntegration
    const functionName = LAMBDA_URI.exec(integration?.uri ?? "")?.[1]
    const internal = (status: number, reason: string) =>
      this.gatewayError(status, "Internal server error", "InternalServerErrorException", reason)
    if (!integration || !functionName)
      return internal(500, "the method has no Lambda proxy integration")
    const requestId = this.uuid()
    const event = await proxyEvent({
      request,
      url,
      path,
      restApiId,
      stage: stageName,
      stageVariables: stage.variables,
      accountId: this.accountId,
      region: this.region,
      match,
      binaryMediaTypes: deployment.snapshot.binaryMediaTypes,
      requestId,
      extendedRequestId: `${this.ids.next("ext:", 15).slice(4)}=`,
      now: this.now(),
      apiKey,
    })
    if (!this.invokeLambda)
      return internal(
        500,
        "emulates: no Lambda invoker is configured; pass createRuntime({ invokeLambda }) (for example lambdaInvoker(lambdaRuntime) from the Lambda emulator)",
      )
    const invokeLambda = this.invokeLambda
    const outcome = await this.withDeadline(
      () => invokeLambda({ functionName, payload: event, invocationType: "RequestResponse" }),
      integration.timeoutInMillis,
    )
    if (outcome.kind === "timeout")
      return this.gatewayError(
        504,
        "Endpoint request timed out",
        undefined,
        `the integration did not answer within ${integration.timeoutInMillis} ms on the shared clock`,
      )
    if (outcome.kind === "error")
      return internal(500, `the Lambda invoker failed: ${String(outcome.error)}`)
    const result = outcome.value
    if (result.functionError)
      return internal(502, `the function failed (FunctionError: ${result.functionError})`)
    if (result.statusCode < 200 || result.statusCode > 299)
      return internal(500, `the Lambda Invoke call answered ${result.statusCode}`)
    const mapped = proxyResponse(result.payload, requestId)
    if ("malformed" in mapped)
      return internal(502, `malformed Lambda proxy response: ${mapped.malformed}`)
    return mapped.response
  }

  /**
   * Race `work` against a deadline on the shared clock: the namespace clock is re-read every
   * {@link TIMEOUT_POLL_MS} wall milliseconds, and an answer that arrives after the clock
   * passed the deadline also counts as a timeout. Advancing the clock past the deadline while
   * an invocation is pending therefore times it out at once.
   */
  private async withDeadline<T>(
    work: () => Promise<T>,
    timeoutMs: number,
  ): Promise<
    { kind: "value"; value: T } | { kind: "error"; error: unknown } | { kind: "timeout" }
  > {
    const deadline = this.now() + timeoutMs
    let timer: ReturnType<typeof setInterval> | undefined
    const expired = new Promise<{ kind: "timeout" }>((resolve) => {
      timer = setInterval(() => {
        if (this.now() >= deadline) resolve({ kind: "timeout" })
      }, TIMEOUT_POLL_MS)
      ;(timer as { unref?: () => void }).unref?.()
    })
    try {
      const settled = await Promise.race([
        // The deadline is fixed before the invoker runs, so time it spends synchronously counts.
        new Promise<T>((resolve) => resolve(work())).then(
          (value) => ({ kind: "value" as const, value }),
          (error: unknown) => ({ kind: "error" as const, error }),
        ),
        expired,
      ])
      return settled.kind !== "timeout" && this.now() >= deadline ? { kind: "timeout" } : settled
    } finally {
      clearInterval(timer)
    }
  }
}
