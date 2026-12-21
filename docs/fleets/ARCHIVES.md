# Archives and backups

Save a fleet's state to a file or a bucket, and load it into another fleet.

<!-- search: archive export import portable backup restore repository s3Repository filesystemRepository backupPolicy encryption archiveProtector journal recovery RepositoryWriter migrate rehearse -->

A snapshot dies with the process. An archive is JSON that you can keep. It holds the records, clocks, faults and webhooks of every emulator, including Postgres and Redis. Treat it like a database dump: it can contain private data.

## Save and load

```sh
BASE=http://127.0.0.1:9000/__admin/fleet

curl -X POST $BASE/archives/export -H 'content-type: application/json' -d '{}' > archive.json

node -p 'JSON.stringify({ archive: require("./archive.json") })' > body.json
curl -X POST $BASE/archives/import -H 'content-type: application/json' --data-binary @body.json
```

Close database pools and workers before exporting, or the controller answers [409](CONTROLLER.md#when-you-get-a-409).

| Route | Body |
| --- | --- |
| `POST /archives/export` | `services`, `allNamespaces` |
| `POST /archives/import` | `archive`, and `namespace` to load only one |
| `POST /archives/inspect` | `archive` |
| `POST /archives/diff` | `left`, `right`; `values: true` includes the values |

An import is checked in full before anything changes. A damaged archive, or one from an unsupported version, is refused.

Before you rely on an archive, load it into a throwaway fleet:

```sh
npx emulates fleet rehearse --config emulates.json --archive archive.json
```

## Scheduled backups

Give `startFleet` a repository and an interval:

```ts
import { filesystemRepository, startFleet } from "emulates/fleet"

const fleet = await startFleet(config, {
  load,
  repository: filesystemRepository("./backups"),
  backupPolicy: { intervalMs: 60_000, keep: 10 },
})
```

`GET /backups` shows the last backup, the next one and any failure. `POST /backups` takes one now. Every upload is read back before it counts as the latest.

For a bucket, use `s3Repository({ endpoint, bucket, region, accessKeyId, secretAccessKey })`. Set `pathStyle: false` if your provider needs the bucket in the host name. Both hold up to 64 MiB per archive unless you pass `maxBytes`.

A crash can lose the work since the last backup.

## Encryption

`archiveProtector` encrypts archives with AES-256-GCM. `loadKey` is yours: it returns the 32-byte key as a `Uint8Array`.

```ts
import { archiveProtector, filesystemRepository } from "emulates/fleet"

const protector = archiveProtector({
  activeKeyId: "2030-01",
  trustedKeyIds: ["2030-01"],
  resolveKey: async (id) => loadKey(id),
})
const repository = filesystemRepository("./backups", undefined, protector)
```

Pass the same protector as `archiveProtection` to `startFleet` to encrypt exports too. To rotate, make a new key active and keep the old id in `trustedKeyIds` until its archives are gone.

## Several writers, one bucket

Two fleets writing to one repository can overwrite each other's latest backup. `RepositoryWriter`, with `filesystemConditionalStore` or `s3ConditionalStore`, gives one of them a lease. Publish the last archive, then call `writer.release(lease)` to hand over. A replacement can take an expired lease only if you allow it.

## Recover an interrupted operation

Pass `journal: filesystemOperationJournal(directory)` together with a repository. If the process dies during a reset or a restore, the next start finishes or discards it. When it cannot tell which is right, it keeps that namespace locked: `GET /recovery` lists the operation and `POST /recovery/{id}/rollback` undoes it. With a journal, any failed operation locks its namespace until you reset or restore it.

## Change addresses on import

Restored webhooks still point at the old receiver. `bindings` on an import or a fork replaces endpoint URLs and signing secrets that you name. `POST /archives/bindings` shows the plan without applying it.

## Older formats

`archiveCompatibility` reports whether an archive can be loaded, and `migrateArchive` upgrades it with transforms you register. For large archives that change little, `incrementalArchive` stores only what changed, and `materializeArchive` rebuilds the full one.
