import type { Expr, MergeStmt, MergeWhenClause } from "../ast/nodes.ts";
import { pgError, unsupported } from "../errors/error.ts";
import type { TableData } from "../storage/database-state.ts";
import type { Datum } from "../types/value.ts";
import { coerceToColumn, columnDefault } from "./column-values.ts";
import { applyUpdateSets, requireTargetTable } from "./dml.ts";
import { checkPartitionConstraint, isPartitioned } from "./partition.ts";
import { commandResult, type ExecEnv, type ExecResult, type RelColumn, RowScope } from "./relation.ts";
import { evalReturning, type ReturningRow } from "./returning.ts";
import { rowSecurityActive } from "./row-security.ts";
import { tableRead } from "./scan.ts";
import { applyWith, buildFrom, evalPredicate, evalScalar, joinCandidates } from "./select.ts";
import { mentionsSystemColumn, systemColumns, withSystemValues } from "./system-columns.ts";
import type { TriggerEvent } from "./triggers.ts";
import { type StoredRow, writerOf, writing } from "./writes.ts";

/**
 * MERGE (https://www.postgresql.org/docs/18/sql-merge.html). Every source row is joined to the
 * target rows the ON condition matches; each pair takes the first WHEN MATCHED clause whose
 * condition holds, a source row with no match the first WHEN NOT MATCHED [BY TARGET] clause, and a
 * target row no source row matched the first WHEN NOT MATCHED BY SOURCE clause. All of it is decided
 * against the target as it was when the statement started, while the actions are carried out one after
 * the other. A target row two source rows would both change raises 21000.
 */

type InsertAction = Extract<MergeWhenClause["action"], { kind: "insert" }>;

/** A row of the target to delete, and the source row it goes with. */
interface Deletion extends StoredRow {
  readonly position: number;
  readonly source: Datum[];
}

export function executeMerge(env: ExecEnv, stmt: MergeStmt): ExecResult {
  return writing(env, stmt.with, (writer) => mergeRows(applyWith(writer, stmt.with), stmt));
}

function mergeRows(env: ExecEnv, stmt: MergeStmt): ExecResult {
  const table = requireTargetTable(env, stmt.table, "execute MERGE on");
  if (rowSecurityActive(env.ctx.state, table)) throw unsupported("MERGE on a table with row-level security");
  if (isPartitioned(env.ctx.state, table)) throw unsupported("MERGE into a partitioned table");
  const label = stmt.alias ?? table.name;
  const writer = writerOf(env, table);
  const events = new Set<TriggerEvent>();
  for (const { action } of stmt.clauses) if (action.kind !== "nothing") events.add(action.kind);
  for (const event of ["insert", "update", "delete"] as const) if (events.has(event)) writer.beforeStatement(event);

  const source = buildFrom(env, [stmt.source]);
  const sourceCols = source.rel.columns;
  const system = mentionsSystemColumn(stmt);
  const targetCols: RelColumn[] = [
    ...table.columns.map((c) => ({ name: c.name, type: c.type.id, mod: c.type.mod, table: label })),
    ...(system ? systemColumns(label) : []),
  ];
  const joinedCols = [...targetCols, ...sourceCols];
  const joinedVars = new Set([label, ...source.rangeVars]);

  // a NOT MATCHED [BY TARGET] clause sees only the source, a NOT MATCHED BY SOURCE clause only the target
  for (const clause of stmt.clauses) {
    if (clause.match === "not_matched_by_target") rejectReferences(clause, new Set([label]));
    if (clause.match === "not_matched_by_source") rejectReferences(clause, source.rangeVars);
  }

  const found = tableRead(env, table);
  const targetRows = found.serializationRows().map((row, i) => (system ? withSystemValues(found, row, i) : row));
  const candidates = joinCandidates(env, sourceCols, { columns: targetCols, rows: targetRows }, stmt.on);
  const matchedTargets = new Set<number>();
  const affected = new Set<number>();
  const returning: ReturningRow[] = [];
  const inserted: Datum[][] = [];
  const updatedOld: Datum[][] = [];
  const updatedNew: Datum[][] = [];
  const deleted: Datum[][] = [];

  // deletions that follow one another are carried out together
  let deletions: Deletion[] = [];
  const deleteRows = (): void => {
    if (deletions.length === 0) return;
    const removed = writer.delete(deletions);
    if (removed.length < deletions.length) for (const { position } of deletions) affected.delete(position);
    for (const { row, position, source: src } of removed) {
      affected.add(position);
      deleted.push(row);
      returning.push({
        old: row,
        new: null,
        position,
        xmax: env.ctx.rowVersionXid(),
        source: src,
        action: "DELETE",
      });
    }
    deletions = [];
  };

  const firstClause = (match: MergeWhenClause["match"], scope: RowScope): MergeWhenClause | null =>
    stmt.clauses.find((c) => c.match === match && (c.condition === null || evalPredicate(env, scope, c.condition))) ??
    null;

  const changeTarget = (clause: MergeWhenClause | null, position: number, scope: RowScope, src: Datum[]): void => {
    if (clause === null || clause.action.kind === "nothing") return;
    if (affected.has(position)) {
      throw pgError("cardinality_violation", "MERGE command cannot affect row a second time", "21000");
    }
    const old = { id: found.rowId(position), row: found.rowAt(position) };
    if (clause.action.kind === "delete") {
      deletions.push({ ...old, position, source: src });
      affected.add(position);
      return;
    }
    if (clause.action.kind !== "update") return;
    deleteRows();
    const next = old.row.slice();
    applyUpdateSets(env, table, clause.action.sets, scope, next);
    const row = writer.beforeUpdate(old, next);
    if (row === null) return;
    checkPartitionConstraint(env, writer.table, row);
    const at = writer.update(old, row);
    if (at === null) return;
    affected.add(position);
    updatedOld.push(old.row);
    updatedNew.push(row);
    returning.push({ old: old.row, new: row, position: at, xmax: 0, source: src, action: "UPDATE" });
  };

  for (const src of source.rel.rows) {
    let matched = false;
    for (const i of candidates(src)) {
      const scope = new RowScope(joinedCols, [...targetRows[i]!, ...src], env.outer, joinedVars);
      if (!evalPredicate(env, scope, stmt.on)) continue;
      matched = true;
      matchedTargets.add(i);
      changeTarget(firstClause("matched", scope), i, scope, src);
    }
    if (matched) continue;
    const scope = new RowScope(sourceCols, src, env.outer, source.rangeVars);
    const clause = firstClause("not_matched_by_target", scope);
    if (clause?.action.kind !== "insert") continue;
    deleteRows();
    const row = writer.beforeInsert(insertedRow(env, table, clause.action, scope));
    if (row === null) continue;
    checkPartitionConstraint(env, writer.table, row);
    const position = writer.insert(row);
    inserted.push(row);
    returning.push({ old: null, new: row, position, xmax: 0, source: src, action: "INSERT" });
  }
  if (stmt.clauses.some((c) => c.match === "not_matched_by_source")) {
    const nullSource = sourceCols.map(() => null);
    const vars = new Set([label]);
    for (let i = 0; i < targetRows.length; i++) {
      if (matchedTargets.has(i)) continue;
      const scope = new RowScope(targetCols, targetRows[i]!, env.outer, vars);
      changeTarget(firstClause("not_matched_by_source", scope), i, scope, nullSource);
    }
  }
  deleteRows();

  // DELETE, UPDATE, then INSERT, while the BEFORE ones run INSERT, UPDATE, DELETE
  if (events.has("delete")) writer.afterStatement("delete", deleted, []);
  if (events.has("update")) writer.afterStatement("update", updatedOld, updatedNew);
  if (events.has("insert")) writer.afterStatement("insert", [], inserted);
  const count = returning.length;
  env.ctx.state.changes = count;
  if (!stmt.returning) return commandResult("MERGE", count);
  const { returning: targets, returningAliases } = stmt;
  return evalReturning(env, table, label, targets, returningAliases, returning, "MERGE", {
    columns: sourceCols,
    rangeVars: source.rangeVars,
  });
}

function rejectReferences(node: unknown, hidden: ReadonlySet<string>): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) rejectReferences(item, hidden);
    return;
  }
  const ref = node as { type?: unknown; parts?: unknown; table?: unknown };
  const qualifier =
    ref.type === "colref" && Array.isArray(ref.parts) && ref.parts.length >= 2
      ? ref.parts[ref.parts.length - 2]
      : ref.type === "star" && Array.isArray(ref.table)
        ? ref.table[ref.table.length - 1]
        : undefined;
  if (typeof qualifier === "string" && hidden.has(qualifier)) {
    throw pgError("undefined_table", `invalid reference to FROM-clause entry for table "${qualifier}"`, "42P01");
  }
  // a subquery's own FROM items may reuse the name
  if (ref.type === "select" || ref.type === "select_core") return;
  for (const value of Object.values(node)) rejectReferences(value, hidden);
}

/** The row a WHEN NOT MATCHED clause inserts for a source row. */
function insertedRow(env: ExecEnv, table: TableData, action: InsertAction, scope: RowScope): Datum[] {
  const { columns, overriding, values } = action;
  const targets: number[] = [];
  if (columns !== null) {
    const seen = new Set<string>();
    for (const name of columns) {
      const i = table.columnIndex(name);
      if (i === -1) {
        throw pgError("undefined_column", `column "${name}" of relation "${table.name}" does not exist`, "42703");
      }
      if (seen.has(name)) throw pgError("duplicate_column", `column "${name}" specified more than once`, "42701");
      seen.add(name);
      targets.push(i);
    }
  } else {
    for (let i = 0; i < table.columns.length; i++) if (!table.columns[i]!.generated) targets.push(i);
  }
  const exprs: Expr[] = values ?? [];
  if (exprs.length > targets.length) {
    throw pgError("syntax", "INSERT has more expressions than target columns", "42601");
  }
  if (values !== null && exprs.length < targets.length && columns !== null) {
    throw pgError("syntax", "INSERT has more target columns than expressions", "42601");
  }
  const row: Datum[] = table.columns.map(() => null);
  const provided = new Set<number>();
  exprs.forEach((e, k) => {
    const ci = targets[k]!;
    const col = table.columns[ci]!;
    provided.add(ci);
    if (e.type === "default_expr") {
      row[ci] = col.generated ? null : columnDefault(env, col);
      return;
    }
    if (col.generated) {
      throw pgError("generated_always", `cannot insert a non-DEFAULT value into column "${col.name}"`, "428C9");
    }
    if (col.identity?.always && overriding !== "system") {
      throw pgError("generated_always", `cannot insert a non-DEFAULT value into column "${col.name}"`, "428C9");
    }
    row[ci] = coerceToColumn(env, evalScalar(env, scope, e), col);
  });
  for (let i = 0; i < table.columns.length; i++) {
    const col = table.columns[i]!;
    if (!provided.has(i) && !col.generated) row[i] = columnDefault(env, col);
  }
  return row;
}
