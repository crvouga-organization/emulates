# Hermes Agent peer runs (Mockingbird) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **21**
- supported by the emulator: **21**
- parity enabled: **3**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `RunCreate` | `POST /v1/runs` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `RunGet` | `GET /v1/runs/{run_id}` | ✅ supported | ✅ |  |
| `RunStop` | `POST /v1/runs/{run_id}/stop` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `RunEvents` | `GET /v1/runs/{run_id}/events` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `RunApproval` | `POST /v1/runs/{run_id}/approval` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `RunSteer` | `POST /v1/runs/{run_id}/steer` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `RunClarify` | `POST /v1/runs/{run_id}/clarify` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `RunResolveUnknown` | `POST /v1/runs/{run_id}/resolve-unknown` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `Capabilities` | `GET /v1/capabilities` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `SessionList` | `GET /api/sessions` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `SessionGet` | `GET /api/sessions/{session_id}` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `SessionDelete` | `DELETE /api/sessions/{session_id}` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `SessionMessages` | `GET /api/sessions/{session_id}/messages` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `JobList` | `GET /api/jobs` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `JobCreate` | `POST /api/jobs` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `JobGet` | `GET /api/jobs/{job_id}` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `JobDelete` | `DELETE /api/jobs/{job_id}` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `JobUpdate` | `PATCH /api/jobs/{job_id}` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `JobPause` | `POST /api/jobs/{job_id}/pause` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `JobResume` | `POST /api/jobs/{job_id}/resume` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
| `JobRun` | `POST /api/jobs/{job_id}/run` | ✅ supported | ❌ disabled | Scripted fixture only (best guess, not oracle-verified). |
