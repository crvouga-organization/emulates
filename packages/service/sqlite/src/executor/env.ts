import type { ColumnRefExpr, SelectStmt } from "../ast/nodes.ts";
import { outOfContext, SqliteError, TriggerRaiseError } from "../errors/index.ts";
import type { ColumnTraits, EvalContext } from "../expressions/context.ts";
import { defaultFunctionRegistry, type FunctionContext, type FunctionRegistry } from "../functions/registry.ts";
import type { DatabaseState } from "../storage/database-state.ts";
import { AMBIGUOUS, type CellInfo, NO_CELL, type RowShape } from "../storage/row-shape.ts";
import type { TransactionManager } from "../transactions/manager.ts";
import { canonicalizeNumber, SqlJsonText, SqlReal, type SqlValue } from "../types/value.ts";
import { FullTextRow } from "../vtable/fts/full-text-row.ts";
import type { CteScope } from "./cte.ts";
import type { Journal, Policy } from "./journal.ts";
import type { Relation } from "./relation.ts";
import type { ScopeRow } from "./rows.ts";

/** What is known of a SELECT before it runs. */
export interface Described {
  /** Its result columns: their names, and what they keep from their expressions for later comparisons. */
  readonly columns: readonly CellInfo[];
  readonly needs: readonly Need[];
  /** It calls a function such as random(), so it may give other rows each time it runs. */
  readonly varies: boolean;
}

/** What a SELECT reads from around it: a column of an outer query, or a table of an outer WITH clause. */
export type Need = ColumnRefExpr | { type: "cte"; name: string };

/** A SELECT that has been checked, and knows how to find its rows. */
export interface Query extends Described {
  /** The names that its result columns have for whoever runs the statement. */
  readonly titles: readonly string[];
  /** Its rows, or the first `limit` of them. `parent` is the row of the query around it. */
  run(parent?: EvalContext, limit?: number): Relation;
}

/** Runs the SELECTs inside a statement. */
export interface SelectRunner {
  /** Checks a SELECT, reading no row. */
  describe(stmt: SelectStmt, env: ExecutionEnv, parent?: EvalContext): Described;
  /** Its rows, or the first `limit` of them. */
  run(stmt: SelectStmt, env: ExecutionEnv, parent?: EvalContext, limit?: number): Relation;
}

/** The rows a SELECT gave, up to `limit` of them. It gives the same ones for as long as its needs have these values. */
export interface KnownRows {
  limit: number;
  needs: readonly unknown[];
  rows: Relation;
}

const NO_CTES: CteScope = new Map();
const MAX_DEPTH = 1000;

export interface ExecutionHooks {
  now?: () => Date;
  random?: () => bigint;
  /** Raw xorshift64* output for `randomblob`. */
  randomU64?: () => bigint;
}

export class ExecutionEnv {
  readonly state: DatabaseState;
  readonly transactions: TransactionManager;
  readonly functions: FunctionRegistry;
  readonly positional: SqlValue[];
  readonly named: Map<string, SqlValue>;
  readonly hooks: ExecutionHooks;
  /** The tables that the WITH clauses around the running SELECT declare. */
  ctes: CteScope = NO_CTES;
  selects!: SelectRunner;
  /** The SELECTs read since the last write. See {@link ExecutionEnv.reading}. */
  knownRows?: WeakMap<SelectStmt, KnownRows>;
  /** Those of them that read nothing from around them, where they keep the answer they had at first. */
  firstRows?: WeakMap<SelectStmt, KnownRows>;
  private kept?: WeakMap<object, object>;
  private notes?: WeakMap<object, object>;
  private plans = new WeakMap<object, object>();
  /** The schema that the plans are for. */
  private plannedFor: string | number | null = null;

  /** What the statement that writes now can take back, together with the triggers it fires. */
  journal: Journal | null = null;
  /** How the statement that fired the running trigger resolves conflicts, if it says so. Then the trigger's do too. */
  policy: Policy | null = null;
  /** How many triggers and foreign key actions run inside one another. */
  triggerDepth = 0;
  /** The OLD and NEW rows of the trigger that runs now. */
  triggerScope: ScopeRow | null = null;

  /** Cap the rows of the statement itself, not of a SELECT inside it (used by Statement.get). */
  maxRows = Number.POSITIVE_INFINITY;
  includeNamedRows = true;
  includeValues = true;
  /** Source text of the statement currently executing (for sqlite_master.sql). */
  statementSql: string | null = null;

  constructor(
    state: DatabaseState,
    transactions: TransactionManager,
    params: readonly unknown[] = [],
    functions: FunctionRegistry = defaultFunctionRegistry,
    hooks: ExecutionHooks = {},
  ) {
    this.state = state;
    this.transactions = transactions;
    this.functions = functions;
    this.hooks = hooks;
    this.positional = params.map(toSqlValue);
    this.named = new Map();
  }

  reset(params: readonly unknown[]): void {
    this.positional.length = 0;
    for (const value of params) this.positional.push(toSqlValue(value));
    this.named.clear();
    this.ctes = NO_CTES;
    this.knownRows = undefined;
    this.firstRows = undefined;
    this.kept = undefined;
    this.notes = undefined;
    this.journal = null;
    this.policy = null;
    this.triggerDepth = 0;
    this.triggerScope = null;
    this.maxRows = Number.POSITIVE_INFINITY;
    this.includeNamedRows = true;
    this.includeValues = true;
    this.statementSql = null;
  }

  getBoundParameter(name: string | number): SqlValue {
    if (typeof name === "number") {
      if (name < 1 || name > this.positional.length) return null;
      return this.positional[name - 1]!;
    }
    const key = name.toLowerCase();
    if (!this.named.has(key)) {
      // Unnamed positional fallback is handled by the evaluator for PARAM_POS;
      // named placeholders that were never bound are NULL (SQLite).
      return null;
    }
    return this.named.get(key) ?? null;
  }

  setNamed(name: string, value: unknown): void {
    this.named.set(name.toLowerCase(), toSqlValue(value));
  }

  /** Run `read`, during which nothing is written, so a SELECT in it need not run twice for the same outer row. */
  reading<T>(read: () => T): T {
    if (this.knownRows) return read();
    this.knownRows = new WeakMap();
    this.kept = new WeakMap();
    try {
      return read();
    } finally {
      this.knownRows = undefined;
      this.kept = undefined;
    }
  }

  /**
   * Run `write`, in which a SELECT that reads nothing from around it keeps the answer it had at
   * first, whatever is written after that. SQLite does so for the values of an UPDATE.
   */
  writing<T>(write: () => T): T {
    const outer = this.firstRows;
    this.firstRows = new WeakMap();
    try {
      return write();
    } finally {
      this.firstRows = outer;
    }
  }

  /** Run a trigger for the rows in `scope`. It shares nothing that the statement that fired it has read. */
  within<T>(scope: ScopeRow, policy: Policy | null, run: () => T): T {
    const { knownRows, firstRows, kept, ctes, maxRows, triggerScope, policy: outer } = this;
    this.knownRows = undefined;
    this.firstRows = undefined;
    this.kept = undefined;
    this.ctes = NO_CTES;
    this.maxRows = Number.POSITIVE_INFINITY;
    this.triggerScope = scope;
    this.policy = policy;
    try {
      return this.nested(run);
    } finally {
      this.knownRows = knownRows;
      this.firstRows = firstRows;
      this.kept = kept;
      this.ctes = ctes;
      this.maxRows = maxRows;
      this.triggerScope = triggerScope;
      this.policy = outer;
    }
  }

  /** Run a trigger or a foreign key action. It may lead to others, but not without end. */
  nested<T>(run: () => T): T {
    if (this.triggerDepth >= MAX_DEPTH) throw new SqliteError("too many levels of trigger recursion", "other");
    this.triggerDepth++;
    try {
      return run();
    } finally {
      this.triggerDepth--;
    }
  }

  /** Run `run` for a view, which sees neither the CTEs around it nor the row that fired a trigger. */
  alone<T>(run: () => T): T {
    const { ctes, triggerScope } = this;
    this.ctes = NO_CTES;
    this.triggerScope = null;
    try {
      return run();
    } finally {
      this.ctes = ctes;
      this.triggerScope = triggerScope;
    }
  }

  /** What `make` reads for a node of the statement, kept until the next write. */
  keep<T extends object>(node: object, make: () => T): T {
    let known = this.kept?.get(node) as T | undefined;
    if (!known) {
      known = make();
      this.kept?.set(node, known);
    }
    return known;
  }

  /** Begin another statement of a script. The one before it may have changed the schema. */
  begin(sql: string): void {
    this.statementSql = sql;
    this.notes = undefined;
    const { schemaRevision } = this.state;
    if (schemaRevision === this.plannedFor) return;
    this.plannedFor = schemaRevision;
    this.plans = new WeakMap();
  }

  /** What `make` works out about a node of the statement, once per run. */
  note<T extends object>(node: object, make: () => T): T {
    this.notes ??= new WeakMap();
    let known = this.notes.get(node) as T | undefined;
    if (!known) {
      known = make();
      this.notes.set(node, known);
    }
    return known;
  }

  /** What `make` works out about a node of the statement from the schema alone, until that changes. */
  plan<T extends object>(node: object, make: () => T): T {
    let known = this.plans.get(node) as T | undefined;
    if (!known) {
      known = make();
      this.plans.set(node, known);
    }
    return known;
  }

  createEvalContext(row: ScopeRow | null = null, parent?: EvalContext): RowContext {
    return this.createCursor(row?.shape ?? null, parent, row);
  }

  /** A context for many rows of one shape: assign each to its `row` in turn. */
  createCursor(shape: RowShape | null, parent?: EvalContext, row: ScopeRow | null = null): RowContext {
    const { triggerScope } = this;
    const outer =
      parent ??
      (triggerScope && triggerScope !== row
        ? this.createCursor(triggerScope.shape, undefined, triggerScope)
        : undefined);
    return new RowContext(this, shape, row, outer);
  }

  createFunctionContext(): FunctionContext {
    const { state, hooks } = this;
    return {
      changes: () => state.changes,
      totalChanges: () => state.totalChanges,
      lastInsertRowid: () => state.lastInsertRowid,
      now: hooks.now,
      random: hooks.random,
      randomU64: hooks.randomU64,
      get caseSensitiveLike() {
        return state.caseSensitiveLike;
      },
    };
  }
}

const raiseTrigger: NonNullable<EvalContext["raise"]> = (action, message) => {
  throw new TriggerRaiseError(action, message);
};

const NO_TRAITS: ColumnTraits = {};

// Shared methods avoid repeated name definitions in bundles built with keepNames.
export class RowContext implements EvalContext {
  readonly functions: FunctionRegistry;
  readonly raise: EvalContext["raise"];
  /** What aggregate and window functions give for the row, by their expression. */
  computed?: EvalContext["computed"];
  private functionState: FunctionContext | undefined;

  constructor(
    private readonly env: ExecutionEnv,
    readonly shape: RowShape | null,
    /** The row that expressions read now. */
    public row: ScopeRow | null,
    readonly parent: EvalContext | undefined,
  ) {
    this.functions = env.functions;
    this.raise = env.triggerScope ? raiseTrigger : undefined;
  }

  get functionContext(): FunctionContext {
    this.functionState ??= this.env.createFunctionContext();
    return this.functionState;
  }

  at(position: number): SqlValue {
    return this.row?.at(position) ?? null;
  }

  describeAt(position: number): ColumnTraits | undefined {
    return this.shape?.cells[position];
  }

  findColumn(table: string | null, name: string): SqlValue | undefined {
    const position = this.shape?.position(table, name) ?? NO_CELL;
    if (position >= 0) return this.at(position);
    if (position === AMBIGUOUS) throw ambiguousColumn({ table, name });
    return this.findSpecial(table, name.toLowerCase())?.value;
  }

  resolveColumn(table: string | null, name: string): SqlValue {
    const value = this.findColumn(table, name);
    if (value === undefined) throw noSuchColumn({ table, name });
    return value;
  }

  describeColumn(table: string | null, name: string): ColumnTraits | undefined {
    const position = this.shape?.position(table, name) ?? NO_CELL;
    if (position >= 0) return this.describeAt(position);
    return position === AMBIGUOUS ? NO_TRAITS : this.findSpecial(table, name.toLowerCase())?.traits;
  }

  /** TRUE and FALSE, unless a column has that name. */
  private findSpecial(table: string | null, key: string): { value: SqlValue; traits: ColumnTraits } | undefined {
    if (table === null && key === "true") return { value: 1, traits: NO_TRAITS };
    if (table === null && key === "false") return { value: 0, traits: NO_TRAITS };
    return undefined;
  }

  getParameter(name: string | number): SqlValue {
    return this.env.getBoundParameter(name);
  }

  note<T extends object>(node: object, make: () => T): T {
    return this.env.note(node, make);
  }

  plan<T extends object>(node: object, make: () => T): T {
    return this.env.plan(node, make);
  }

  executeSelect(select: SelectStmt, limit?: number): Relation {
    return this.env.selects.run(select, this.env, this, limit);
  }

  matchFts(column: ColumnRefExpr, text: string): boolean {
    const position = this.positionOf(column);
    const place = position < 0 ? undefined : this.shape!.placeAt(position);
    const row = place && this.row?.from(place.source);
    // An outer join has none where nothing matched.
    if (row === null) return false;
    if (!(row instanceof FullTextRow)) throw outOfContext("MATCH");
    const { source, offset } = place!;
    const found = row.matching(text, offset < row.table.columns.length ? offset : null);
    // Another row object: a join may read this one again, and match it with something else.
    if (found && found !== row) this.row!.put(source, found);
    return found !== null;
  }

  fullTextRow(column: ColumnRefExpr): FullTextRow {
    const position = this.positionOf(column);
    if (position < 0 && this.parent?.fullTextRow) return this.parent.fullTextRow(column);
    const row = position < 0 ? undefined : this.row?.from(this.shape!.placeAt(position).source);
    if (!(row instanceof FullTextRow)) throw new SqliteError("no such cursor: 0", "other");
    return row;
  }

  private positionOf({ position, table, name }: ColumnRefExpr): number {
    return position ?? this.shape?.position(table, name) ?? NO_CELL;
  }
}

type ColumnName = Pick<ColumnRefExpr, "table" | "name">;

const nameOf = ({ table, name }: ColumnName): string => (table ? `${table}.${name}` : name);

export const noSuchColumn = (column: ColumnName): SqliteError =>
  new SqliteError(`no such column: ${nameOf(column)}`, "no_such_column");

export const ambiguousColumn = (column: ColumnName): SqliteError =>
  new SqliteError(`ambiguous column name: ${nameOf(column)}`, "other");

export function toSqlValue(value: unknown): SqlValue {
  if (value === null || typeof value === "string" || typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new SqliteError("only finite numbers can be bound", "datatype_mismatch");
    return canonicalizeNumber(value);
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof SqlReal || value instanceof SqlJsonText) return value;
  if (value instanceof Uint8Array) {
    if (isSharedArrayBufferView(value)) {
      throw new SqliteError("cannot bind SharedArrayBuffer-backed buffers; copy into a Uint8Array first", "misuse");
    }
    return new Uint8Array(value);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer) {
    throw new SqliteError("cannot bind SharedArrayBuffer; copy into an ArrayBuffer or Uint8Array first", "misuse");
  }
  if (ArrayBuffer.isView(value)) {
    const kind = Object.prototype.toString.call(value).slice(8, -1);
    throw new SqliteError(`cannot bind ${kind}; only Uint8Array and ArrayBuffer are accepted as BLOB values`, "misuse");
  }
  throw new SqliteError(`unsupported bind value: ${typeof value}`, "datatype_mismatch");
}

function isSharedArrayBufferView(view: ArrayBufferView): boolean {
  return typeof SharedArrayBuffer !== "undefined" && view.buffer instanceof SharedArrayBuffer;
}
