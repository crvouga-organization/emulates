# AWS Lambda (emulates subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **7**
- supported by the emulator: **7**
- parity enabled: **0**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `CreateFunction` | `POST /2015-03-31/functions` | ✅ supported | ❌ disabled | No Lambda oracle scenario is recorded; behaviour follows the AWS API reference. |
| `ListFunctions` | `GET /2015-03-31/functions/` | ✅ supported | ❌ disabled | No Lambda oracle scenario is recorded; behaviour follows the AWS API reference. |
| `GetFunction` | `GET /2015-03-31/functions/{FunctionName}` | ✅ supported | ❌ disabled | No Lambda oracle scenario is recorded; behaviour follows the AWS API reference. |
| `DeleteFunction` | `DELETE /2015-03-31/functions/{FunctionName}` | ✅ supported | ❌ disabled | No Lambda oracle scenario is recorded; behaviour follows the AWS API reference. |
| `GetFunctionConfiguration` | `GET /2015-03-31/functions/{FunctionName}/configuration` | ✅ supported | ❌ disabled | No Lambda oracle scenario is recorded; behaviour follows the AWS API reference. |
| `UpdateFunctionConfiguration` | `PUT /2015-03-31/functions/{FunctionName}/configuration` | ✅ supported | ❌ disabled | No Lambda oracle scenario is recorded; behaviour follows the AWS API reference. |
| `Invoke` | `POST /2015-03-31/functions/{FunctionName}/invocations` | ✅ supported | ❌ disabled | No Lambda oracle scenario is recorded; behaviour follows the AWS API reference. |
