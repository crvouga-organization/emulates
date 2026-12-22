import type {
  DeleteStmt,
  Expr,
  InsertStmt,
  OnConflictClause,
  SelectStmt,
  UpdateSet,
  UpdateStmt,
} from "../ast/nodes.ts";
import {
  type ExclusionConstraint,
  findConflict,
  findExclusionConflict,
  uniqueSpecsFor,
} from "../constraints/enforce.ts";
import { pgError, unsupported } from "../errors/error.ts";
import { chooseReadPath, readIndexRows } from "../planner/read-path.ts";
import { recordSequentialScan } from "../schema/statistics.ts";
import type { ColumnMeta, TableData } from "../storage/database-state.ts";
import { castTo } from "../types/cast.ts";
import {
  type Datum,
  isCompositeType,
  type PgRecord,
  type TypedValue,
  tv,
  typeDisplayName,
  UNKNOWN,
} from "../types/value.ts";
import { coerceToColumn, columnDefault, tableRowScope } from "./column-values.ts";
import {
  checkPartitionConstraint,
  isPartitioned,
  leafPartitions,
  routeRow,
  satisfiesPartitionConstraint,
} from "./partition.ts";
import { checkReplicaIdentityFor } from "./publication.ts";
import {
  childEnv,
  commandResult,
  type ExecEnv,
  type ExecResult,
  type RelColumn,
  type Relation,
  RowScope,
} from "./relation.ts";
import { evalReturning, type ReturningRow, type ReturningSource } from "./returning.ts";
import { checkReturnedRowVisible, checkRowSecurity, rowSecurityFilter } from "./row-security.ts";
import { tableRead } from "./scan.ts";
import { applyWith, buildFrom, evalPredicate, evalScalar, executeSelectStmt, joinCandidates } from "./select.ts";
import { mentionsSystemColumn, systemColumns, withSystemValues } from "./system-columns.ts";
import { type StoredRow, type TableWriter, writerOf, writing } from "./writes.ts";

// ---------------------------------------------------------------------------
// targets
// ---------------------------------------------------------------------------

/** The table a statement writes, by name. */
export function requireTargetTable(env: ExecEnv, parts: string[], verb: string): TableData {
  const state = env.ctx.state;
  const table = state.findTable(parts);
  if (table) return table;
  const view = state.findView(parts);
  if (view) {
    throw pgError("wrong_object_type", `cannot ${verb} view "${view.name}"`, "42809");
  }
  throw pgError("undefined_table", `relation "${parts.join(".")}" does not exist`, "42P01");
}

/** A row of the target that the WHERE clause accepts, and the row of the other FROM items it goes with. */
interface Match extends StoredRow {
  readonly position: number;
  readonly scope: RowScope;
  readonly source: Datum[] | undefined;
}

/**
 * The rows of `table` that an UPDATE or DELETE of `target` changes, as the statement found them: `target`
 * itself, or a partition of it. Each goes with the first row of `source` that the WHERE clause accepts.
 */
function* matchingRows(
  env: ExecEnv,
  target: TableData,
  table: TableData,
  event: "update" | "delete",
  stmt: { readonly alias: string | null; readonly where: Expr | null; readonly returning: unknown },
  source: { rel: Relation; rangeVars: Set<string> } | null,
  /** whether something other than the WHERE clause reads xmin, xmax, ctid or tableoid */
  systemValues: boolean,
): Generator<Match> {
  const { where } = stmt;
  const label = stmt.alias ?? target.name;
  const found = tableRead(env, table);
  const system = systemValues || mentionsSystemColumn(where);
  const columns: RelColumn[] = [
    ...table.columns.map((c) => ({ name: c.name, type: c.type.id, table: label })),
    ...(system ? systemColumns(label) : []),
  ];
  const scopeColumns = source ? [...columns, ...source.rel.columns] : columns;
  const rangeVars = new Set([label, ...(source?.rangeVars ?? [])]);
  const partners = source ? joinCandidates(env, columns, source.rel, where) : null;
  // row-level security: the rows the command may change, and (when it reads them) may see
  const changeable = rowSecurityFilter(env, target, event);
  const readable = where || stmt.returning || source ? rowSecurityFilter(env, target, "select") : null;

  const path = where && !source ? chooseReadPath(env, found, label, where) : null;
  const positions = path?.index ? readIndexRows(env, found, path) : null;
  const count = positions?.length ?? found.rowCount();
  if (!positions) recordSequentialScan(env.ctx.state, found, count);
  for (let i = 0; i < count; i++) {
    const position = positions ? positions[i]! : i;
    const row = found.rowAt(position);
    if ((changeable && !changeable(row)) || (readable && !readable(row))) continue;
    const values = system ? withSystemValues(found, row, position) : row;
    const match = (other?: Datum[]): Match | null => {
      const scope = new RowScope(scopeColumns, other ? [...values, ...other] : values, env.outer, rangeVars);
      if (where && !evalPredicate(env, scope, where)) return null;
      return { id: found.rowId(position), row, position, scope, source: other };
    };
    if (!partners) {
      const one = match();
      if (one) yield one;
      continue;
    }
    for (const i of partners(values)) {
      const one = match(source!.rel.rows[i]!);
      if (!one) continue;
      yield one;
      break;
    }
  }
}

/** The tables that hold the rows of `target`: its partitions when it has any. */
function tablesOf(env: ExecEnv, target: TableData): TableData[] {
  const { state } = env.ctx;
  return isPartitioned(state, target) ? leafPartitions(state, target) : [target];
}

/** RETURNING also reads the other FROM items, as the statement's other range variables. */
function returningSource(source: { rel: Relation; rangeVars: Set<string> } | null): ReturningSource | undefined {
  return source ? { columns: source.rel.columns, rangeVars: source.rangeVars, afterTarget: true } : undefined;
}

// ---------------------------------------------------------------------------
// INSERT
// ---------------------------------------------------------------------------

function insertTargetColumns(table: TableData, stmt: InsertStmt): number[] {
  if (stmt.columns) {
    const seen = new Set<string>();
    return stmt.columns.map((name) => {
      const i = table.columnIndex(name);
      if (i === -1) {
        throw pgError("undefined_column", `column "${name}" of relation "${table.name}" does not exist`, "42703");
      }
      if (seen.has(name)) {
        throw pgError("duplicate_column", `column "${name}" specified more than once`, "42701");
      }
      seen.add(name);
      const col = table.columns[i]!;
      if (col.generated) {
        throw pgError("generated_always", `cannot insert a non-DEFAULT value into column "${name}"`, "428C9");
      }
      return i;
    });
  }
  // all non-generated columns in table order
  const idxs: number[] = [];
  for (let i = 0; i < table.columns.length; i++) {
    if (!table.columns[i]!.generated) idxs.push(i);
  }
  return idxs;
}

/** DEFAULT keyword marker in a VALUES row */
const DEFAULT_MARKER = Symbol("default");
type SourceCell = TypedValue | typeof DEFAULT_MARKER;

/** source rows; handles bare VALUES lists so the DEFAULT keyword works */
function insertSourceRows(env: ExecEnv, stmt: InsertStmt, colIdxs: number[]): SourceCell[][] {
  if (stmt.source === "default_values") {
    return [[]];
  }
  const src = stmt.source;
  const isBareValues = src.body.type === "values" && !src.with && src.orderBy.length === 0 && !src.limit && !src.offset;
  if (isBareValues && src.body.type === "values") {
    const rows: SourceCell[][] = [];
    for (const exprRow of src.body.rows) {
      if (exprRow.length > colIdxs.length) {
        throw pgError("syntax", "INSERT has more expressions than target columns", "42601");
      }
      const vals: SourceCell[] = exprRow.map((e) => {
        if (e.type === "default_expr") return DEFAULT_MARKER;
        return evalScalar(env, env.outer, e);
      });
      rows.push(vals);
    }
    return rows;
  }
  const rel = executeSelectStmt(env, src);
  if (rel.columns.length > colIdxs.length) {
    throw pgError("syntax", "INSERT has more expressions than target columns", "42601");
  }
  return rel.rows.map((r) =>
    r.map((v, i) => {
      const t = rel.columns[i]!.type;
      return tv(t === UNKNOWN ? "text" : t, v);
    }),
  );
}

type ArbiterMatch = { spec: ReturnType<typeof uniqueSpecsFor>[number] } | { exclusion: ExclusionConstraint };

/** An inference element or index expression, compared structurally (column qualifiers dropped). */
function inferenceKey(e: Expr): string {
  return JSON.stringify(e, (key, value) => {
    if (key === "parts" && Array.isArray(value) && value.length > 1) return [value[value.length - 1]];
    return value;
  });
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

/** predicate_implied_by, structurally: the index predicate is the target's WHERE or one of its AND-ed terms. */
function predicateImplied(indexWhere: Expr, targetWhere: Expr): boolean {
  const wanted = inferenceKey(indexWhere);
  const conjuncts = (e: Expr): Expr[] =>
    e.type === "binop" && e.op === "and" ? [...conjuncts(e.left), ...conjuncts(e.right)] : [e];
  const have = new Set(conjuncts(targetWhere).map(inferenceKey));
  return have.has(wanted) || conjuncts(indexWhere).every((c) => have.has(inferenceKey(c)));
}

function resolveArbiters(env: ExecEnv, table: TableData, clause: OnConflictClause): ArbiterMatch[] {
  const specs = uniqueSpecsFor(env, table);
  if (!clause.target) {
    if (clause.action === "nothing") {
      const exclusion = table.constraints.filter((con): con is ExclusionConstraint => con.kind === "exclude");
      if (specs.some((s) => s.deferrable) || exclusion.some((c) => c.deferrable))
        throw pgError(
          "feature_not_supported",
          "ON CONFLICT does not support deferrable unique constraints/exclusion constraints as arbiters",
          "55000",
        );
      return [...specs.map((spec) => ({ spec })), ...exclusion.map((exclusion) => ({ exclusion }))];
    }
    throw pgError("syntax", "ON CONFLICT DO UPDATE requires inference specification or constraint name", "42601");
  }
  if ("constraint" in clause.target) {
    const name = clause.target.constraint;
    const exclusion = table.constraints.find(
      (con): con is ExclusionConstraint => con.kind === "exclude" && con.name === name,
    );
    if (exclusion) {
      if (clause.action !== "nothing")
        throw pgError("wrong_object_type", "ON CONFLICT DO UPDATE not supported with exclusion constraints", "42809");
      if (exclusion.deferrable)
        throw pgError(
          "feature_not_supported",
          "ON CONFLICT does not support deferrable unique constraints/exclusion constraints as arbiters",
          "55000",
        );
      return [{ exclusion }];
    }
    const spec = specs.find((s) => s.name === name);
    if (spec?.deferrable)
      throw pgError(
        "feature_not_supported",
        "ON CONFLICT does not support deferrable unique constraints/exclusion constraints as arbiters",
        "55000",
      );
    if (!spec) {
      throw pgError("undefined_object", `constraint "${name}" for table "${table.name}" does not exist`, "42704");
    }
    return [{ spec }];
  }
  // infer_arbiter_indexes: a unique index (or key constraint) whose key columns and expressions are
  // exactly the inference elements, and whose partial-index predicate the target's WHERE implies
  const wantedColumns = new Set<string>();
  const wantedExprs = new Set<string>();
  for (const e of clause.target.columns) {
    if (e.type === "colref") wantedColumns.add(e.parts[e.parts.length - 1]!);
    else wantedExprs.add(inferenceKey(e));
  }
  const targetWhere = clause.target.where;
  const matches = specs.filter((s) => {
    const columns = new Set<string>();
    const exprs = new Set<string>();
    for (const k of s.keys) {
      if (k.expr) exprs.add(inferenceKey(k.expr));
      else columns.add(table.columns[k.colIdx]?.name ?? "");
    }
    if (!sameSet(columns, wantedColumns) || !sameSet(exprs, wantedExprs)) return false;
    return s.where === null || (targetWhere !== null && predicateImplied(s.where, targetWhere));
  });
  if (matches.length === 0) {
    throw pgError(
      "invalid_column_reference",
      "there is no unique or exclusion constraint matching the ON CONFLICT specification",
      "42P10",
    );
  }
  if (matches.some((spec) => spec.deferrable))
    throw pgError(
      "feature_not_supported",
      "ON CONFLICT does not support deferrable unique constraints/exclusion constraints as arbiters",
      "55000",
    );
  return matches.map((spec) => ({ spec }));
}

/** ON CONFLICT DO UPDATE: the row at `position` changed as the clause says; null when its WHERE rejects the row. */
function updateConflicting(
  env: ExecEnv,
  target: TableData,
  writer: TableWriter,
  label: string,
  position: number,
  proposed: Datum[],
  action: { readonly sets: UpdateSet[]; readonly where: Expr | null },
): { old: Datum[]; new: Datum[]; position: number } | null {
  const { table } = writer;
  const old: StoredRow = { id: table.rowId(position), row: table.rowAt(position) };
  // scope: target table columns visible under its alias/name, plus excluded.*
  const cols = [
    ...table.columns.map((c) => ({ name: c.name, type: c.type.id, table: label })),
    ...table.columns.map((c) => ({ name: c.name, type: c.type.id, table: "excluded" })),
  ];
  const scope = new RowScope(cols, [...old.row, ...proposed], env.outer, new Set([label, "excluded"]));
  if (action.where && !evalPredicate(env, scope, action.where)) return null;
  // row security: the conflicting row must be one the role may update (an error, not a skip)
  const updatable = rowSecurityFilter(env, target, "update");
  if (updatable && !updatable(old.row)) {
    throw pgError(
      "misuse",
      `new row violates row-level security policy (USING expression) for table "${target.name}"`,
      "42501",
    );
  }
  const next = old.row.slice();
  applyUpdateSets(env, table, action.sets, scope, next);
  const row = writer.beforeUpdate(old, next);
  if (row === null) return null;
  checkRowSecurity(env, target, "update", row);
  checkPartitionConstraint(env, writer.table, row);
  const at = writer.update(old, row);
  return at === null ? null : { old: old.row, new: row, position: at };
}

/** The row `proposed` conflicts with under the ON CONFLICT clause, by position. */
function conflictingRow(
  env: ExecEnv,
  table: TableData,
  label: string,
  clause: OnConflictClause,
  proposed: Datum[],
): number | null {
  for (const arbiter of resolveArbiters(env, table, clause)) {
    const position =
      "exclusion" in arbiter
        ? findExclusionConflict(env, table, arbiter.exclusion, proposed)
        : findConflict(env, table, arbiter.spec, proposed);
    if (position === null) continue;
    // conflict_target WHERE clause constrains the arbiter (partial indexes)
    const where = clause.target && "columns" in clause.target ? clause.target.where : null;
    return where && !evalPredicate(env, tableRowScope(env, table, label, proposed), where) ? null : position;
  }
  return null;
}

export function executeInsert(env: ExecEnv, stmt: InsertStmt): ExecResult {
  return writing(env, stmt.with, (writer) => insertRows(applyWith(writer, stmt.with), stmt));
}

function insertRows(env: ExecEnv, stmt: InsertStmt): ExecResult {
  const target = requireTargetTable(env, stmt.table, "insert into");
  const partitioned = isPartitioned(env.ctx.state, target);
  const statement = writerOf(env, target);
  const label = stmt.alias ?? target.name;
  const colIdxs = insertTargetColumns(target, stmt);
  const sourceRows = insertSourceRows(env, stmt, colIdxs);
  // the columns no source value goes to; generated ones are worked out from the finished row
  const given = new Set(colIdxs.slice(0, sourceRows[0]?.length ?? 0));
  const rest = target.columns.flatMap((col, i) => (col.generated || given.has(i) ? [] : [i]));

  const returned: ReturningRow[] = [];
  // Rows the statement inserted, and the (old, new) pairs ON CONFLICT DO UPDATE rewrote: the transition tables.
  const addedRows: Datum[][] = [];
  const conflictOldRows: Datum[][] = [];
  const conflictNewRows: Datum[][] = [];
  const action = stmt.onConflict?.action ?? null;
  const updates = action !== null && action !== "nothing";
  // the rows this command has written, which ON CONFLICT DO UPDATE must not come across
  const own = updates ? new Set<Datum[]>() : null;

  statement.beforeStatement("insert");
  if (updates) statement.beforeStatement("update");
  for (const srcRow of sourceRows) {
    // assemble the full row
    const values: Datum[] = target.columns.map(() => null);
    for (let k = 0; k < srcRow.length; k++) {
      const col = target.columns[colIdxs[k]!]!;
      const cell = srcRow[k]!;
      if (cell === DEFAULT_MARKER) {
        values[colIdxs[k]!] = columnDefault(env, col);
        continue;
      }
      if (col.identity?.always && stmt.overriding !== "system") {
        throw pgError("generated_always", `cannot insert a non-DEFAULT value into column "${col.name}"`, "428C9");
      }
      values[colIdxs[k]!] = coerceToColumn(env, cell, col);
    }
    for (const i of rest) values[i] = columnDefault(env, target.columns[i]!);

    // a partitioned table routes the row to the partition that takes it
    const writer = partitioned ? writerOf(env, routeRow(env, target, values)) : statement;
    const row = writer.beforeInsert(values);
    if (row === null) continue;
    checkPartitionConstraint(env, writer.table, row);
    checkRowSecurity(env, target, "insert", row);
    if (stmt.returning) checkReturnedRowVisible(env, target, row);

    const conflict = stmt.onConflict ? conflictingRow(env, writer.table, label, stmt.onConflict, row) : null;
    if (conflict !== null) {
      if (action === null || action === "nothing") continue;
      if (own!.has(writer.table.rowAt(conflict))) {
        throw pgError(
          "cardinality_violation",
          "ON CONFLICT DO UPDATE command cannot affect row a second time",
          "21000",
        );
      }
      const updated = updateConflicting(env, target, writer, label, conflict, row, action);
      if (updated === null) continue;
      own!.add(updated.new);
      conflictOldRows.push(updated.old);
      conflictNewRows.push(updated.new);
      if (stmt.returning) returned.push({ ...updated, xmax: env.ctx.rowVersionXid(), table: writer.table });
      continue;
    }

    const position = writer.insert(row);
    own?.add(row);
    addedRows.push(row);
    if (stmt.returning) returned.push({ old: null, new: row, position, xmax: 0, table: writer.table });
  }

  statement.afterStatement("insert", [], addedRows);
  if (updates) statement.afterStatement("update", conflictOldRows, conflictNewRows);
  const count = addedRows.length + conflictNewRows.length;
  env.ctx.state.changes = count;
  if (!stmt.returning) return commandResult("INSERT", count);
  return evalReturning(env, target, label, stmt.returning, stmt.returningAliases, returned, "INSERT");
}

// ---------------------------------------------------------------------------
// UPDATE
// ---------------------------------------------------------------------------

export function applyUpdateSets(
  env: ExecEnv,
  table: TableData,
  sets: UpdateSet[],
  scope: RowScope,
  row: Datum[],
): void {
  for (const set of sets) {
    const target = set.columns[0];
    if (
      set.columns.length === 1 &&
      target &&
      target.subscripts === null &&
      target.fields.length > 0 &&
      "type" in set.value &&
      set.value.type !== "default_expr"
    ) {
      // SET composite_column.field = value
      const i = table.columnIndex(target.name);
      if (i === -1) {
        throw pgError(
          "undefined_column",
          `column "${target.name}" of relation "${table.name}" does not exist`,
          "42703",
        );
      }
      const v = evalScalar(env, scope, set.value);
      row[i] = assignCompositeField(env, table.columns[i]!, row[i] ?? null, target.fields, v);
      continue;
    }
    if (set.columns.some((c) => c.subscripts !== null || c.fields.length > 0)) {
      throw unsupported("UPDATE with subscripted or field-qualified target columns");
    }
    const colIdxs = set.columns.map((c) => {
      const i = table.columnIndex(c.name);
      if (i === -1) {
        throw pgError("undefined_column", `column "${c.name}" of relation "${table.name}" does not exist`, "42703");
      }
      if (table.columns[i]!.generated) {
        throw pgError("generated_always", `column "${c.name}" can only be updated to DEFAULT`, "428C9");
      }
      return i;
    });

    if (typeof set.value === "object" && "kind" in set.value && set.value.kind === "row_subquery") {
      const rel = executeSelectStmt(childEnv(env, scope), set.value.query);
      if (rel.rows.length > 1) {
        throw pgError(
          "cardinality_violation",
          "more than one row returned by a subquery used as an expression",
          "21000",
        );
      }
      const srcRow = rel.rows[0] ?? null;
      for (let k = 0; k < colIdxs.length; k++) {
        const col = table.columns[colIdxs[k]!]!;
        const v = srcRow === null ? tv(col.type.id, null) : tv(rel.columns[k]?.type ?? "text", srcRow[k] ?? null);
        row[colIdxs[k]!] = coerceToColumn(env, v.t === UNKNOWN ? tv("text", v.v) : v, col);
      }
      continue;
    }
    if (typeof set.value === "object" && "kind" in set.value && set.value.kind === "row_values") {
      if (set.value.items.length !== colIdxs.length) {
        throw pgError("syntax", "number of columns does not match number of values", "42601");
      }
      for (let k = 0; k < colIdxs.length; k++) {
        const col = table.columns[colIdxs[k]!]!;
        const e = set.value.items[k]!;
        if (e.type === "default_expr") {
          row[colIdxs[k]!] = columnDefault(env, col);
        } else {
          const v = evalScalar(env, scope, e);
          row[colIdxs[k]!] = coerceToColumn(env, v, col);
        }
      }
      continue;
    }
    // single expression
    const e = set.value as Expr;
    const col = table.columns[colIdxs[0]!]!;
    if (e.type === "default_expr") {
      row[colIdxs[0]!] = columnDefault(env, col);
    } else {
      const v = evalScalar(env, scope, e);
      row[colIdxs[0]!] = coerceToColumn(env, v, col);
    }
  }
}

/** The value of a composite column with `fields` (a path of attribute names) set to `value`. */
function assignCompositeField(
  env: ExecEnv,
  col: ColumnMeta,
  current: Datum,
  fields: string[],
  value: TypedValue,
): Datum {
  const assign = (type: string, base: Datum, path: string[]): Datum => {
    const attrs = isCompositeType(type) ? env.ctx.compositeAttributes(type) : null;
    if (!attrs) {
      throw pgError(
        "datatype_mismatch",
        `cannot assign to field "${path[0]}" of column "${col.name}" because its type ${typeDisplayName(type)} is not a composite type`,
        "42804",
      );
    }
    const index = attrs.names.indexOf(path[0]!);
    if (index === -1) {
      throw pgError(
        "undefined_column",
        `cannot assign to field "${path[0]}" of column "${col.name}" because there is no such column in data type ${typeDisplayName(type)}`,
        "42703",
      );
    }
    const old = base === null ? attrs.types.map(() => null) : (base as PgRecord).values;
    const fieldType = attrs.types[index]!;
    const next =
      path.length > 1
        ? assign(fieldType, old[index] ?? null, path.slice(1))
        : castTo(env.ctx, value, fieldType, { assignment: true }).v;
    const values = old.slice();
    values[index] = next;
    return { kind: "pgrecord", types: attrs.types.slice(), values, names: attrs.names.slice() };
  };
  return assign(col.type.id, current, fields);
}

export function executeUpdate(env: ExecEnv, stmt: UpdateStmt): ExecResult {
  if (stmt.whereCurrentOf) throw unsupported("WHERE CURRENT OF");
  return writing(env, stmt.with, (writer) => updateRows(applyWith(writer, stmt.with), stmt));
}

function updateRows(env: ExecEnv, stmt: UpdateStmt): ExecResult {
  const target = requireTargetTable(env, stmt.table, "update");
  const tables = tablesOf(env, target);
  for (const table of tables) checkReplicaIdentityFor(env.ctx.state, table, "update");
  const statement = writerOf(env, target);
  statement.beforeStatement("update");
  const source = stmt.from.length > 0 ? buildFrom(env, stmt.from) : null;
  const system = mentionsSystemColumn(stmt.sets);

  const oldRows: Datum[][] = [];
  const newRows: Datum[][] = [];
  const returned: ReturningRow[] = [];
  for (const table of tables) {
    const writer = writerOf(env, table);
    for (const match of matchingRows(env, target, table, "update", stmt, source, system)) {
      const next = match.row.slice();
      applyUpdateSets(env, table, stmt.sets, match.scope, next);
      const row = writer.beforeUpdate(match, next);
      if (row === null) continue;
      checkRowSecurity(env, target, "update", row);
      if (stmt.returning) checkReturnedRowVisible(env, target, row);
      let stored: { row: Datum[]; position: number; table: TableData };
      if (table !== target && !satisfiesPartitionConstraint(env, writer.table, row)) {
        // a row whose key belongs elsewhere now leaves this partition (as a DELETE) and enters another (as an INSERT)
        if (writer.delete([match]).length === 0) continue;
        const other = writerOf(env, routeRow(env, target, row));
        const moved = other.beforeInsert(row);
        if (moved === null) continue;
        checkPartitionConstraint(env, other.table, moved);
        stored = { row: moved, position: other.insert(moved), table: other.table };
      } else {
        checkPartitionConstraint(env, writer.table, row);
        const position = writer.update(match, row);
        if (position === null) continue;
        stored = { row, position, table: writer.table };
      }
      oldRows.push(match.row);
      newRows.push(stored.row);
      if (stmt.returning) {
        returned.push({
          old: match.row,
          new: stored.row,
          position: stored.position,
          xmax: 0,
          table: stored.table,
          ...(match.source ? { source: match.source } : {}),
        });
      }
    }
  }
  statement.afterStatement("update", oldRows, newRows);
  env.ctx.state.changes = newRows.length;
  if (!stmt.returning) return commandResult("UPDATE", newRows.length);
  const label = stmt.alias ?? target.name;
  const { returning, returningAliases } = stmt;
  return evalReturning(env, target, label, returning, returningAliases, returned, "UPDATE", returningSource(source));
}

// ---------------------------------------------------------------------------
// DELETE
// ---------------------------------------------------------------------------

export function executeDelete(env: ExecEnv, stmt: DeleteStmt): ExecResult {
  return writing(env, stmt.with, (writer) => deleteRows(applyWith(writer, stmt.with), stmt));
}

function deleteRows(env: ExecEnv, stmt: DeleteStmt): ExecResult {
  const target = requireTargetTable(env, stmt.table, "delete from");
  const tables = tablesOf(env, target);
  for (const table of tables) checkReplicaIdentityFor(env.ctx.state, table, "delete");
  const statement = writerOf(env, target);
  statement.beforeStatement("delete");
  const source = stmt.using.length > 0 ? buildFrom(env, stmt.using) : null;

  const oldRows: Datum[][] = [];
  const returned: ReturningRow[] = [];
  for (const table of tables) {
    const matches = [...matchingRows(env, target, table, "delete", stmt, source, false)];
    for (const removed of writerOf(env, table).delete(matches)) {
      oldRows.push(removed.row);
      if (!stmt.returning) continue;
      returned.push({
        old: removed.row,
        new: null,
        position: removed.position,
        xmax: env.ctx.rowVersionXid(),
        table,
        ...(removed.source ? { source: removed.source } : {}),
      });
    }
  }
  statement.afterStatement("delete", oldRows, []);
  env.ctx.state.changes = oldRows.length;
  if (!stmt.returning) return commandResult("DELETE", oldRows.length);
  const label = stmt.alias ?? target.name;
  const { returning, returningAliases } = stmt;
  return evalReturning(env, target, label, returning, returningAliases, returned, "DELETE", returningSource(source));
}

export type { Relation, SelectStmt };
