# Formbricks client + management API (emulates subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **12**
- supported by the emulator: **12**
- parity enabled: **12**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `GetEnvironmentState` | `GET /api/v1/client/{workspaceId}/environment` | ✅ supported | ✅ |  |
| `PreflightEnvironmentState` | `OPTIONS /api/v1/client/{workspaceId}/environment` | ✅ supported | ✅ |  |
| `CreateClientResponseV1` | `POST /api/v1/client/{workspaceId}/responses` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `PreflightClientResponseV1` | `OPTIONS /api/v1/client/{workspaceId}/responses` | ✅ supported | ✅ |  |
| `CreateClientResponse` | `POST /api/v2/client/{workspaceId}/responses` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `PreflightClientResponse` | `OPTIONS /api/v2/client/{workspaceId}/responses` | ✅ supported | ✅ |  |
| `ListResponses` | `GET /api/v1/management/responses` | ✅ supported | ✅ |  |
| `GetResponse` | `GET /api/v1/management/responses/{responseId}` | ✅ supported | ✅ |  |
| `ListSurveys` | `GET /api/v1/management/surveys` | ✅ supported | ✅ |  |
| `CreateSurvey` | `POST /api/v1/management/surveys` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetSurvey` | `GET /api/v1/management/surveys/{surveyId}` | ✅ supported | ✅ |  |
| `GetWidgetScript` | `GET /js/formbricks.umd.cjs` | ✅ supported | ✅ |  |
