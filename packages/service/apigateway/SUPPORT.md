# Amazon API Gateway REST API (emulates subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **49**
- supported by the emulator: **25**
- parity enabled: **0**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `GetRestApis` | `GET /restapis` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `CreateRestApi` | `POST /restapis` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `GetRestApi` | `GET /restapis/{restapi_id}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `DeleteRestApi` | `DELETE /restapis/{restapi_id}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `UpdateRestApi` | `PATCH /restapis/{restapi_id}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `GetResources` | `GET /restapis/{restapi_id}/resources` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `GetResource` | `GET /restapis/{restapi_id}/resources/{resource_id}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `CreateResource` | `POST /restapis/{restapi_id}/resources/{resource_id}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `DeleteResource` | `DELETE /restapis/{restapi_id}/resources/{resource_id}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `UpdateResource` | `PATCH /restapis/{restapi_id}/resources/{resource_id}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `GetMethod` | `GET /restapis/{restapi_id}/resources/{resource_id}/methods/{http_method}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `PutMethod` | `PUT /restapis/{restapi_id}/resources/{resource_id}/methods/{http_method}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `DeleteMethod` | `DELETE /restapis/{restapi_id}/resources/{resource_id}/methods/{http_method}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `UpdateMethod` | `PATCH /restapis/{restapi_id}/resources/{resource_id}/methods/{http_method}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `GetIntegration` | `GET /restapis/{restapi_id}/resources/{resource_id}/methods/{http_method}/integration` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `PutIntegration` | `PUT /restapis/{restapi_id}/resources/{resource_id}/methods/{http_method}/integration` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `DeleteIntegration` | `DELETE /restapis/{restapi_id}/resources/{resource_id}/methods/{http_method}/integration` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `UpdateIntegration` | `PATCH /restapis/{restapi_id}/resources/{resource_id}/methods/{http_method}/integration` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `GetDeployments` | `GET /restapis/{restapi_id}/deployments` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `CreateDeployment` | `POST /restapis/{restapi_id}/deployments` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `GetDeployment` | `GET /restapis/{restapi_id}/deployments/{deployment_id}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `DeleteDeployment` | `DELETE /restapis/{restapi_id}/deployments/{deployment_id}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `UpdateDeployment` | `PATCH /restapis/{restapi_id}/deployments/{deployment_id}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `GetStages` | `GET /restapis/{restapi_id}/stages` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `CreateStage` | `POST /restapis/{restapi_id}/stages` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `GetStage` | `GET /restapis/{restapi_id}/stages/{stage_name}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `DeleteStage` | `DELETE /restapis/{restapi_id}/stages/{stage_name}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `UpdateStage` | `PATCH /restapis/{restapi_id}/stages/{stage_name}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `GetApiKeys` | `GET /apikeys` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `CreateApiKey` | `POST /apikeys` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `GetApiKey` | `GET /apikeys/{api_Key}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `DeleteApiKey` | `DELETE /apikeys/{api_Key}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `UpdateApiKey` | `PATCH /apikeys/{api_Key}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `GetUsagePlans` | `GET /usageplans` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `CreateUsagePlan` | `POST /usageplans` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `GetUsagePlan` | `GET /usageplans/{usageplanId}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `DeleteUsagePlan` | `DELETE /usageplans/{usageplanId}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `UpdateUsagePlan` | `PATCH /usageplans/{usageplanId}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `GetUsagePlanKeys` | `GET /usageplans/{usageplanId}/keys` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `CreateUsagePlanKey` | `POST /usageplans/{usageplanId}/keys` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `GetUsagePlanKey` | `GET /usageplans/{usageplanId}/keys/{keyId}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `DeleteUsagePlanKey` | `DELETE /usageplans/{usageplanId}/keys/{keyId}` | ❌ unsupported | — | Not modelled by this emulator; the request fails with UnknownOperationException. |
| `InvokeGet` | `GET /restapis/{restapi_id}/{stage_name}/_user_request_/{proxy}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `InvokePut` | `PUT /restapis/{restapi_id}/{stage_name}/_user_request_/{proxy}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `InvokePost` | `POST /restapis/{restapi_id}/{stage_name}/_user_request_/{proxy}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `InvokeDelete` | `DELETE /restapis/{restapi_id}/{stage_name}/_user_request_/{proxy}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `InvokeOptions` | `OPTIONS /restapis/{restapi_id}/{stage_name}/_user_request_/{proxy}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `InvokeHead` | `HEAD /restapis/{restapi_id}/{stage_name}/_user_request_/{proxy}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
| `InvokePatch` | `PATCH /restapis/{restapi_id}/{stage_name}/_user_request_/{proxy}` | ✅ supported | ❌ disabled | No live AWS or LocalStack API Gateway oracle run is recorded. |
