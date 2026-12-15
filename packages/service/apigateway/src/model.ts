/** Stored API Gateway (REST, v1) records. Public shapes drop the bookkeeping fields. */

/**
 * Dispatches an `AWS_PROXY` integration to a Lambda function. Services never import each
 * other: pass the Lambda emulator's `lambdaInvoker(runtime)` (or any function of this shape)
 * as `createRuntime({ invokeLambda })`. `functionName` is the function ARN taken from the
 * integration uri.
 */
export type InvokeLambda = (input: {
  functionName: string
  payload: unknown
  invocationType?: "RequestResponse" | "Event"
}) => Promise<{ statusCode: number; payload: unknown; functionError?: string }>

export type Integration = {
  type: string
  httpMethod: string
  uri: string
  passthroughBehavior: string
  timeoutInMillis: number
  cacheNamespace: string
  cacheKeyParameters: string[]
  connectionType: string
}

export type Method = {
  httpMethod: string
  authorizationType: string
  apiKeyRequired: boolean
  requestParameters?: Record<string, boolean>
  operationName?: string
  methodIntegration?: Integration
}

export type Resource = {
  id: string
  restApiId: string
  parentId?: string
  pathPart?: string
  path: string
  resourceMethods?: Record<string, Method>
}

export type RestApi = {
  id: string
  name: string
  description?: string
  createdDate: number
  apiKeySource: string
  endpointConfiguration: { types: string[] }
  binaryMediaTypes?: string[]
  disableExecuteApiEndpoint: boolean
  rootResourceId: string
  tags?: Record<string, string>
}

/** What a deployment froze: the routes a stage serves until it points at another deployment. */
export type DeploymentSnapshot = { resources: Resource[]; binaryMediaTypes: string[] }

export type Deployment = {
  id: string
  restApiId: string
  description?: string
  createdDate: number
  snapshot: DeploymentSnapshot
}

export type Stage = {
  restApiId: string
  stageName: string
  deploymentId: string
  description?: string
  variables?: Record<string, string>
  createdDate: number
  lastUpdatedDate: number
}

export type ApiKey = {
  id: string
  value: string
  name?: string
  description?: string
  enabled: boolean
  createdDate: number
  lastUpdatedDate: number
  stageKeys: string[]
  customerId?: string
  tags?: Record<string, string>
}

export type ApiStage = { apiId: string; stage: string }

export type UsagePlan = {
  id: string
  name: string
  description?: string
  apiStages: ApiStage[]
  throttle?: unknown
  quota?: unknown
  tags?: Record<string, string>
}

export type UsagePlanKey = { usagePlanId: string; keyId: string }

/** One route of {@link RestApiSpec}: a method on a resource path, proxied to a Lambda function. */
export type RouteSpec = {
  /** `GET`, `POST`, … or `ANY`. */
  method: string
  /** Resource path such as `/pets/{id}` or `/{proxy+}`; `/` is the root resource. */
  path: string
  /** Lambda function ARN; becomes the `AWS_PROXY` integration uri. */
  functionArn: string
  apiKeyRequired?: boolean
  timeoutInMillis?: number
}

/** Everything {@link ApigatewayAPI.registerApi} builds in one call. */
export type RestApiSpec = {
  name: string
  /** Stage to deploy. Default `test`. */
  stage?: string
  stageVariables?: Record<string, string>
  binaryMediaTypes?: string[]
  routes: RouteSpec[]
  /** Enabled keys, attached through one usage plan to this API's stage. */
  apiKeys?: Array<{ name?: string; value?: string }>
}

export type RegisteredApi = {
  restApiId: string
  rootResourceId: string
  stage: string
  deploymentId: string
  /** Data-plane path prefix: append the resource path, e.g. `${invokePath}/pets/7`. */
  invokePath: string
  /** Resource ids by path. */
  resources: Record<string, string>
  apiKeys: Array<{ id: string; name?: string; value: string }>
  usagePlanId?: string
}
