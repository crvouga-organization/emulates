# Airtable emulator — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **11**
- supported by the emulator: **11**
- parity enabled: **11**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `Whoami` | `GET /v0/meta/whoami` | ✅ supported | ✅ |  |
| `ListBases` | `GET /v0/meta/bases` | ✅ supported | ✅ |  |
| `ListTables` | `GET /v0/meta/bases/{baseId}/tables` | ✅ supported | ✅ |  |
| `CreateField` | `POST /v0/meta/bases/{baseId}/tables/{tableId}/fields` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListRecords` | `GET /v0/{baseId}/{tableId}` | ✅ supported | ✅ | String equality, local offsets, and formula errors are best guesses, not oracle-verified. |
| `CreateRecords` | `POST /v0/{baseId}/{tableId}` | ✅ supported | ⚠️ unsafe (opt-in) | Seeded links preserve ID order; local target validation is a best guess, not oracle-verified. |
| `OAuthToken` | `POST /oauth2/v1/token` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetRecord` | `GET /v0/{baseId}/{tableId}/{recordId}` | ✅ supported | ✅ | Table ID or name; missing records return 404 (best guess, not oracle-verified). |
| `UpdateRecord` | `PATCH /v0/{baseId}/{tableId}/{recordId}` | ✅ supported | ⚠️ unsafe (opt-in) | Partial merge; validation and missing-record errors are best guesses, not oracle-verified. |
| `UploadAttachment` | `POST /v0/{baseId}/{recordId}/{attachmentFieldIdOrName}/uploadAttachment` | ✅ supported | ⚠️ unsafe (opt-in) | Seeded attachment fields; append and errors are best guesses, not oracle-verified. |
| `DownloadAttachment` | `GET /__airtable/attachments/{downloadId}` | ✅ supported | ✅ | Emulator-only namespace-local byte downloads. |
