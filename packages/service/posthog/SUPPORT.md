# PostHog feature flags, capture and management API (emulates subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **24**
- supported by the emulator: **24**
- parity enabled: **24**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `EvaluateFlags` | `POST /flags` | ✅ supported | ✅ | Person-property conditions and SDK bucketing. Snapshot evaluation is a best guess without live oracle verification. |
| `Decide` | `POST /decide` | ✅ supported | ✅ |  |
| `GetArrayScript` | `GET /array/{token}/array.js` | ✅ supported | ✅ |  |
| `GetRemoteConfig` | `GET /array/{token}/config` | ✅ supported | ✅ |  |
| `GetRemoteConfigScript` | `GET /array/{token}/config.js` | ✅ supported | ✅ |  |
| `CaptureBatch` | `POST /batch` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `CaptureEvent` | `POST /e` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `CaptureEventV0` | `POST /i/v0/e` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `CaptureRecording` | `POST /s` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetRecorderScript` | `GET /static/recorder.js` | ✅ supported | ✅ |  |
| `GetStaticScript` | `GET /static/{script}` | ✅ supported | ✅ |  |
| `GetVersionedRecorderScript` | `GET /static/{version}/recorder.js` | ✅ supported | ✅ |  |
| `GetVersionedStaticScript` | `GET /static/{version}/{script}` | ✅ supported | ✅ |  |
| `ListSurveys` | `GET /api/surveys` | ✅ supported | ✅ |  |
| `ListWebExperiments` | `GET /api/web_experiments` | ✅ supported | ✅ |  |
| `ListFeatureFlags` | `GET /api/projects/{projectId}/feature_flags` | ✅ supported | ✅ |  |
| `CreateFeatureFlag` | `POST /api/projects/{projectId}/feature_flags` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetFeatureFlag` | `GET /api/projects/{projectId}/feature_flags/{flagId}` | ✅ supported | ✅ |  |
| `UpdateFeatureFlag` | `PATCH /api/projects/{projectId}/feature_flags/{flagId}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListExperiments` | `GET /api/projects/{projectId}/experiments` | ✅ supported | ✅ |  |
| `CreateExperiment` | `POST /api/projects/{projectId}/experiments` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetExperiment` | `GET /api/projects/{projectId}/experiments/{experimentId}` | ✅ supported | ✅ |  |
| `UpdateExperiment` | `PATCH /api/projects/{projectId}/experiments/{experimentId}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `RunQuery` | `POST /api/projects/{projectId}/query` | ✅ supported | ✅ |  |
