import type { Relation, RelColumn } from "../executor/relation.ts";
import { publications, publicationTables, publishedColumns } from "../executor/publication.ts";
import type { EngineCtx } from "../expressions/context.ts";
import { databaseCatalogContext } from "../runtime/database-context.ts";
import { type Datum, makeArray, type TypeId } from "../types/value.ts";

/**
 * Logical replication catalogs: pg_publication, pg_publication_rel, pg_publication_namespace,
 * pg_publication_tables and pg_replication_slots. Slots belong to the wire server; the engine on
 * its own has none.
 */

type ColSpec = readonly [name: string, type: TypeId];

function rel(specs: readonly ColSpec[], rows: Datum[][], table: string): Relation {
  const columns: RelColumn[] = specs.map(([name, type]) => ({ name, type, table }));
  return { columns, rows };
}

function pgPublication(ctx: EngineCtx): Relation {
  const rows = [...publications(ctx.state).values()].map((p): Datum[] => [
    p.oid,
    p.name,
    p.owner,
    p.allTables,
    p.insert,
    p.update,
    p.delete,
    p.truncate,
    p.viaRoot,
    p.generatedStored ? "s" : "n",
  ]);
  return rel(
    [
      ["oid", "oid"],
      ["pubname", "name"],
      ["pubowner", "oid"],
      ["puballtables", "bool"],
      ["pubinsert", "bool"],
      ["pubupdate", "bool"],
      ["pubdelete", "bool"],
      ["pubtruncate", "bool"],
      ["pubviaroot", "bool"],
      ["pubgencols", "bpchar"],
    ],
    rows,
    "pg_publication",
  );
}

function pgPublicationRel(ctx: EngineCtx): Relation {
  const state = ctx.state;
  const tables = new Map<number, { columns: readonly { name: string }[] }>();
  for (const schema of state.schemas.values()) for (const t of schema.tables.values()) tables.set(t.oid, t);
  const rows: Datum[][] = [];
  for (const p of publications(state).values()) {
    for (const r of p.tables) {
      const table = tables.get(r.relid);
      if (!table) continue;
      const attrs = r.columns
        ? table.columns.map((c, i) => (r.columns!.includes(c.name) ? i + 1 : 0)).filter((n) => n > 0)
        : null;
      rows.push([r.oid, p.oid, r.relid, null, attrs ? makeArray("int2", attrs, [attrs.length], [0]) : null]);
    }
  }
  return rel(
    [
      ["oid", "oid"],
      ["prpubid", "oid"],
      ["prrelid", "oid"],
      // pg_node_tree in PostgreSQL; row filters are not supported, so always null
      ["prqual", "text"],
      // int2vector in PostgreSQL: an int2 array subscripted from 0
      ["prattrs", "int2[]"],
    ],
    rows,
    "pg_publication_rel",
  );
}

function pgPublicationNamespace(ctx: EngineCtx): Relation {
  const nsps = new Set([...ctx.state.schemas.values()].map((s) => s.oid));
  const rows: Datum[][] = [];
  for (const p of publications(ctx.state).values()) {
    for (const n of p.schemas) if (nsps.has(n.nspid)) rows.push([n.oid, p.oid, n.nspid]);
  }
  return rel(
    [
      ["oid", "oid"],
      ["pnpubid", "oid"],
      ["pnnspid", "oid"],
    ],
    rows,
    "pg_publication_namespace",
  );
}

function pgPublicationTables(ctx: EngineCtx): Relation {
  const rows: Datum[][] = [];
  for (const p of publications(ctx.state).values()) {
    for (const as of publicationTables(ctx.state, p)) {
      rows.push([p.name, as.table.schema, as.table.name, makeArray("name", publishedColumns(p, as)), null]);
    }
  }
  return rel(
    [
      ["pubname", "name"],
      ["schemaname", "name"],
      ["tablename", "name"],
      ["attnames", "name[]"],
      ["rowfilter", "text"],
    ],
    rows,
    "pg_publication_tables",
  );
}

function pgReplicationSlots(ctx: EngineCtx): Relation {
  const context = databaseCatalogContext(ctx.state);
  const slots = context.replication?.slots() ?? [];
  const rows = slots.map((s): Datum[] => [
    s.slotName,
    s.plugin,
    "logical",
    s.databaseOid,
    s.database,
    s.temporary,
    s.activePid !== null,
    s.activePid,
    null,
    s.catalogXmin,
    s.restartLsn,
    s.confirmedFlushLsn,
    s.walStatus,
    s.safeWalSize,
    false,
    null,
    s.inactiveSince,
    false,
    s.invalidationReason,
    false,
    false,
  ]);
  return rel(
    [
      ["slot_name", "name"],
      ["plugin", "name"],
      ["slot_type", "text"],
      ["datoid", "oid"],
      ["database", "name"],
      ["temporary", "bool"],
      ["active", "bool"],
      ["active_pid", "int4"],
      ["xmin", "xid"],
      ["catalog_xmin", "xid"],
      // pg_lsn in PostgreSQL; text here (the engine has no pg_lsn type), in the same X/X form
      ["restart_lsn", "text"],
      ["confirmed_flush_lsn", "text"],
      ["wal_status", "text"],
      ["safe_wal_size", "int8"],
      ["two_phase", "bool"],
      ["two_phase_at", "text"],
      ["inactive_since", "timestamptz"],
      ["conflicting", "bool"],
      ["invalidation_reason", "text"],
      ["failover", "bool"],
      ["synced", "bool"],
    ],
    rows,
    "pg_replication_slots",
  );
}

/** The logical replication catalog `name`, or null when it is not one. */
export function publicationCatalogRelation(ctx: EngineCtx, name: string): Relation | null {
  switch (name) {
    case "pg_publication":
      return pgPublication(ctx);
    case "pg_publication_rel":
      return pgPublicationRel(ctx);
    case "pg_publication_namespace":
      return pgPublicationNamespace(ctx);
    case "pg_publication_tables":
      return pgPublicationTables(ctx);
    case "pg_replication_slots":
      return pgReplicationSlots(ctx);
    default:
      return null;
  }
}
