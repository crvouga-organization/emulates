# Consumer fixtures

These examples run locally with synthetic inputs. The field names and exit codes are a
**best guess, not oracle-verified**. They make no outbound connections.

## Stream JSON process

Use Node 22 or later. Copy `agy.mjs` to an executable named `agy` in a test-only PATH
directory. Set `MOCKINGBIRD_AGY_DIR` to a separate temporary directory per namespace,
containing `fixture.json` with this shape.

```json
{"now":0,"models":[{"model":"example","resetAt":2000,"output":{"reply":"ok"}}]}
```

Pass `--input-format stream-json --output-format stream-json --model example` and write
one NDJSON user event on stdin. The fixture echoes an optional `--conversation` or generates
a UUID. Schema, settings and slash-command flags are accepted without loading files or
executing commands. Before resetAt the result reports 429 and exits 1. Set now to 2000
(milliseconds) to return the structured output and exit 0. Set stall to true on a model
to stop after init until the caller terminates the process. Only the model is appended to
`invocations.ndjson`. Delete this log and rewrite the fixture to reset.

## Usage response transport

Copy `usage.ts` into a consumer test and inject `usageTransport(() => now).fetch` as the
poller's fetch implementation. Keep the transport instance and call `seed(namespace, accounts)`
before sending requests with x-mockingbird-namespace. Each account has a synthetic bearer,
optional account ID, expired flag, primary and weekly windows ({used, resetMs}) and an ordered
reports list ({error, delayMs}). Clock readings and resetMs are milliseconds. Call
`reset(namespace)` to clear scripts. The example models the two reported private response
shapes without adding private endpoints to the public API catalog. It never signs in, reads
real credentials, records requests or forwards unknown URLs.
