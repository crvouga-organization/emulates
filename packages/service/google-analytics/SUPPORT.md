# Google Analytics 4 and Google Ads Browser Tags — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **7**
- supported by the emulator: **7**
- parity enabled: **7**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `GetGtagScript` | `GET /gtag/js` | ✅ supported | ✅ |  |
| `CollectGA4Get` | `GET /g/collect` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `CollectGA4` | `POST /g/collect` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `CollectMeasurementProtocol` | `POST /mp/collect` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `DebugMeasurementProtocol` | `POST /debug/mp/collect` | ✅ supported | ✅ |  |
| `RecordViewthroughConversion` | `GET /pagead/viewthroughconversion/{id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `RecordConversion` | `GET /pagead/conversion/{id}/` | ✅ supported | ⚠️ unsafe (opt-in) |  |
