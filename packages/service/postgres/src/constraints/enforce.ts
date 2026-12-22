import { compareText, resolveCollation } from "../types/collation.ts";
import { evalBinary } from "../expressions/operators.ts";
import type { Expr } from "../ast/nodes.ts";
import { pgError } from "../errors/error.ts";
import type { ExecEnv } from "../executor/relation.ts";
import { RowScope } from "../executor/relation.ts";
import { makeEvalScope } from "../executor/select.ts";
import { evalExpr } from "../expressions/eval.ts";
import { KeyIndex, type KeyOf } from "../indexes/index.ts";
import { columnsKey, type Key, type KeyColumn, keysAgree, valuesKey } from "../indexes/keys.ts";
import { columnsIndex, type KeyLookup, keyColumns, uniqueIndex, uniqueIndexKey } from "../indexes/lookup.ts";
import { EngineCtx } from "../expressions/context.ts";
import type {
  ConstraintMeta,
  DatabaseState,
  IndexMeta,
  PendingForeignKey,
  TableData,
} from "../storage/database-state.ts";
import { castTo } from "../types/cast.ts";
import { datumKey } from "../types/compare.ts";
import { type Datum, datumText, type TypeId, tv } from "../types/value.ts";

function tableScope(table: TableData, row: Datum[]): RowScope {
  const cols = table.columns.map((c) => ({ name: c.name, type: c.type.id, table: table.name }));
  return new RowScope(cols, row, null, new Set([table.name]));
}

/**
 * The type an expression over `table` yields, found by evaluating it against an all-NULL row.
 * Binding errors (unknown column or function) surface as they would when PostgreSQL parses the expression.
 */
export function expressionTypeOf(env: ExecEnv, table: TableData, expr: Expr): TypeId {
  const scope = makeEvalScope(
    env,
    tableScope(
      table,
      table.columns.map(() => null),
    ),
  );
  const v = evalExpr(env.ctx, scope, expr);
  return v.t === "unknown" ? "text" : v.t;
}

/** NOT NULL column constraints (23502). */
export function checkNotNull(env: ExecEnv, table: TableData, row: Datum[]): void {
  void env;
  for (let i = 0; i < table.columns.length; i++) {
    const c = table.columns[i]!;
    if (c.notNull && (row[i] ?? null) === null) {
      throw pgError(
        "not_null_violation",
        `null value in column "${c.name}" of relation "${table.name}" violates not-null constraint`,
        "23502",
      );
    }
  }
}

/** CHECK constraints (23514); NULL results pass. */
export function checkChecks(env: ExecEnv, table: TableData, row: Datum[]): void {
  for (const con of table.constraints) {
    if (con.kind !== "check") continue;
    const scope = makeEvalScope(env, tableScope(table, row));
    const v = evalExpr(env.ctx, scope, con.expr);
    if (v.v === null) continue;
    const b = castTo(env.ctx, v, "bool", {});
    if (b.v !== true) {
      throw pgError(
        "check_violation",
        `new row for relation "${table.name}" violates check constraint "${con.name}"`,
        "23514",
      );
    }
  }
}

interface UniqueSpec {
  name: string;
  /** column indexes for plain column keys; -1 with expr set for expression keys */
  keys: Array<{ colIdx: number; expr: import("../ast/nodes.ts").Expr | null }>;
  columnNames: string[];
  nullsNotDistinct: boolean;
  where: import("../ast/nodes.ts").Expr | null;
  isPrimary: boolean;
  deferrable?: boolean;
}

export function uniqueSpecsFor(env: ExecEnv, table: TableData): UniqueSpec[] {
  const specs: UniqueSpec[] = [];
  for (const con of table.constraints) {
    if (con.kind !== "primary_key" && con.kind !== "unique") continue;
    specs.push({
      name: con.name,
      keys: con.columns.map((c) => ({ colIdx: table.columnIndex(c), expr: null })),
      columnNames: con.columns,
      nullsNotDistinct: con.kind === "unique" ? con.nullsNotDistinct : false,
      where: null,
      isPrimary: con.kind === "primary_key",
      deferrable: con.deferrable,
    });
  }
  const schema = env.ctx.state.schemas.get(table.schema);
  if (schema) {
    for (const idx of schema.indexesOn(table.name)) {
      if (!idx.unique || idx.isConstraint || idx.valid === false) continue;
      specs.push(uniqueSpecOfIndex(table, idx));
    }
  }
  return specs;
}

/** The uniqueness rule a unique index states, whether or not the index is currently valid. */
export function uniqueSpecOfIndex(table: TableData, idx: IndexMeta): UniqueSpec {
  return {
    name: idx.name,
    keys: idx.columns.map((c) => ({
      colIdx: c.column !== null ? table.columnIndex(c.column) : -1,
      expr: c.expr,
    })),
    columnNames: idx.columns.map((c) => c.column ?? "expr"),
    nullsNotDistinct: idx.nullsNotDistinct,
    where: idx.where,
    isPrimary: false,
  };
}

export function uniqueKeyOf(env: ExecEnv, table: TableData, spec: UniqueSpec, row: Datum[]): string | null {
  if (spec.where) {
    const scope = makeEvalScope(env, tableScope(table, row));
    const v = evalExpr(env.ctx, scope, spec.where);
    if (v.v !== true) return null; // partial index: row not covered
  }
  const parts: string[] = [];
  let hasNull = false;
  for (const k of spec.keys) {
    let value: Datum;
    let type: import("../types/value.ts").TypeId;
    if (k.expr) {
      const scope = makeEvalScope(env, tableScope(table, row));
      const v = evalExpr(env.ctx, scope, k.expr);
      value = v.v;
      type = v.t === "unknown" ? "text" : v.t;
    } else {
      value = row[k.colIdx] ?? null;
      type = table.columns[k.colIdx]!.type.id;
    }
    if (value === null) {
      hasNull = true;
      parts.push("\u0000N");
    } else {
      parts.push(datumKey(type, value));
    }
  }
  if (hasNull && !spec.nullsNotDistinct) return null; // NULLs are distinct
  return parts.join("\u0001");
}

function _describeKey(env: ExecEnv, table: TableData, spec: UniqueSpec, row: Datum[]): string {
  const names = spec.columnNames.join(", ");
  const values = spec.keys
    .map((k, _i) => {
      if (k.expr) return "…";
      const v = row[k.colIdx] ?? null;
      if (v === null) return "null";
      return datumText(table.columns[k.colIdx]!.type.id, v, env.ctx);
    })
    .join(", ");
  return `Key (${names})=(${values})`;
}

/**
 * Unique / primary key enforcement (23505). `selfIdx` is the row's own position when the table already
 * holds it, and the number of rows when it is about to be added.
 */
export function checkUnique(env: ExecEnv, table: TableData, row: Datum[], selfIdx: number, force = false): void {
  for (const spec of uniqueSpecsFor(env, table)) {
    if (spec.deferrable) env.ctx.state.mayHaveDeferredKeys = true;
    if (spec.deferrable && !force) continue;
    checkUniqueSpec(env, table, spec, row, selfIdx);
  }
  for (const constraint of table.constraints) {
    if (constraint.kind !== "exclude") continue;
    if (constraint.deferrable) env.ctx.state.mayHaveDeferredKeys = true;
    if (constraint.deferrable && !force) continue;
    if (findExclusionConflict(env, table, constraint, row, selfIdx) !== null) throw exclusionViolation(constraint.name);
  }
}

function usesNondeterministicCollation(env: ExecEnv, table: TableData, spec: UniqueSpec): boolean {
  return spec.keys.some((key) => {
    const column = table.columns[key.colIdx];
    return (
      column &&
      ["text", "varchar", "bpchar", "name"].includes(column.type.id) &&
      !resolveCollation(env.ctx.state, column.collate ?? env.ctx.state.defaultCollation).deterministic
    );
  });
}

function collationConflict(
  env: ExecEnv,
  table: TableData,
  spec: UniqueSpec,
  row: Datum[],
  selfIdx: number,
): number | null {
  if (uniqueKeyOf(env, table, spec, row) === null) return null;
  for (let i = 0; i < table.rowCount(); i++) {
    if (i === selfIdx) continue;
    const other = table.rowAt(i);
    if (uniqueKeyOf(env, table, spec, other) === null) continue;
    const matches = spec.keys.every((key) => {
      const a = key.expr
        ? evalExpr(env.ctx, makeEvalScope(env, tableScope(table, row)), key.expr)
        : tv(table.columns[key.colIdx]!.type.id, row[key.colIdx] ?? null);
      const b = key.expr
        ? evalExpr(env.ctx, makeEvalScope(env, tableScope(table, other)), key.expr)
        : tv(table.columns[key.colIdx]!.type.id, other[key.colIdx] ?? null);
      if (a.v === null || b.v === null) return spec.nullsNotDistinct && a.v === b.v;
      if (["text", "varchar", "bpchar", "name"].includes(a.t))
        return (
          compareText(env.ctx.state, String(a.v), String(b.v), table.columns[key.colIdx]?.collate ?? undefined) === 0
        );
      return datumKey(a.t, a.v) === datumKey(b.t, b.v);
    });
    if (matches) return i;
  }
  return null;
}

function checkUniqueSpec(env: ExecEnv, table: TableData, spec: UniqueSpec, row: Datum[], selfIdx: number): void {
  if (usesNondeterministicCollation(env, table, spec)) {
    if (collationConflict(env, table, spec, row, selfIdx) !== null)
      throw pgError("constraint_unique", `duplicate key value violates unique constraint "${spec.name}"`, "23505");
    return;
  }
  const key = uniqueIndexKey(env, table, spec, row);
  if (key === null) return;
  const self = selfIdx < table.rowCount() ? table.rowId(selfIdx) : -1;
  if (uniqueIndex(env, table, spec).first(key, self) !== null) {
    throw pgError("constraint_unique", `duplicate key value violates unique constraint "${spec.name}"`, "23505");
  }
}

/** does `row` conflict with an existing row under `spec`? returns the row index */
export function findConflict(env: ExecEnv, table: TableData, spec: UniqueSpec, row: Datum[]): number | null {
  if (usesNondeterministicCollation(env, table, spec)) return collationConflict(env, table, spec, row, -1);
  const key = uniqueIndexKey(env, table, spec, row);
  const id = key === null ? null : uniqueIndex(env, table, spec).first(key);
  return id === null ? null : table.positionOf(id);
}

export type ExclusionConstraint = Extract<ConstraintMeta, { kind: "exclude" }>;
const exclusionViolation = (name: string) =>
  pgError("constraint_exclusion", `conflicting key value violates exclusion constraint "${name}"`, "23P01");

export function findExclusionConflict(
  env: ExecEnv,
  table: TableData,
  con: ExclusionConstraint,
  row: Datum[],
  selfIdx = -1,
): number | null {
  const scope = makeEvalScope(env, tableScope(table, row));
  if (con.where && evalExpr(env.ctx, scope, con.where).v !== true) return null;
  const values = con.elements.map((element) => evalExpr(env.ctx, scope, element.expr));
  for (let i = 0; i < table.rowCount(); i++) {
    if (i === selfIdx) continue;
    const other = makeEvalScope(env, tableScope(table, table.rowAt(i)));
    if (con.where && evalExpr(env.ctx, other, con.where).v !== true) continue;
    if (
      con.elements.every(
        (element, j) =>
          evalBinary(env.ctx, element.operator, values[j]!, evalExpr(env.ctx, other, element.expr)).v === true,
      )
    )
      return i;
  }
  return null;
}

/** DEFERRABLE keys are checked after the statement, or at COMMIT when currently deferred. */
export function flushDeferredKeys(state: DatabaseState, all = false): void {
  if (!state.mayHaveDeferredKeys) return;
  const env: ExecEnv = { ctx: new EngineCtx(state), params: null, ctes: new Map(), outer: null };
  for (const schema of state.schemas.values())
    for (const table of schema.tables.values()) {
      for (const constraint of table.constraints) {
        if (constraint.kind !== "primary_key" && constraint.kind !== "unique" && constraint.kind !== "exclude")
          continue;
        if (!constraint.deferrable || (!all && foreignKeyDeferred(state, table.schema, constraint))) continue;
        if (constraint.kind === "exclude") {
          for (let i = 0; i < table.rowCount(); i++)
            if (findExclusionConflict(env, table, constraint, table.rowAt(i), i) !== null)
              throw exclusionViolation(constraint.name);
        } else {
          const spec = uniqueSpecsFor(env, table).find((spec) => spec.name === constraint.name)!;
          for (let i = 0; i < table.rowCount(); i++) checkUniqueSpec(env, table, spec, table.rowAt(i), i);
        }
      }
    }
}

export type { IndexMeta, UniqueSpec };

// ---------------------------------------------------------------------------
// foreign keys
// ---------------------------------------------------------------------------

type ForeignKeyMeta = Extract<ConstraintMeta, { kind: "foreign_key" }>;

/** `SET CONSTRAINTS` modes are keyed by schema and constraint name (shared with constraint triggers). */
export const constraintModeKey = (schema: string, name: string): string => JSON.stringify([schema, name]);

/**
 * Is this foreign key's check deferred right now? Only a DEFERRABLE constraint inside a transaction
 * block is: `SET CONSTRAINTS` overrides the declared `INITIALLY DEFERRED | IMMEDIATE` until commit.
 */
export function foreignKeyDeferred(
  state: DatabaseState,
  schema: string,
  con: { name: string; deferrable?: boolean; initiallyDeferred?: boolean },
): boolean {
  if (!state.inTransaction || con.deferrable !== true) return false;
  return state.constraintModes.get(constraintModeKey(schema, con.name)) ?? con.initiallyDeferred === true;
}

function referencedTableOf(env: ExecEnv, con: ForeignKeyMeta): TableData {
  const refTable = env.ctx.state.schemas.get(con.refSchema)?.tables.get(con.refTable);
  if (!refTable) {
    throw pgError("undefined_table", `relation "${con.refSchema}.${con.refTable}" does not exist`, "42P01");
  }
  return refTable;
}

/** The row that a referencing row's foreign key names, and its table; null when it names none. */
export function referencedRow(
  env: ExecEnv,
  table: TableData,
  con: ForeignKeyMeta,
  row: Datum[],
): { table: TableData; row: Datum[] } | null {
  const keys = referencedKeys(env, table, con);
  const wanted = wantedKey(env, con, keys, row);
  const id = wanted === null || wanted === false ? null : keys.index.first(wanted);
  if (id === null) return null;
  const parent = referencedTableOf(env, con);
  return { table: parent, row: parent.rowAt(parent.positionOf(id)) };
}

/** What a foreign key compares: the referencing and the referenced columns, and the index over the latter. */
interface ReferencedKeys {
  readonly columns: readonly KeyColumn[];
  readonly referenced: readonly KeyColumn[];
  readonly index: KeyLookup;
}

function referencedKeys(env: ExecEnv, table: TableData, con: ForeignKeyMeta): ReferencedKeys {
  const refTable = referencedTableOf(env, con);
  const referenced = keyColumns(refTable, con.refColumns);
  return { columns: keyColumns(table, con.columns), referenced, index: columnsIndex(refTable, referenced) };
}

/** The key of a referencing row in the types of the referenced columns; null when one of its values is NULL. */
function convertedKey(
  ctx: EngineCtx,
  columns: readonly KeyColumn[],
  referenced: readonly KeyColumn[],
  row: Datum[],
): Key | null {
  const types = referenced.map(({ type }) => type);
  const values = columns.map(({ at, type }, i) => {
    const value = row[at] ?? null;
    return value === null || type === types[i] ? value : castTo(ctx, tv(type, value), types[i]!, {}).v;
  });
  return valuesKey(types, values);
}

/**
 * The referenced key a referencing row asks for; `null` when the row needs no referenced row (MATCH
 * SIMPLE with a NULL, MATCH FULL all NULL) and `false` when no row can have it: MATCH FULL is violated
 * by a partly NULL key.
 */
function wantedKey(env: ExecEnv, con: ForeignKeyMeta, keys: ReferencedKeys, row: Datum[]): Key | null | false {
  const nulls = keys.columns.filter(({ at }) => (row[at] ?? null) === null).length;
  if (nulls > 0) return con.match === "full" && nulls < keys.columns.length ? false : null;
  return convertedKey(env.ctx, keys.columns, keys.referenced, row) ?? false;
}

const referencingViolation = (table: TableData, con: ForeignKeyMeta) =>
  pgError(
    "constraint_foreign_key",
    `insert or update on table "${table.name}" violates foreign key constraint "${con.name}"`,
    "23503",
  );

/** A referenced row removed or re-keyed under its referencing rows: RESTRICT is 23001, NO ACTION 23503. */
function referencedViolation(child: TableData, con: ForeignKeyMeta, action: string) {
  return action === "restrict"
    ? pgError(
        "restrict_violation",
        `update or delete on table "${con.refTable}" violates RESTRICT setting of foreign key constraint "${con.name}" on table "${child.name}"`,
        "23001",
      )
    : pgError(
        "constraint_foreign_key",
        `update or delete on table "${con.refTable}" violates foreign key constraint "${con.name}" on table "${child.name}"`,
        "23503",
      );
}

/** Every non-null key of `row` must exist in the table its foreign key references (23503). */
export function checkForeignKeys(env: ExecEnv, table: TableData, row: Datum[]): void {
  for (const con of table.constraints) {
    if (con.kind !== "foreign_key") continue;
    const keys = referencedKeys(env, table, con);
    const wanted = wantedKey(env, con, keys, row);
    if (wanted === null) continue;
    if (wanted === false || !keys.index.has(wanted)) throw referencingViolation(table, con);
  }
}

/** The key a row of `table` was given must exist, unless no row has it any more. */
function checkReferencingKey(env: ExecEnv, table: TableData, con: ForeignKeyMeta, key: Key | false): void {
  const keys = referencedKeys(env, table, con);
  if (key !== false && keys.index.has(key)) return;
  const held =
    key === false
      ? table.serializationRows().some((row) => wantedKey(env, con, keys, row) === false)
      : referencingRows(env, table, con, key).length > 0;
  if (held) throw referencingViolation(table, con);
}

/**
 * The keys a statement gave to a row must exist, now that the statement has written all of its rows and
 * unless the row is gone or has others by now: a constraint that is deferred right now is queued for
 * COMMIT, and one whose columns kept the values of `previous`, the row this one replaced, still holds.
 */
export function checkWrittenForeignKeys(env: ExecEnv, table: TableData, row: Datum[], previous: Datum[] | null): void {
  const { state } = env.ctx;
  for (const con of table.constraints) {
    if (con.kind !== "foreign_key") continue;
    if (previous) {
      const columns = keyColumns(table, con.columns);
      const key = columnsKey(columns, row, true);
      if (columnsKey(columns, previous, true) === key) continue;
    }
    const wanted = wantedKey(env, con, referencedKeys(env, table, con), row);
    if (wanted === null) continue;
    if (foreignKeyDeferred(state, table.schema, con)) defer(state, table, con, "referencing", wanted);
    else checkReferencingKey(env, table, con, wanted);
  }
}

function defer(
  state: DatabaseState,
  { schema, name }: TableData,
  con: ForeignKeyMeta,
  side: PendingForeignKey["side"],
  key: Key | false,
): void {
  state.pendingForeignKeys = {
    previous: state.pendingForeignKeys,
    schema,
    table: name,
    constraint: con.name,
    side,
    key,
  };
}

/**
 * Run the queued foreign key checks whose constraint is no longer deferred (all of them with `all`,
 * at COMMIT): a key that rows still reference has to be some row's. A failed check stays queued; the
 * caller rolls back.
 */
export function flushDeferredForeignKeys(state: DatabaseState, all = false): void {
  flushDeferredKeys(state, all);
  if (state.pendingForeignKeys === null) return;
  const env: ExecEnv = { ctx: new EngineCtx(state), params: null, ctes: new Map(), outer: null };
  const pending: PendingForeignKey[] = [];
  for (let one: PendingForeignKey | null = state.pendingForeignKeys; one; one = one.previous) pending.push(one);
  let kept: PendingForeignKey | null = null;
  for (const one of pending.reverse()) {
    const table = state.schemas.get(one.schema)?.tables.get(one.table);
    const con = table?.constraints.find(
      (c): c is ForeignKeyMeta => c.kind === "foreign_key" && c.name === one.constraint,
    );
    if (!table || !con) continue;
    if (!all && foreignKeyDeferred(state, table.schema, con)) {
      kept = { ...one, previous: kept };
      continue;
    }
    if (one.side === "referencing" || one.key === false) checkReferencingKey(env, table, con, one.key);
    else checkReferencedKey(env, table, con, one.key);
  }
  state.pendingForeignKeys = kept;
}

export interface ReferencingConstraint {
  table: TableData;
  constraint: ForeignKeyMeta;
}

/** The key a row of the referenced table has for `con`; null when it holds a NULL, which nothing references. */
export function referencedKey(table: TableData, con: ForeignKeyMeta, row: Datum[]): Key | null {
  return columnsKey(keyColumns(table, con.refColumns), row);
}

/** The rows of the referencing table `child` that hold `key`, by identity. */
export function referencingRows(env: ExecEnv, child: TableData, con: ForeignKeyMeta, key: Key): number[] {
  const columns = keyColumns(child, con.columns);
  const referenced = keyColumns(referencedTableOf(env, con), con.refColumns);
  if (columns.every(({ type }, i) => keysAgree(type, referenced[i]!.type)))
    return columnsIndex(child, columns).ids(key);
  const name = `columns ${columns.map(({ at, type }, i) => `${at} ${type} as ${referenced[i]!.type}`).join(" ")}`;
  const keyOf: KeyOf<EngineCtx> = (row, ctx) => convertedKey(ctx, columns, referenced, row);
  return child.derive(name, () => new KeyIndex(keyOf), env.ctx).ids(key);
}

/**
 * NO ACTION: rows that hold a key given up by the row they referenced are an error (23503), unless
 * another row has taken the key.
 */
export function checkReferencedKey(env: ExecEnv, child: TableData, con: ForeignKeyMeta, key: Key): void {
  if (referencedKeys(env, child, con).index.has(key)) return;
  if (referencingRows(env, child, con, key).length > 0) throw referencedViolation(child, con, "no_action");
}

/**
 * What becomes of the rows that reference `key`, which its row no longer has: nothing under NO ACTION
 * (checked here, or at COMMIT when deferred) and RESTRICT, which never waits.
 */
export function rejectReferences(
  env: ExecEnv,
  { table: child, constraint: con }: ReferencingConstraint,
  key: Key,
  action: "no_action" | "restrict",
): void {
  const { state } = env.ctx;
  if (action === "restrict") {
    if (referencingRows(env, child, con, key).length > 0) throw referencedViolation(child, con, action);
  } else if (foreignKeyDeferred(state, child.schema, con)) defer(state, child, con, "referenced", key);
  else checkReferencedKey(env, child, con, key);
}

/** all FK constraints in the database that reference `table` */
export function referencingConstraints(env: ExecEnv, table: TableData): ReferencingConstraint[] {
  const out: ReferencingConstraint[] = [];
  for (const schema of env.ctx.state.schemas.values()) {
    for (const name of schema.tablesReferencing(table.schema, table.name)) {
      const t = schema.tables.get(name)!;
      for (const con of t.constraints) {
        if (con.kind === "foreign_key" && con.refSchema === table.schema && con.refTable === table.name) {
          out.push({ table: t, constraint: con });
        }
      }
    }
  }
  return out;
}
