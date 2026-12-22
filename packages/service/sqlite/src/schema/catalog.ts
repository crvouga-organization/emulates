import type { DatabaseState, IndexInfo } from "../storage/database-state.ts";
import { makeColumnInfo, Table } from "../storage/table.ts";
import type { SqlValue } from "../types/value.ts";

export type SchemaObjectType = "table" | "index" | "view" | "trigger";

export interface SchemaCatalogRow {
  type: SchemaObjectType;
  name: string;
  tbl_name: string;
  rootpage: number;
  sql: string | null;
}

export function schemaCatalogRows(state: DatabaseState, schema: "main" | "temp" = "main"): SchemaCatalogRow[] {
  const tables = [...state.tables.values()].sort((a, b) => compareNames(a.name, b.name));
  const indexes = [...state.indexes.values()].sort((a, b) => compareNames(a.name, b.name));
  const views = [...state.views.values()].sort((a, b) => compareNames(a.name, b.name));
  const triggers = [...state.triggers.values()].sort((a, b) => compareNames(a.name, b.name));

  const rows: SchemaCatalogRow[] = [];
  let rootpage = 2;

  for (const table of tables) {
    rows.push({
      type: "table",
      name: table.name,
      tbl_name: table.name,
      rootpage: rootpage++,
      sql: table.originalSql,
    });
  }
  for (const table of state.virtualTables.values()) {
    rows.push({ type: "table", name: table.name, tbl_name: table.name, rootpage: 0, sql: table.originalSql });
  }
  for (const index of indexes) {
    const table = state.tables.get(index.tableName.toLowerCase());
    // Without a rowid, the primary key is the table itself.
    if (table?.withoutRowid && indexOrigin(index, table) === "pk") continue;
    rows.push({
      type: "index",
      name: index.name,
      tbl_name: index.tableName,
      rootpage: rootpage++,
      sql: index.originalSql,
    });
  }
  for (const view of views) {
    rows.push({
      type: "view",
      name: view.name,
      tbl_name: view.name,
      rootpage: 0,
      sql: view.originalSql,
    });
  }
  for (const trigger of triggers) {
    rows.push({
      type: "trigger",
      name: trigger.name,
      tbl_name: trigger.tableName,
      rootpage: 0,
      sql: trigger.originalSql,
    });
  }
  return rows.filter(
    (row) =>
      state.tempObjects.has(
        row.type === "index" || row.type === "trigger" ? row.tbl_name.toLowerCase() : row.name.toLowerCase(),
      ) ===
      (schema === "temp"),
  );
}

/** What an index was made for: CREATE INDEX, the primary key, or UNIQUE. */
export function indexOrigin(index: IndexInfo, table: Table): string {
  if (index.originalSql || !index.name.toLowerCase().startsWith("sqlite_autoindex_")) return "c";
  // The rowid needs no index, so one on its other name is there for UNIQUE.
  if (table.integerPkColumn()) return "u";
  const listed = table.constraints.find((constraint) => constraint.type === "primary_key");
  const primary = (listed?.columns ?? table.primaryKey).map(({ name }) => name.toLowerCase());
  const isPrimary =
    primary.length === index.columns.length &&
    index.columns.every(({ name }, position) => name.toLowerCase() === primary[position]);
  return isPrimary ? "pk" : "u";
}

/** Locale-independent UTF-16 code-unit order for stable catalog/snapshot encoding. */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildSchemaCatalog(
  state: DatabaseState,
  name = "sqlite_schema",
  schema: "main" | "temp" = "main",
): Table {
  const catalog = new Table(name, [
    makeColumnInfo("type", "TEXT"),
    makeColumnInfo("name", "TEXT"),
    makeColumnInfo("tbl_name", "TEXT"),
    makeColumnInfo("rootpage", "INT"),
    makeColumnInfo("sql", "TEXT"),
  ]);

  for (const row of schemaCatalogRows(state, schema)) {
    catalog.insert({
      values: {
        type: row.type,
        name: row.name,
        tbl_name: row.tbl_name,
        rootpage: row.rootpage,
        sql: row.sql,
      } satisfies Record<string, SqlValue>,
    });
  }
  return catalog;
}

export function buildSqliteSchema(state: DatabaseState): Table {
  return buildSchemaCatalog(state, "sqlite_schema");
}

export function buildSqliteMaster(state: DatabaseState): Table {
  return buildSchemaCatalog(state, "sqlite_master");
}
