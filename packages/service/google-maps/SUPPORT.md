# Google Places, Geocoding and Maps JavaScript API (emulates subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **8**
- supported by the emulator: **8**
- parity enabled: **5**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `PlacesV1Autocomplete` | `POST /v1/places:autocomplete` | ✅ supported | ❌ disabled | Documented Places v1 address subset with deterministic corpus matching; see README. |
| `PlacesV1Details` | `GET /v1/places/{id}` | ✅ supported | ❌ disabled | Documented Places v1 field-mask subset over emulator place IDs; see README. |
| `PlaceAutocomplete` | `GET /maps/api/place/autocomplete/json` | ✅ supported | ✅ |  |
| `PlaceDetails` | `GET /maps/api/place/details/json` | ✅ supported | ✅ |  |
| `Geocode` | `GET /maps/api/geocode/json` | ✅ supported | ✅ |  |
| `FindPlaceFromText` | `GET /maps/api/place/findplacefromtext/json` | ✅ supported | ✅ |  |
| `MapsJavaScriptApi` | `GET /maps/api/js` | ✅ supported | ❌ disabled | A JavaScript program, not data: it is exercised by evaluating it in a fake window and driving our web client through it (google-maps.acceptance.test.ts). |
| `ValidateAddress` | `POST /v1:validateAddress` | ✅ supported | ✅ |  |
