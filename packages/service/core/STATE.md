# Persistent state compatibility

Every shipped format is a permanent input. Keep its reader, synthetic fixtures
and behavior tests. Read old state on demand and leave the stored bytes alone
until a normal save succeeds. Never infer a schema from a package version.

## Ownership

- The [service runtime](src/runtime.ts) owns `emulates.snapshot/v1` for all
  services using its portable snapshots, including boot seeds, controls, named
  snapshots and fleet imports. A hand-written seed requires a format and records.
  Service identity, sequence lists, individual sequence numbers, clocks, random
  streams and other controls remain optional. Omitted row order follows input
  order. The runtime raises collection counters to at least the largest row
  sequence. Opaque JSON values and raw row text belong to the service.
- [The schema registry](src/data-schema.ts) assigns each service a positive
  integer `schemaVersion`. An absent tag means v1. Generic services default to
  v1. Public hosting requires explicit registration. Unknown versions, invalid
  metadata and unsupported snapshot fields fail before replacement. A reader
  cannot infer the business meaning of arbitrary vendor JSON, so service authors
  must supply behavior tests for changes to those values.
- [Fleet persistence](../../adapters/fleet/src/persistence.ts) wraps all
  participants in `emulates.service-state/v1` using raw UTF-8 or gzip. Its
  `version` is package metadata. Native PostgreSQL, SQLite, Redis, mounted and
  custom participants retain their own codecs. They share the fleet envelope
  and restore safeguards. Their native payloads do not use the HTTP record
  schema. Custom codecs are responsible for rejecting incompatible payloads.
  Explicit archive imports retain their separate package compatibility policy.
- A generic fleet saves a service and its namespaces in one atomic blob.
  A failed restore blocks that service. Public [hosting](../../../sites/fleet/README.md)
  uses a separate blob per namespace and service. Other partitions can continue.
  Unreadable `.fleet` metadata remains untouched while services run without its
  clocks and checkpoints. Repair it and restart before relying on new fleet
  metadata. The generic opt-in `onRestoreError: "empty"` and an explicit reset
  allow discarding data. The public host never opts into automatic discard.

## Changing a service

1. Prefer optional fields with historical defaults. Keep unknown record data
   intact. When new semantics require conversion, register the service's next
   version and append one pure step per transition. Step zero upgrades v1 to
   v2. Do not read the wall clock, randomness, network or mutable external
   state. Do not repurpose removed IDs or restart counters.
2. Test the actual historical document and a new fixture. Include a failed
   step, retry, repeated import, mutation, save and cold reopen. Verify stable
   identifiers, counters and API behavior. A migration failure must preserve
   the source. The runtime clones before conversion and stamps each successful
   step. Validate before commit and never publish partial conversions.
3. Ship compatible readers before enabling a new writer. For incompatible
   changes use a new outer format that even pre-tag readers reject, retain
   the old decoder and separately prove safe refusal. An additive tag alone
   cannot protect readers released before the tag existed. Do not enable a
   writer until all active readers and the rollback target are compatible.
4. Keep the public allowlist, registry, immutable input fixtures, explicit
   expected schema versions and real API assertions in sync. CI must exercise
   every historical version. Never regenerate an old fixture to make tests pass.
   For hosted fleet wire, archive, token, SQLite, and Postgres formats, see
   [`sites/fleet/COMPATIBILITY.md`](../../../sites/fleet/COMPATIBILITY.md).
