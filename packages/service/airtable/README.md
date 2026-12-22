# emulates/airtable

> **Airtable emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/airtable).

WIP Airtable OAuth and forms-integration emulator. Only synthetic fixtures belong here.

## Install

`bun add emulates`

## Usage

```ts
import { createServer } from "emulates/airtable/server"

const server = await createServer()

// The application's own HTTP call (airtable.js has no metadata API). Only the origin changes.
const response = await fetch(`${server.url}/v0/meta/bases`, {
  headers: { authorization: "Bearer mock_airtable_token" },
})
const { bases } = (await response.json()) as { bases: { id: string; name: string }[] }
console.log(bases.map((base) => base.id)) // ["appMockBase"]

await server.close()
```

Run `emulates-airtable serve --port 12130`. Inject its origin for both the API and OAuth origin in the optional integration; consumer endpoint wiring is separate.

## Surface and state

- POST `/oauth2/v1/token`: form-encoded authorization-code and refresh grants. Confidential clients require Basic credentials; public clients use body client_id. Codes require S256 PKCE and exact redirect/client binding, expire by clock, and are consumed before verifier checks so even a rejected verifier cannot replay them. Refresh rotates both tokens; access lasts 60 minutes and refresh 60 days. Scope reduction is allowed. The documented trailing space in `token_type: "Bearer "` is retained.
- GET `/v0/meta/whoami`: user id and scopes, plus email only with `user.email:read`.
- GET `/v0/meta/bases`: accessible bases/permission levels and opaque offset pages (`pageSize`, default 1000).
- GET `/v0/meta/bases/{baseId}/tables`: table schemas/fields/views for accessible bases.
- POST `/v0/meta/bases/{baseId}/tables/{tableId}/fields`: add supported form-field schemas and retain options.
- POST `/v0/{baseId}/{tableId}`: up to ten records, or one top-level fields object. Accept field ids or names; persist only after every input record validates. Empty cells are omitted. `returnFieldsByFieldId` controls response keys. `typecast: true` coerces strings to typed values (numbers, booleans, dates, record links) and atomically creates missing `singleSelect` / `multipleSelects` choices. Table name aliases work.
- PATCH `/v0/{baseId}/{tableId}`: batch update up to ten records by `id`, or upsert with `performUpsert: { fieldsToMergeOn }` (returning `createdRecords` and `updatedRecords`). Supports `typecast: true` and `returnFieldsByFieldId`.

- GET `/v0/{baseId}/{tableId}`: list stored records in insertion order, up to 100 per page. Use `pageSize` and the returned `offset`; `filterByFormula` evaluates Airtable formula expressions including comparisons (`=`, `!=`, `<`, `<=`, `>`, `>=`), arithmetic/concatenation (`+`, `-`, `*`, `/`, `&`), single- and double-quoted strings, numbers, boolean logic (`AND`, `OR`, `NOT`, `XOR`, `IF`, `SWITCH`, `TRUE()`, `FALSE()`), `BLANK()`, `RECORD_ID()`, `CREATED_TIME()`, text functions (`LOWER`, `UPPER`, `TRIM`, `LEN`, `FIND`, `SEARCH`, `LEFT`, `RIGHT`, `MID`, `CONCATENATE`, `SUBSTITUTE`, `REGEX_MATCH`), and math functions (`ABS`, `ROUND`, `FLOOR`, `CEILING`, `INT`, `MOD`, `MIN`, `MAX`, `SUM`, `AVERAGE`, `VALUE`). Syntax errors, unknown fields, and unsupported functions return 422 `INVALID_FILTER_BY_FORMULA`.
- GET and PATCH `/v0/{baseId}/{tableId}/{recordId}`: read or partially update a record. Supply a `fields` object for PATCH (optional `typecast: true` and `returnFieldsByFieldId`). Omitted fields keep their values, explicitly empty cells clear their values, and invalid fields leave the record untouched. Unknown records in the selected table return 404. All record routes accept table IDs or URL-encoded names.
- POST `/v0/{baseId}/{recordId}/{attachmentFieldIdOrName}/uploadAttachment`: point the Airtable content client at the emulator origin. Send `filename`, `contentType`, and base64 `file` (up to 5,000,000 decoded bytes) for an existing `multipleAttachments` field. The response uses field IDs as keys and contains the appended attachment metadata. Each attachment URL serves its bytes without an Authorization header while the upload state exists. Resetting its namespace removes the bytes. Treat the URL as a capability and use synthetic files.

Default bearer `mock_airtable_token`, refresh `mock_airtable_refresh`, client `mock_client` / `mock_client_secret`; base `appMockBase`, table `tblMockTable`, fields `fldMockName` named Name and `fldMockAttachments` named Attachments. Default scopes permit schema and record reads/writes and synthetic email. Custom grants need `data.records:read` to list and get records. Grant scopes and base roles gate operations independently. Missing/inaccessible bases yield 403; invalid/expired access yields 401; invalid cells yield 422 without partial records.

Seed `bases`, `tables`, `grants`, `clients`, `codes`, and `records` using constructor options or standard admin state. Fields supported for typed form writes: singleLineText, multilineText, richText, email, url, phoneNumber, number, percent, currency, duration, rating, checkbox, date, dateTime, singleSelect and multipleSelects. Options for choices, precision and checkbox appearance are retained; select values must name a seeded choice. Seed `multipleRecordLinks` fields with `options.linkedTableId` set to a table ID in the same base. Create and PATCH accept arrays of existing IDs in that table and preserve submitted order. An invalid linked value rejects the entire write. Scalar validation covers wire types rather than every vendor presentation constraint. Unknown field types fail instead of silently accepting arbitrary values.

## Test controls

Standard relocatable `/__admin` health, state, reset, clock, Timeline checkpoints, request journal, metrics and faults. Header namespaces, `/__admin/ns/<name>` paths and bearer mappings isolate records/grants. Journals contain metadata only, not OAuth bodies or submitted form values. Presets: `unauthorized`, `rate_limited` (429, retry-after 30), `invalid_schema` (422), `server_error`, `connection_drop`. Generic fault rules add latency. No webhooks required.

## Oracle and tests

Follows official Airtable [OAuth](https://airtable.com/developers/web/api/oauth-reference), [identity](https://airtable.com/developers/web/api/get-user-id-scopes), [bases](https://airtable.com/developers/web/api/list-bases), [schema](https://airtable.com/developers/web/api/get-base-schema), [field creation](https://airtable.com/developers/web/api/create-field), [record creation](https://airtable.com/developers/web/api/create-records) and [errors](https://airtable.com/developers/web/api/errors) references. No successful live OAuth or SaaS writes were performed; no credentials used.

The record lifecycle, linked-cell shape, and direct-upload request and response are based on the official v0 [list](https://airtable.com/developers/web/api/list-records), [get](https://airtable.com/developers/web/api/get-record), [update](https://airtable.com/developers/web/api/update-record), [field model](https://airtable.com/developers/web/api/field-model), and [upload](https://airtable.com/developers/web/api/upload-attachment) references. Exact formula and validation errors, record-ID cursors, same-base link validation, and attachment append behavior are **best guesses, not oracle-verified**. Local download URLs are an emulator fixture; Airtable returns hosted attachment URLs. Local parity was attempted and skipped because `AIRTABLE_ACCESS_TOKEN` was unavailable.

`bun test` runs raw-fetch acceptance, every-operation self-parity and divergence detection. The consumer is a faithful wire-surface port, not inaccessible private source. `bun run parity` requires `AIRTABLE_ACCESS_TOKEN`; it performs only a read-only identity-envelope probe, never printing identifiers.

## Deliberately not modelled

No actual SaaS writes, computed/formula fields, date-math formula functions (`DATEADD`, `DATETIME_DIFF`, etc.), reciprocal link mutations, remote attachment imports, attachment thumbnails or URL expiry, collaborators, views editing, collaboration UI or production-integration activation. No complete field-option/presentation validation, real quota accounting, exact error prose or internal offset format. Schema seeding may contain additional metadata; writes validate only the listed form-field types. OAuth retry grace/conflict timing, authorization UI and enterprise policy discovery are not simulated; fault controls can script these errors. Tokens/ids are local deterministic stand-ins.

## API

Root runtime exports: `AirtableAPI`, `AIRTABLE_NAMESPACE`, `createRuntime`, `AIRTABLE_PRESETS`, `document`, `operationIds`, `supportedOperationIds`. Types: `AirtableAPIOptions`, `Field`, `Table`, `Base`, `Grant`, `Client`, `OAuthCode`, `StoredRecord`, `AirtableRuntimeOptions`, `AirtableRuntime`, `OperationId`, `SupportedOperationId`.

`/server` exports `createServer`, `serveTarget`, `DEFAULT_PORT`; types `AirtableServerOptions`, `AirtableServer`.
