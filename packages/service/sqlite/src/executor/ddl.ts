import type {
  AlterTableStmt,
  CreateIndexStmt,
  CreateTableStmt,
  CreateViewStmt,
  DropIndexStmt,
  DropTableStmt,
  DropViewStmt,
  Expr,
  TableConstraint,
} from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import { evalExpr } from "../expressions/eval.ts";
import { assertSchemaFunctionsSafe } from "../functions/schema-safety.ts";
import { rebuildIndex } from "../indexes/keys.ts";
import { constraintsWithout, dropColumnSql, renameSchemaReferences } from "../schema/alter.ts";
import { constraintsOfColumn } from "../schema/constraints.ts";
import { appendAddColumnToMasterSql, normalizeMasterSql, synthesizeCtasMasterSql } from "../schema/master-sql.ts";
import { splitQualifiedName } from "../storage/database-state.ts";
import { type ColumnInfo, makeColumnInfo, Table } from "../storage/table.ts";
import { isStrictTypeName, isStrictValue } from "../types/strict.ts";
import { type Affinity, applyAffinity, isTruthySql, type SqlValue, unwrapSqlValue } from "../types/value.ts";
import { deleteForDrop } from "./dml.ts";
import type { ExecutionEnv } from "./env.ts";
import { contextOf } from "./generated.ts";
import { Names } from "./names.ts";
import { emptyResult, type ResultSet } from "./result.ts";
import { Rules } from "./rules.ts";

/** How SQLite declares the columns of CREATE TABLE ... AS, by the affinity of what the SELECT gives. */
const DECLARED_TYPES: Record<Affinity, string | null> = {
  TEXT: "TEXT",
  NUMERIC: "NUM",
  INTEGER: "INT",
  REAL: "REAL",
  BLOB: null,
};

export function executeCreateTable(stmt: CreateTableStmt, env: ExecutionEnv): ResultSet {
  assertSchemaFunctionsSafe(stmt.constraints);
  for (const column of stmt.columns)
    assertSchemaFunctionsSafe(column.constraints.filter((constraint) => constraint.type !== "default"));
  const sourceSql = env.statementSql ? normalizeMasterSql(env.statementSql) : null;
  if (!stmt.asSelect) {
    env.state.createTable(stmt, sourceSql);
    return emptyResult(0, env.state.lastInsertRowid);
  }
  const { schema, bare } = splitQualifiedName(stmt.name);
  const exists = env.state.databaseForSchema(schema, stmt.name).tables.has(bare.toLowerCase());
  if (exists && stmt.ifNotExists) return emptyResult(0, env.state.lastInsertRowid);
  const { asSelect } = stmt;
  const columns = env.selects
    .describe(asSelect, env)
    .columns.map(({ name, affinity }) => ({ name, typeName: DECLARED_TYPES[affinity ?? "BLOB"], constraints: [] }));
  const { rows } = env.reading(() => env.selects.run(asSelect, env));
  const table = env.state.createTable(
    { ...stmt, columns, constraints: [], asSelect: null },
    synthesizeCtasMasterSql(bare, columns),
  );
  const { columns: own } = table;
  for (const row of rows) {
    const values = row.map((value, offset) => unwrapSqlValue(applyAffinity(value, own[offset]!.affinity)));
    table.replace(null, { rowid: table.newRowid(), values });
  }
  return emptyResult(0, env.state.lastInsertRowid);
}

export function executeCreateIndex(stmt: CreateIndexStmt, env: ExecutionEnv): ResultSet {
  assertSchemaFunctionsSafe(stmt);
  const validate = (node: unknown, context: string): void => {
    if (typeof node !== "object" || node === null) return;
    const value = node as { type?: string; name?: string };
    if (["subquery", "exists", "select"].includes(value.type ?? ""))
      throw new SqliteError(`subqueries prohibited in ${context}`, "other");
    if (value.type === "parameter") throw new SqliteError(`parameters prohibited in ${context}`, "other");
    if (
      value.type === "function" &&
      /^(random|randomblob|changes|total_changes|last_insert_rowid|sqlite_version|sqlite_source_id)$/i.test(
        value.name ?? "",
      )
    )
      throw new SqliteError(`non-deterministic functions prohibited in ${context}`, "other");
    for (const child of Object.values(node))
      if (typeof child === "object") {
        if (Array.isArray(child)) for (const part of child) validate(part, context);
        else validate(child, context);
      }
  };
  for (const column of stmt.columns) if (column.expr) validate(column.expr, "index expressions");
  if (stmt.where) validate(stmt.where, "partial index WHERE clauses");
  const indexed = env.state.getTable(stmt.table);
  const names = new Names(env, env.createCursor(indexed.shape(indexed.name)));
  for (const { expr } of stmt.columns) if (expr) names.bind(expr);
  if (stmt.where) names.bind(stmt.where);
  const index = env.state.createIndex(stmt, env.statementSql ? normalizeMasterSql(env.statementSql) : null);
  const table = env.state.getTable(stmt.table);
  try {
    rebuildIndex(index, table, env);
  } catch (error) {
    env.state.dropIndex(stmt.name, true);
    throw error;
  }
  return emptyResult(0, env.state.lastInsertRowid);
}

export function executeAlterTable(stmt: AlterTableStmt, env: ExecutionEnv): ResultSet {
  const table = env.state.getWritableTable(stmt.table);
  const action = stmt.action;
  if (action.kind === "rename_table") {
    const db = env.state.databaseForTable(table);
    const name = action.newName.toLowerCase();
    if (db.tables.has(name) || db.indexes.has(name) || db.views.has(name) || db.virtualTables.has(name))
      throw new SqliteError(`there is already another table or index with this name: ${action.newName}`, "other");
    renameSchemaReferences(
      env.state.databaseForTable(table),
      table,
      table.name,
      action.newName,
      true,
      env.statementSql,
    );
    env.state.renameTable(stmt.table, action.newName);
  } else if (action.kind === "rename_column") {
    const column = table.columns.find((item) => item.name.toLowerCase() === action.oldName.toLowerCase());
    if (!column) throw new SqliteError(`no such column: ${action.oldName}`, "no_such_column");
    if (table.columns.some((item) => item.name.toLowerCase() === action.newName.toLowerCase()))
      throw new SqliteError(`duplicate column name: ${action.newName}`, "other");
    renameSchemaReferences(
      env.state.databaseForTable(table),
      table,
      action.oldName,
      action.newName,
      false,
      env.statementSql,
    );
    column.name = action.newName;
    column.nameLower = action.newName.toLowerCase();
    table.rebuildColIndex();
    for (const constraint of table.constraints) renameConstraintColumn(constraint, action.oldName, action.newName);
    for (const name of table.indexes) {
      const index = env.state.getWritableIndex(name);
      if (index)
        for (const indexed of index.columns)
          if (indexed.name.toLowerCase() === action.oldName.toLowerCase()) indexed.name = action.newName;
    }
    table.clearEqualityHashes();
    env.state.schemaVersion++;
  } else if (action.kind === "add_column") {
    if (table.columns.some((item) => item.name.toLowerCase() === action.column.name.toLowerCase()))
      throw new SqliteError(`duplicate column name: ${action.column.name}`, "other");
    const primary = action.column.constraints.some((item) => item.type === "primary_key");
    const unique = action.column.constraints.some((item) => item.type === "unique");
    if (primary) throw new SqliteError("Cannot add a PRIMARY KEY column", "other");
    if (unique) throw new SqliteError("Cannot add a UNIQUE column", "other");
    const defaultExpr = action.column.constraints.find((item) => item.type === "default")?.expr ?? null;
    const collate = action.column.constraints.find((item) => item.type === "collate");
    const generated = action.column.constraints.find((item) => item.type === "generated");
    const column = makeColumnInfo(action.column.name, action.column.typeName, {
      notNull: action.column.constraints.some((item) => item.type === "not_null"),
      primaryKey: primary,
      unique,
      defaultExpr,
      collate: collate?.type === "collate" ? collate.name : null,
      generated: generated?.type === "generated" ? { expr: generated.expr, stored: generated.stored } : null,
    });
    assertSchemaFunctionsSafe(defaultExpr);
    const defaultValue = defaultExpr ? evalExpr(defaultExpr, env.createEvalContext()) : null;
    if (table.rowCount() > 0) {
      const refers = action.column.constraints.some((item) => item.type === "references");
      const refused = column.generated
        ? column.generated.stored && "cannot add a STORED column"
        : refers && env.state.foreignKeysEnabled && defaultValue !== null
          ? "Cannot add a REFERENCES column with non-NULL default value"
          : column.notNull && defaultValue === null
            ? "Cannot add a NOT NULL column with default value NULL"
            : defaultExpr && !isConstant(defaultExpr) && "Cannot add a column with non-constant default";
      if (refused) throw new SqliteError(refused, "other");
    }
    const stored = unwrapSqlValue(applyAffinity(defaultValue, column.affinity));
    const constraints = [...table.constraints, ...constraintsOfColumn(action.column)];
    checkAdded(table, { column, stored, constraints }, env);
    table.ownRowValues();
    table.columns.push(column);
    table.constraints = constraints;
    table.rebuildColIndex();
    for (const row of table.rowStore.values()) row.values.push(stored);
    table.originalSql = appendAddColumnToMasterSql(table.originalSql, env.statementSql);
    table.clearEqualityHashes();
    env.state.schemaVersion++;
  } else {
    const index = table.columns.findIndex((item) => item.name.toLowerCase() === action.name.toLowerCase());
    if (index < 0) throw new SqliteError(`no such column: "${action.name}"`, "no_such_column");
    if (table.columns.length === 1)
      throw new SqliteError(`cannot drop column "${action.name}": no other columns exist`, "other");
    const column = table.columns[index]!;
    if (column.primaryKey) {
      throw new SqliteError(
        `cannot drop ${column.primaryKey ? "PRIMARY KEY" : "UNIQUE"} column: "${action.name}"`,
        "other",
      );
    }
    if (column.unique) {
      throw new SqliteError(`cannot drop UNIQUE column: "${action.name}"`, "other");
    }
    const sql = dropColumnSql(table.originalSql, action.name);
    const constraints = constraintsWithout(sql, table, action.name);
    for (const name of table.indexes) {
      const schemaIndex = env.state.indexes.get(name.toLowerCase());
      if (schemaIndex?.columns.some((part) => part.name.toLowerCase() === action.name.toLowerCase())) {
        throw new SqliteError(
          `error in index ${name} after drop column: no such column: ${action.name}`,
          "no_such_column",
        );
      }
    }
    rulesAfter("drop", table, { columns: table.columns.filter((item) => item !== column), constraints }, env);
    table.ownRowValues();
    table.originalSql = sql;
    table.constraints = constraints;
    table.columns.splice(index, 1);
    table.rebuildColIndex();
    for (const row of table.rowStore.values()) row.values.splice(index, 1);
    table.clearEqualityHashes();
    env.state.schemaVersion++;
  }
  return emptyResult(0, env.state.lastInsertRowid);
}

export function executeDropTable(stmt: DropTableStmt, env: ExecutionEnv): ResultSet {
  if (env.state.foreignKeysEnabled) {
    const { schema, bare } = splitQualifiedName(stmt.name);
    const db = env.state.databaseForSchema(schema, stmt.name);
    if (db.tables.has(bare.toLowerCase())) deleteForDrop(bare, db, env);
  }
  env.state.dropTable(stmt.name, stmt.ifExists);
  return emptyResult(0, env.state.lastInsertRowid);
}

export function executeDropIndex(stmt: DropIndexStmt, env: ExecutionEnv): ResultSet {
  env.state.dropIndex(stmt.name, stmt.ifExists);
  return emptyResult(0, env.state.lastInsertRowid);
}

export function executeCreateView(stmt: CreateViewStmt, env: ExecutionEnv): ResultSet {
  env.state.createView(stmt, env.statementSql ? normalizeMasterSql(env.statementSql) : null);
  return emptyResult(0, env.state.lastInsertRowid);
}

export function executeDropView(stmt: DropViewStmt, env: ExecutionEnv): ResultSet {
  env.state.dropView(stmt.name, stmt.ifExists);
  return emptyResult(0, env.state.lastInsertRowid);
}

/** A table as an ALTER TABLE would make it, to find out what is wrong with it before anything changes. */
function rulesAfter(
  change: "add" | "drop",
  { name, strict, withoutRowid }: Table,
  { columns, constraints }: { columns: ColumnInfo[]; constraints: TableConstraint[] },
  env: ExecutionEnv,
): { changed: Table; rules: Rules } {
  const changed = new Table(name, columns, { constraints, strict, withoutRowid });
  try {
    return { changed, rules: Rules.of(changed, env.state, env) };
  } catch (error) {
    if (!(error instanceof SqliteError)) throw error;
    throw new SqliteError(`error in table ${name} after ${change} column: ${error.message}`, error.category);
  }
}

/** Fails when a column may not be added, or when the rows that are there would break the rules it comes with. */
function checkAdded(
  table: Table,
  { column, stored, constraints }: { column: ColumnInfo; stored: SqlValue; constraints: TableConstraint[] },
  env: ExecutionEnv,
): void {
  const { name, strict } = table;
  const typeName = column.typeName ?? "";
  if (strict && !isStrictTypeName(typeName)) {
    const what = typeName
      ? `unknown datatype for ${name}.${column.name}: "${typeName}"`
      : `missing datatype for ${name}.${column.name}`;
    throw new SqliteError(`error in table ${name} after add column: ${what}`, "other");
  }
  const { changed, rules } = rulesAfter("add", table, { columns: [...table.columns, column], constraints }, env);
  const { checks, generatedNotNull } = rules;
  if (!strict && checks.length === 0 && generatedNotNull.length === 0) return;
  for (const { rowid, values } of table.scan()) {
    const context = contextOf(changed, { rowid, values: [...values, stored] }, env);
    if (checks.some(({ expr }) => isTruthySql(evalExpr(expr, context())) === false))
      throw new SqliteError("CHECK constraint failed", "constraint_check");
    if (generatedNotNull.some((offset) => context().at!(offset) === null))
      throw new SqliteError("NOT NULL constraint failed", "constraint_notnull");
    if (strict && !isStrictValue(stored, typeName))
      throw new SqliteError("type mismatch on DEFAULT", "datatype_mismatch");
  }
}

/** A default that rows can be given without running anything: a literal, which may have a sign or a cast. */
function isConstant(expr: Expr): boolean {
  if (expr.type === "cast") return isConstant(expr.expr);
  if (expr.type === "unary") return (expr.op === "-" || expr.op === "+") && isConstant(expr.expr);
  // The only names that a default can have without a function are TRUE and FALSE.
  return expr.type === "literal" || expr.type === "null" || expr.type === "column";
}

function renameConstraintColumn(
  constraint: import("../ast/nodes.ts").TableConstraint,
  oldName: string,
  newName: string,
): void {
  if (constraint.type === "primary_key" || constraint.type === "unique") {
    for (const column of constraint.columns)
      if (column.name.toLowerCase() === oldName.toLowerCase()) column.name = newName;
  } else if (constraint.type === "foreign_key") {
    constraint.columns = constraint.columns.map((name) =>
      name.toLowerCase() === oldName.toLowerCase() ? newName : name,
    );
  }
}
