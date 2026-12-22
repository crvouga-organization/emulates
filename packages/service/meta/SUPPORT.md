# Meta Marketing and Conversions APIs (emulates subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **6**
- supported by the emulator: **6**
- parity enabled: **2**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `PostPixelEvents` | `POST /v26.0/{pixel_id}/events` | ✅ supported | ❌ disabled | Sends conversion events to a real pixel |
| `GetInsights` | `GET /v26.0/{account_id}/insights` | ✅ supported | ✅ |  |
| `GetMarketingObject` | `GET /v26.0/{object_id}` | ✅ supported | ✅ |  |
| `GetPixelScript` | `GET /en_US/fbevents.js` | ✅ supported | ❌ disabled | Semantic browser pixel shim, not Meta's production fbevents.js bundle |
| `GetPixelTrack` | `GET /tr` | ✅ supported | ❌ disabled | Sends browser pixel beacon events to a real pixel |
| `PostPixelTrack` | `POST /tr` | ✅ supported | ❌ disabled | Sends browser pixel beacon events to a real pixel |
