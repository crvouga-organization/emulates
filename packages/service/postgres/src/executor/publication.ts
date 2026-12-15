import type {
  AlterPublicationStmt,
  AlterTableAction,
  CreatePublicationStmt,
  DropPublicationStmt,
  PublicationObject,
  PublicationOption,
} from "../ast/nodes.ts";
import { type ErrorCategory, type PostgresError, pgError } from "../errors/error.ts";
import {
  type PublicationData,
  type PublicationRelData,
  type PublicationSchemaData,
  tableExt,
  withTableExt,
} from "../storage/catalog-ext.ts";
import type { DatabaseState, IndexMeta, TableData } from "../storage/database-state.ts";
import { currentRole, findRole } from "../storage/roles.ts";
import { commandResult, type ExecEnv, type ExecResult } from "./relation.ts";

/**
 * Publications (https://www.postgresql.org/docs/18/logical-replication-publication.html) and
 * replica identity (`ALTER TABLE ... REPLICA IDENTITY`): what a logical replication slot streams.
 * Publications live in the immutable {@link CatalogExt}, so transactions and rollback share or
 * restore them by reference. Row filters (`WHERE`) are refused with 0A000.
 */

/** An engine error with PostgreSQL's DETAIL / HINT (the wire server sends them). */
function err(
  category: ErrorCategory,
  message: string,
  code: string,
  extra: { detail?: string; hint?: string } = {},
): PostgresError {
  return Object.assign(pgError(category, message, code), extra);
}

const EMPTY: ReadonlyMap<string, PublicationData> = new Map();

/** The tables TRUNCATE emptied in the running statement, for logical replication's Truncate message. */
export interface TruncateNote {
  readonly tables: Set<number>;
  cascade: boolean;
  restartIdentity: boolean;
}

const truncateNotes = new WeakMap<object, TruncateNote>();

/** Record a TRUNCATE (cheap: a WeakMap entry per statement that truncates). */
export function noteTruncate(state: object, oids: Iterable<number>, cascade: boolean, restartIdentity: boolean): void {
  const note = truncateNotes.get(state) ?? { tables: new Set<number>(), cascade: false, restartIdentity: false };
  for (const oid of oids) note.tables.add(oid);
  note.cascade ||= cascade;
  note.restartIdentity ||= restartIdentity;
  truncateNotes.set(state, note);
}

/** The TRUNCATEs recorded on `state` since the last call, which forgets them. */
export function takeTruncate(state: object): TruncateNote | null {
  const note = truncateNotes.get(state) ?? null;
  truncateNotes.delete(state);
  return note;
}

export function publications(state: DatabaseState): ReadonlyMap<string, PublicationData> {
  return state.catalogExt.publications ?? EMPTY;
}

function setPublications(state: DatabaseState, change: (map: Map<string, PublicationData>) => void): void {
  const map = new Map(publications(state));
  change(map);
  const { publications: _old, ...rest } = state.catalogExt;
  state.catalogExt = map.size > 0 ? { ...rest, publications: map } : rest;
}

function requirePublication(state: DatabaseState, name: string): PublicationData {
  const found = publications(state).get(name);
  if (!found) throw err("undefined_object", `publication "${name}" does not exist`, "42704");
  return found;
}

function requireOwner(state: DatabaseState, pub: PublicationData): void {
  const role = currentRole(state);
  if (!role.superuser && role.oid !== pub.owner) {
    throw err("misuse", `must be owner of publication ${pub.name}`, "42501");
  }
}

// --- options ----------------------------------------------------------------------------------

interface PublishOptions {
  insert?: boolean;
  update?: boolean;
  delete?: boolean;
  truncate?: boolean;
  viaRoot?: boolean;
  generatedStored?: boolean;
}

function boolOption(option: PublicationOption): boolean {
  const v = (option.value ?? "true").toLowerCase();
  if (["true", "on", "yes", "1", "t", "y"].includes(v)) return true;
  if (["false", "off", "no", "0", "f", "n"].includes(v)) return false;
  throw err("syntax", `${option.name} requires a Boolean value`, "22023");
}

function parseOptions(options: readonly PublicationOption[]): PublishOptions {
  const out: PublishOptions = {};
  const seen = new Set<string>();
  for (const option of options) {
    if (seen.has(option.name)) throw err("syntax", "conflicting or redundant options", "42601");
    seen.add(option.name);
    switch (option.name) {
      case "publish": {
        out.insert = out.update = out.delete = out.truncate = false;
        for (const raw of (option.value ?? "").split(",")) {
          const action = raw.trim();
          if (action === "insert" || action === "update" || action === "delete" || action === "truncate") {
            out[action] = true;
          } else if (action !== "") {
            throw err("syntax", `unrecognized value for publication option "publish": "${action}"`, "22023");
          }
        }
        break;
      }
      case "publish_via_partition_root":
        out.viaRoot = boolOption(option);
        break;
      case "publish_generated_columns": {
        const v = (option.value ?? "").toLowerCase();
        if (v !== "none" && v !== "stored") {
          throw err(
            "syntax",
            `invalid value for publication parameter "publish_generated_columns": "${option.value ?? ""}"`,
            "22023",
          );
        }
        out.generatedStored = v === "stored";
        break;
      }
      default:
        throw err("syntax", `unrecognized publication parameter: "${option.name}"`, "42601");
    }
  }
  return out;
}

function applyOptions(pub: PublicationData, options: PublishOptions): PublicationData {
  const { generatedStored: _g, ...base } = pub;
  const generatedStored = options.generatedStored ?? pub.generatedStored;
  return {
    ...base,
    insert: options.insert ?? pub.insert,
    update: options.update ?? pub.update,
    delete: options.delete ?? pub.delete,
    truncate: options.truncate ?? pub.truncate,
    viaRoot: options.viaRoot ?? pub.viaRoot,
    ...(generatedStored ? { generatedStored: true } : {}),
  };
}

// --- objects ----------------------------------------------------------------------------------

function publishableTable(state: DatabaseState, parts: string[]): TableData {
  const table = state.findTable(parts);
  const name = parts.at(-1)!;
  if (!table) {
    const kind = state.findView(parts) ? "views" : state.findSequence(parts) ? "sequences" : null;
    if (kind) {
      throw err("wrong_object_type", `cannot add relation "${name}" to publication`, "42809", {
        detail: `This operation is not supported for ${kind}.`,
      });
    }
    if (parts.length >= 2) state.getSchema(parts.at(-2)!);
    throw err("undefined_table", `relation "${parts.join(".")}" does not exist`, "42P01");
  }
  if (table.temp) {
    throw err("wrong_object_type", `cannot add relation "${name}" to publication`, "42809", {
      detail: "This operation is not supported for temporary tables.",
    });
  }
  if (table.unlogged) {
    throw err("wrong_object_type", `cannot add relation "${name}" to publication`, "42809", {
      detail: "This operation is not supported for unlogged tables.",
    });
  }
  if (["pg_catalog", "information_schema"].includes(table.schema)) {
    throw err("wrong_object_type", `cannot add relation "${name}" to publication`, "42809", {
      detail: "This operation is not supported for system tables.",
    });
  }
  return table;
}

interface ResolvedObjects {
  tables: Array<{ table: TableData; columns: string[] | null }>;
  schemas: Array<{ name: string; oid: number }>;
}

function resolveObjects(state: DatabaseState, pubName: string, objects: readonly PublicationObject[], drop = false) {
  const out: ResolvedObjects = { tables: [], schemas: [] };
  for (const object of objects) {
    if (object.kind === "schema") {
      const name = object.name ?? state.currentSchema();
      if (name === "pg_catalog" || name === "information_schema" || name.startsWith("pg_temp")) {
        throw err("wrong_object_type", `cannot add schema "${name}" to publication`, "22023", {
          detail: "This operation is not supported for system schemas.",
        });
      }
      const schema = state.getSchema(name);
      if (!out.schemas.some((s) => s.oid === schema.oid)) out.schemas.push({ name, oid: schema.oid });
      continue;
    }
    if (object.where !== null) {
      throw err("feature_not_supported", "publication row filters (WHERE) are not supported", "0A000");
    }
    if (drop && object.columns !== null) {
      throw err("syntax", "column list must not be specified in ALTER PUBLICATION ... DROP", "42601");
    }
    const table = drop ? state.findTable(object.name) : publishableTable(state, object.name);
    if (!table) throw err("undefined_table", `relation "${object.name.join(".")}" does not exist`, "42P01");
    let columns: string[] | null = null;
    if (object.columns !== null) {
      columns = [];
      for (const column of object.columns) {
        if (!table.columns.some((c) => c.name === column)) {
          throw err("undefined_column", `column "${column}" of relation "${table.name}" does not exist`, "42703");
        }
        if (columns.includes(column)) {
          throw err("duplicate_column", `duplicate column "${column}" in publication column list`, "42701");
        }
        const meta = table.columns.find((c) => c.name === column)!;
        if (meta.virtual) {
          throw err(
            "invalid_column_reference",
            `cannot use virtual generated column "${column}" in publication column list`,
            "42P10",
          );
        }
        columns.push(column);
      }
    }
    const existing = out.tables.find((t) => t.table.oid === table.oid);
    if (existing) {
      const same = JSON.stringify(existing.columns) === JSON.stringify(columns);
      if (!same) {
        throw err("duplicate_object", `conflicting or redundant column lists for table "${table.name}"`, "42710");
      }
      continue;
    }
    out.tables.push({ table, columns });
  }
  for (const t of out.tables) {
    if (t.columns !== null && out.schemas.some((s) => s.name === t.table.schema)) {
      throw err(
        "feature_not_supported",
        `cannot use column list for relation "${t.table.schema}.${t.table.name}" in publication "${pubName}"`,
        "0A000",
        { detail: "Column lists cannot be specified in publications containing FOR TABLES IN SCHEMA elements." },
      );
    }
  }
  return out;
}

function relEntry(state: DatabaseState, table: TableData, columns: string[] | null): PublicationRelData {
  return columns === null
    ? { oid: state.nextOid(), relid: table.oid }
    : { oid: state.nextOid(), relid: table.oid, columns };
}

function requireSuperuserFor(state: DatabaseState, what: string): void {
  if (!currentRole(state).superuser) throw err("misuse", `must be superuser to ${what}`, "42501");
}

// --- statements -------------------------------------------------------------------------------

export function executeCreatePublication(env: ExecEnv, stmt: CreatePublicationStmt): ExecResult {
  const state = env.ctx.state;
  if (publications(state).has(stmt.name)) {
    throw err("duplicate_object", `publication "${stmt.name}" already exists`, "42710");
  }
  if (stmt.allTables) requireSuperuserFor(state, "create FOR ALL TABLES publication");
  const options = parseOptions(stmt.options);
  const objects = resolveObjects(state, stmt.name, stmt.objects);
  if (objects.schemas.length > 0) requireSuperuserFor(state, "create FOR TABLES IN SCHEMA publication");
  const base: PublicationData = {
    oid: state.nextOid(),
    name: stmt.name,
    owner: currentRole(state).oid,
    allTables: stmt.allTables,
    insert: true,
    update: true,
    delete: true,
    truncate: true,
    viaRoot: false,
    tables: [],
    schemas: [],
  };
  const pub: PublicationData = {
    ...applyOptions(base, options),
    tables: objects.tables.map((t) => relEntry(state, t.table, t.columns)),
    schemas: objects.schemas.map((s): PublicationSchemaData => ({ oid: state.nextOid(), nspid: s.oid })),
  };
  setPublications(state, (map) => map.set(pub.name, pub));
  return commandResult("CREATE PUBLICATION", 0);
}

export function executeAlterPublication(env: ExecEnv, stmt: AlterPublicationStmt): ExecResult {
  const state = env.ctx.state;
  const pub = requirePublication(state, stmt.name);
  requireOwner(state, pub);
  const action = stmt.action;
  let next: PublicationData;
  switch (action.kind) {
    case "options":
      next = applyOptions(pub, parseOptions(action.options));
      break;
    case "rename":
      if (publications(state).has(action.to)) {
        throw err("duplicate_object", `publication "${action.to}" already exists`, "42710");
      }
      next = { ...pub, name: action.to };
      break;
    case "owner": {
      const role =
        action.to === "current_user" || action.to === "current_role" || action.to === "session_user"
          ? currentRole(state)
          : findRole(state, action.to);
      if (!role) throw err("undefined_object", `role "${action.to}" does not exist`, "42704");
      next = { ...pub, owner: role.oid };
      break;
    }
    default: {
      if (pub.allTables) {
        throw err("misuse", `publication "${pub.name}" is defined as FOR ALL TABLES`, "55000", {
          detail: "Tables cannot be added to or dropped from FOR ALL TABLES publications.",
        });
      }
      const objects = resolveObjects(state, pub.name, action.objects, action.kind === "drop");
      if (objects.schemas.length > 0 && action.kind !== "drop") {
        requireSuperuserFor(state, "add or set schemas");
      }
      next = alterMembers(state, pub, action.kind, objects);
    }
  }
  setPublications(state, (map) => {
    map.delete(pub.name);
    map.set(next.name, next);
  });
  return commandResult("ALTER PUBLICATION", 0);
}

function alterMembers(
  state: DatabaseState,
  pub: PublicationData,
  kind: "add" | "set" | "drop",
  objects: ResolvedObjects,
): PublicationData {
  if (kind === "set") {
    // keep the rows (and their oids) of members that stay as they are
    const tables = objects.tables.map(
      (t) =>
        pub.tables.find(
          (r) => r.relid === t.table.oid && JSON.stringify(r.columns ?? null) === JSON.stringify(t.columns),
        ) ?? relEntry(state, t.table, t.columns),
    );
    const schemas = objects.schemas.map(
      (s) => pub.schemas.find((r) => r.nspid === s.oid) ?? { oid: state.nextOid(), nspid: s.oid },
    );
    checkColumnListsAgainstSchemas(state, pub.name, tables, schemas);
    return { ...pub, tables, schemas };
  }
  if (kind === "add") {
    const tables = [...pub.tables];
    for (const t of objects.tables) {
      if (tables.some((r) => r.relid === t.table.oid)) {
        throw err(
          "duplicate_object",
          `relation "${t.table.name}" is already member of publication "${pub.name}"`,
          "42710",
        );
      }
      tables.push(relEntry(state, t.table, t.columns));
    }
    const schemas = [...pub.schemas];
    for (const s of objects.schemas) {
      if (schemas.some((r) => r.nspid === s.oid)) {
        throw err("duplicate_object", `schema "${s.name}" is already member of publication "${pub.name}"`, "42710");
      }
      schemas.push({ oid: state.nextOid(), nspid: s.oid });
    }
    checkColumnListsAgainstSchemas(state, pub.name, tables, schemas);
    return { ...pub, tables, schemas };
  }
  let tables = pub.tables;
  for (const t of objects.tables) {
    if (!tables.some((r) => r.relid === t.table.oid)) {
      throw err("undefined_object", `relation "${t.table.name}" is not part of the publication`, "42704");
    }
    tables = tables.filter((r) => r.relid !== t.table.oid);
  }
  let schemas = pub.schemas;
  for (const s of objects.schemas) {
    if (!schemas.some((r) => r.nspid === s.oid)) {
      throw err("undefined_object", `tables from schema "${s.name}" are not part of the publication`, "42704");
    }
    schemas = schemas.filter((r) => r.nspid !== s.oid);
  }
  return { ...pub, tables, schemas };
}

function checkColumnListsAgainstSchemas(
  state: DatabaseState,
  pubName: string,
  tables: readonly PublicationRelData[],
  schemas: readonly PublicationSchemaData[],
): void {
  for (const r of tables) {
    if (!r.columns) continue;
    const table = tableByOid(state, r.relid);
    if (!table) continue;
    const nsp = state.schemas.get(table.schema)?.oid;
    if (schemas.some((s) => s.nspid === nsp)) {
      throw err(
        "feature_not_supported",
        `cannot use column list for relation "${table.schema}.${table.name}" in publication "${pubName}"`,
        "0A000",
        { detail: "Column lists cannot be specified in publications containing FOR TABLES IN SCHEMA elements." },
      );
    }
  }
}

export function executeDropPublication(env: ExecEnv, stmt: DropPublicationStmt): ExecResult {
  const state = env.ctx.state;
  for (const name of stmt.names) {
    const pub = publications(state).get(name);
    if (!pub) {
      if (stmt.ifExists) continue;
      requirePublication(state, name);
      continue;
    }
    requireOwner(state, pub);
    setPublications(state, (map) => map.delete(name));
  }
  return commandResult("DROP PUBLICATION", 0);
}

export function commentOnPublication(state: DatabaseState, name: string, comment: string | undefined): void {
  const pub = requirePublication(state, name);
  const { comment: _old, ...rest } = pub;
  setPublications(state, (map) => map.set(name, comment ? { ...rest, comment } : rest));
}

// --- membership -------------------------------------------------------------------------------

/** The table with pg_class oid `oid`, or null. */
export function tableByOid(state: DatabaseState, oid: number): TableData | null {
  for (const schema of state.schemas.values()) {
    for (const table of schema.tables.values()) if (table.oid === oid) return table;
  }
  return null;
}

/** `table` and its partition ancestors, nearest first. */
function withAncestors(state: DatabaseState, table: TableData, byOid: (oid: number) => TableData | null): TableData[] {
  const chain = [table];
  let current = table;
  for (let depth = 0; depth < 64; depth++) {
    const parent = tableExt(state.catalogExt, current.oid).partitionOf?.parent;
    if (parent === undefined) break;
    const next = byOid(parent);
    if (!next) break;
    chain.push(next);
    current = next;
  }
  return chain;
}

/** Whether `table` itself (not an ancestor) is a member of `pub`, and its column list. */
function directMember(
  state: DatabaseState,
  pub: PublicationData,
  table: TableData,
): { columns: readonly string[] | null } | null {
  if (table.temp || table.unlogged) return null;
  if (pub.allTables) return isUserSchema(table.schema) ? { columns: null } : null;
  const rel = pub.tables.find((r) => r.relid === table.oid);
  if (rel) return { columns: rel.columns ?? null };
  const nsp = state.schemas.get(table.schema)?.oid;
  if (nsp !== undefined && pub.schemas.some((s) => s.nspid === nsp)) return { columns: null };
  return null;
}

function isUserSchema(schema: string): boolean {
  return schema !== "pg_catalog" && schema !== "information_schema" && !schema.startsWith("pg_toast");
}

/** The relation a change to `table` is published as by `pub`, with its column list; null when not published. */
export interface PublishedAs {
  readonly table: TableData;
  /** null publishes every column (except generated ones, unless the publication publishes stored ones) */
  readonly columns: readonly string[] | null;
}

export function publishedAs(
  state: DatabaseState,
  pub: PublicationData,
  table: TableData,
  byOid: (oid: number) => TableData | null = (oid) => tableByOid(state, oid),
): PublishedAs | null {
  const chain = withAncestors(state, table, byOid);
  let found: PublishedAs | null = null;
  for (const t of chain) {
    const member = directMember(state, pub, t);
    if (!member) continue;
    if (!pub.viaRoot) return { table, columns: member.columns };
    found = { table: t, columns: member.columns };
  }
  return found;
}

/** The columns `pub` publishes of `as.table`, in attribute order. */
export function publishedColumns(pub: PublicationData, as: PublishedAs): string[] {
  if (as.columns !== null) return as.table.columns.filter((c) => as.columns!.includes(c.name)).map((c) => c.name);
  return as.table.columns
    .filter((c) => c.generated === null || (pub.generatedStored === true && !c.virtual))
    .map((c) => c.name);
}

/** Whether `table` is partitioned (`PARTITION BY`): its rows live in its partitions. */
export function isPartitioned(state: DatabaseState, table: TableData): boolean {
  return tableExt(state.catalogExt, table.oid).partitionKey !== undefined;
}

/**
 * pg_publication_tables: each relation `pub` publishes, as `pg_get_publication_tables` lists it
 * (leaf partitions, or the topmost published ancestor with publish_via_partition_root).
 */
export function publicationTables(state: DatabaseState, pub: PublicationData): PublishedAs[] {
  const all: TableData[] = [];
  for (const schema of state.schemas.values()) for (const t of schema.tables.values()) all.push(t);
  const byOid = new Map(all.map((t) => [t.oid, t]));
  const lookup = (oid: number) => byOid.get(oid) ?? null;
  const out: PublishedAs[] = [];
  for (const table of all) {
    if (!pub.viaRoot && isPartitioned(state, table)) continue;
    const as = publishedAs(state, pub, table, lookup);
    if (as && as.table === table) out.push(as);
  }
  return out;
}

// --- replica identity -------------------------------------------------------------------------

/** pg_class.relreplident of `table`. */
export function replicaIdentity(state: DatabaseState, table: TableData): "d" | "n" | "f" | "i" {
  return tableExt(state.catalogExt, table.oid).replicaIdentity ?? "d";
}

/**
 * The columns that identify a row of `table` for UPDATE / DELETE: the primary key (DEFAULT), the
 * replica identity index's columns (USING INDEX), every column (FULL), or none (NOTHING, or DEFAULT
 * without a primary key).
 */
export function replicaIdentityColumns(state: DatabaseState, table: TableData): string[] {
  const ext = tableExt(state.catalogExt, table.oid);
  switch (ext.replicaIdentity ?? "d") {
    case "f":
      return table.columns.map((c) => c.name);
    case "n":
      return [];
    case "i": {
      const index = [...(state.schemas.get(table.schema)?.indexes.values() ?? [])].find(
        (i) => i.oid === ext.replicaIndex,
      );
      if (!index) return [];
      return index.columns.map((c) => c.column).filter((c): c is string => c !== null);
    }
    default: {
      const pk = table.constraints.find((c) => c.kind === "primary_key");
      return pk && pk.kind === "primary_key" ? [...pk.columns] : [];
    }
  }
}

function indexOnTable(table: TableData, index: IndexMeta): boolean {
  return index.tableOid === table.oid || (index.schema === table.schema && index.table === table.name);
}

/** `ALTER TABLE ... REPLICA IDENTITY ...` on `table`. */
export function alterReplicaIdentity(
  state: DatabaseState,
  table: TableData,
  action: Extract<AlterTableAction, { kind: "replica_identity" }>,
): void {
  let replicaIndex: number | undefined;
  if (action.identity === "i") {
    const name = action.index!;
    const index = state.schemas.get(table.schema)?.indexes.get(name);
    if (!index) {
      throw err("undefined_object", `index "${name}" for table "${table.name}" does not exist`, "42704");
    }
    if (!indexOnTable(table, index)) {
      throw err("wrong_object_type", `"${name}" is not an index for table "${table.name}"`, "42809");
    }
    if (!index.unique) {
      throw err("wrong_object_type", `cannot use non-unique index "${name}" as replica identity`, "42809");
    }
    const constraint = table.constraints.find(
      (c) => (c.kind === "primary_key" || c.kind === "unique") && c.indexOid === index.oid,
    );
    if (constraint && "deferrable" in constraint && constraint.deferrable) {
      throw err("feature_not_supported", `cannot use non-immediate index "${name}" as replica identity`, "0A000");
    }
    if (index.columns.some((c) => c.column === null)) {
      throw err("feature_not_supported", `cannot use expression index "${name}" as replica identity`, "0A000");
    }
    if (index.where !== null) {
      throw err("feature_not_supported", `cannot use partial index "${name}" as replica identity`, "0A000");
    }
    const pkColumns = table.constraints.find((c) => c.kind === "primary_key")?.columns ?? [];
    for (const c of index.columns) {
      const column = table.columns.find((col) => col.name === c.column);
      if (column && !column.notNull && !(pkColumns as string[]).includes(column.name)) {
        throw err(
          "wrong_object_type",
          `index "${name}" cannot be used as replica identity because column "${column.name}" is nullable`,
          "42809",
        );
      }
    }
    replicaIndex = index.oid;
  }
  state.catalogExt = withTableExt(state.catalogExt, table.oid, (old) => {
    const { replicaIdentity: _r, replicaIndex: _i, ...rest } = old;
    if (action.identity === "d") return rest;
    return action.identity === "i"
      ? { ...rest, replicaIdentity: "i", replicaIndex }
      : { ...rest, replicaIdentity: action.identity as "n" | "f" };
  });
}

/** The replica identity index's oid of `table`, when it is USING INDEX. */
export function replicaIndexOid(state: DatabaseState, tableOid: number): number | undefined {
  const ext = tableExt(state.catalogExt, tableOid);
  return ext.replicaIdentity === "i" ? ext.replicaIndex : undefined;
}

/**
 * PostgreSQL's check before an UPDATE or DELETE on a published table: without a replica identity
 * (NOTHING, or DEFAULT without a primary key) the change could not be replicated, so it is refused
 * when a publication publishes that action.
 */
export function checkReplicaIdentityFor(state: DatabaseState, table: TableData, action: "update" | "delete"): void {
  const pubs = state.catalogExt.publications;
  if (!pubs || pubs.size === 0) return;
  if (replicaIdentityColumns(state, table).length > 0) return;
  for (const pub of pubs.values()) {
    if (!pub[action]) continue;
    if (!publishedAs(state, pub, table)) continue;
    const verb = action === "update" ? "update" : "delete from";
    const plural = action === "update" ? "updates" : "deletes";
    throw err(
      "misuse",
      `cannot ${verb} table "${table.name}" because it does not have a replica identity and publishes ${plural}`,
      "55000",
      {
        hint: `To enable ${action === "update" ? "updating" : "deleting from"} the table, set REPLICA IDENTITY using ALTER TABLE.`,
      },
    );
  }
}
