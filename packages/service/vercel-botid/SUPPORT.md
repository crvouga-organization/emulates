# Vercel BotID API — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **5**
- supported by the emulator: **5**
- parity enabled: **1**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `GetChallenge` | `GET /v1/challenge` | ✅ supported | ❌ disabled | JavaScript challenge shim; not compared byte-for-byte with live Kasada script |
| `ProxyChallengeGet` | `GET /v1/proxy/{path}` | ✅ supported | ❌ disabled | Proxied challenge transport depends on browser challenge state |
| `ProxyChallengePost` | `POST /v1/proxy/{path}` | ✅ supported | ❌ disabled | Proxied challenge exchange depends on browser challenge state |
| `ProxyChallengeOptions` | `OPTIONS /v1/proxy/{path}` | ✅ supported | ❌ disabled | CORS preflight response |
| `CheckBotId` | `POST /v1/is-bot` | ✅ supported | ✅ |  |
