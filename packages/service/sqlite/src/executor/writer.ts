import { SqliteError } from "../errors/index.ts";
import type { EvalContext } from "../expressions/context.ts";
import { evalExpr } from "../expressions/eval.ts";
import { assertSchemaFunctionsSafe } from "../functions/schema-safety.ts";
import { notUnique } from "../indexes/keys.ts";
import type { DatabaseState, TriggerInfo } from "../storage/database-state.ts";
import { mismatch, type Row, type Rowid, rowidOf } from "../storage/row.ts";
import { ROWID, type RowShape } from "../storage/row-shape.ts";
import type { Table } from "../storage/table.ts";
import { applyStrictValue } from "../types/strict.ts";
import { applyAffinity, compareSql, isTruthySql, type SqlValue, unwrapSqlValue } from "../types/value.ts";
import type { ExecutionEnv } from "./env.ts";
import { type ForeignKey, foreignKeyFailed } from "./foreign-keys.ts";
import { completeRow, contextOf, generateValues } from "./generated.ts";
import type { Policy } from "./journal.ts";
import { type IndexRule, Rules, type UniqueKey } from "./rules.ts";
import type { Written } from "./target.ts";
import type { Changes } from "./triggers.ts";

/** Writes rows of one table with all that goes with them: constraints, indexes, foreign keys and triggers. */
export class Writer {
  readonly name: string;
  readonly table: Table;
  readonly rules: Rules;
  /** For expressions about no row, once there is one. */
  private plain: EvalContext | undefined;

  constructor(
    private readonly env: ExecutionEnv,
    readonly db: DatabaseState,
    name: string,
  ) {
    this.table = db.getWritableTableForDml(name);
    this.name = this.table.name;
    this.rules = Rules.of(this.table, db, env);
  }

  /** The columns of the table under its own name. */
  get shape(): RowShape {
    return this.table.shape(this.name);
  }

  get generated(): ReadonlySet<number> {
    return this.rules.generated;
  }

  /** Fails for a statement on whole rows, or on these columns, when a foreign key it has to look into is broken. */
  check(event: TriggerInfo["event"], places?: ReadonlySet<number>): void {
    const { env, db, table, rules } = this;
    if (!env.state.foreignKeysEnabled) return;
    const { own, others } = rules.foreignKeys(table, db, env);
    for (const key of own) if (!places || key.columns.some((place) => places.has(place))) key.check();
    if (event === "DELETE") for (const key of others) key.check();
  }

  /** What a row that was found before is by now, or undefined when it is gone. */
  current(row: Row): Row | undefined {
    const { table, rules } = this;
    const now = table.get(row.rowid);
    if (!table.withoutRowid || now === row) return now;
    // SQLite goes by the primary key, which is another row's when that one took its place.
    return this.holder(rules.keys.find((key) => key.primary)!, row);
  }

  /** `row` with its VIRTUAL generated columns. */
  complete(row: Row): Row {
    return completeRow(this.table, row, this.env);
  }

  /** A value as the column at this place keeps it. */
  store(offset: number, value: SqlValue): SqlValue {
    // Whether it can be a rowid is for the one who gives the row that.
    if (offset === ROWID || offset === this.rules.alias) return value;
    const { name, columns, strict } = this.table;
    const column = columns[offset]!;
    const converted = unwrapSqlValue(applyAffinity(value, column.affinity));
    return strict ? applyStrictValue(converted, column.typeName ?? "", name, column.name) : converted;
  }

  /** What a column has when nothing is said about it. */
  defaultOf(offset: number): SqlValue {
    const { defaultExpr } = this.table.columns[offset]!;
    if (!defaultExpr) return null;
    this.env.plan(defaultExpr, () => {
      assertSchemaFunctionsSafe(defaultExpr);
      return defaultExpr;
    });
    this.plain ??= this.env.createEvalContext();
    return this.store(offset, evalExpr(defaultExpr, this.plain));
  }

  /** `row` with its generated columns, as triggers see it. */
  seen(row: Row): Row {
    const offsets = [...this.rules.stored, ...this.table.virtualColumns];
    return offsets.length === 0 ? row : { ...row, values: generateValues(this.table, row, offsets, this.env) };
  }

  /**
   * Whether a row keeps to what the schema says about each row by itself. This fills in what the
   * row leaves to the schema: its generated columns, and with REPLACE a default for NULL.
   */
  admit(row: Row, policy: Policy | null): boolean {
    const { env, table, rules } = this;
    const { values } = row;
    for (const offset of rules.notNull) {
      if (values[offset] === null && policy === "replace") values[offset] = this.defaultOf(offset);
      if (values[offset] === null) return this.violated(this.isNull(offset), policy);
    }
    if (rules.stored.length > 0) {
      const generated = generateValues(table, row, rules.stored, env);
      for (const offset of rules.stored) values[offset] = this.store(offset, generated[offset]!);
    }
    const context = contextOf(table, row, env);
    for (const offset of rules.generatedNotNull)
      if (context().at!(offset) === null) return this.violated(this.isNull(offset), policy);
    for (const { expr, name } of rules.checks) {
      if (isTruthySql(evalExpr(expr, context())) !== false) continue;
      const error = new SqliteError(`CHECK constraint failed: ${name}`, "constraint_check", "SQLITE_CONSTRAINT_CHECK");
      return this.violated(error, policy);
    }
    return true;
  }

  private isNull(offset: number): SqliteError {
    const { name, columns } = this.table;
    const message = `NOT NULL constraint failed: ${name}.${columns[offset]!.name}`;
    return new SqliteError(message, "constraint_notnull", "SQLITE_CONSTRAINT_NOTNULL");
  }

  /** A row breaks a constraint. IGNORE leaves it out, and everything else ends the statement. */
  private violated(error: SqliteError, policy: Policy | null): false {
    if (policy === "ignore") return false;
    this.env.journal!.policy = policy === "fail" || policy === "rollback" ? policy : "abort";
    throw error;
  }

  /** The row that has the unique key that `row` would have too, if it is not the one with the rowid `except`. */
  holder({ index }: UniqueKey, row: Row, except?: Rowid): Row | undefined {
    const { env, db, table } = this;
    if (!index) return row.rowid === except ? undefined : table.get(row.rowid);
    const key = index.keyOf(row, contextOf(table, row, env));
    const rowids = key ? db.indexes.get(index.key)!.store.lookup(key) : [];
    const other = rowids.find((rowid) => rowid !== except);
    return other === undefined ? undefined : table.get(other);
  }

  /** Two rows would have the same unique key. Returns whether to go on, now that the other one is gone. */
  resolve({ index, columns, primary }: UniqueKey, other: Row, policy: Policy | null): boolean {
    if (policy !== "replace") {
      const code = primary ? "PRIMARYKEY" : index ? "UNIQUE" : "ROWID";
      return this.violated(notUnique(this.table, columns, index?.name ?? "", `SQLITE_CONSTRAINT_${code}`), policy);
    }
    // SQLite fires the triggers of a row that is replaced only where triggers may fire each other.
    if (this.env.state.recursiveTriggers) this.delete(other, policy);
    else this.remove(other);
    return true;
  }

  /** Add a row that has been admitted and conflicts with none. */
  add(row: Row, policy: Policy | null, written: Written): void {
    const { env, table, rules } = this;
    this.write(null, row);
    if (!table.withoutRowid) env.state.lastInsertRowid = row.rowid;
    this.follow(null, row);
    written(row);
    const triggers = rules.triggers.on("INSERT");
    if (triggers.has("AFTER")) triggers.fire("AFTER", null, this.complete(row), policy);
  }

  /** Take a row away without firing its triggers. */
  remove(row: Row): void {
    this.write(row, null);
    this.follow(row, null);
  }

  /** Change a row. Returns false when it stays as it is because of a trigger or a conflict. */
  update(row: Row, changes: Changes, policy: Policy | null, written?: Written): boolean {
    const { table, rules } = this;
    const triggers = rules.triggers.on("UPDATE");
    let before: Row | undefined = row;
    let after = this.changed(row, changes);
    if (triggers.has("BEFORE", changes)) {
      if (!triggers.fire("BEFORE", this.complete(row), this.seen(after), policy, changes)) return false;
      // The triggers may have deleted the row, or changed columns that this leaves alone.
      before = table.get(row.rowid);
      if (!before) return false;
      after = this.changed(before, changes);
    }
    if (!this.admit(after, policy)) return false;
    for (const key of rules.keys) {
      if (keepsKey(key.index, before, after)) continue;
      const other = this.holder(key, after, before.rowid);
      if (other && !this.resolve(key, other, policy)) return false;
    }
    // The row may have gone with one that was replaced.
    before = table.get(before.rowid);
    if (!before) return false;
    this.write(before, after);
    this.follow(before, after);
    written?.(after);
    if (triggers.has("AFTER", changes))
      triggers.fire("AFTER", this.complete(row), this.complete(after), policy, changes);
    return true;
  }

  private changed({ rowid, values }: Row, changes: Changes): Row {
    const { alias } = this.rules;
    const after = { rowid, values: values.slice() };
    for (const [offset, value] of changes) {
      if (offset !== ROWID && offset !== alias) after.values[offset] = value;
      else {
        const rowid = rowidOf(value);
        if (rowid === null) throw mismatch();
        after.rowid = rowid;
        if (alias !== null) after.values[alias] = rowid;
      }
    }
    return after;
  }

  /** Delete a row. Returns false when a trigger kept it. */
  delete(row: Row, policy: Policy | null, written?: Written): boolean {
    const triggers = this.rules.triggers.on("DELETE");
    let current: Row | undefined = row;
    if (triggers.has("BEFORE")) {
      if (!triggers.fire("BEFORE", this.complete(row), null, policy)) return false;
      current = this.current(row);
      if (!current) return false;
    }
    this.remove(current);
    written?.(row);
    if (triggers.has("AFTER")) triggers.fire("AFTER", this.complete(row), null, policy);
    return true;
  }

  /** Delete all rows at once and return how many there were, or null when something has to be done for each. */
  clear(): number | null {
    const { env, db, table, rules } = this;
    const triggers = rules.triggers.on("DELETE");
    if (triggers.has("BEFORE") || triggers.has("AFTER") || (env.state.foreignKeysEnabled && rules.isReferenced))
      return null;
    const count = table.rowCount();
    const restore = table.clear();
    if (!restore) return null;
    const restores = rules.indexes.map(({ key }) => db.ensureWritableIndexForDml(db.indexes.get(key)!).store.clear());
    env.journal!.wrote(() => {
      restore();
      for (const restoreIndex of restores) restoreIndex();
    });
    return count;
  }

  /** Put `after` in the place of `before`, either of which may be missing, so that it can be taken back. */
  write(before: Row | null, after: Row | null): void {
    const { nextRowid } = this.table;
    this.put(before, after);
    this.env.journal!.wrote(() => {
      this.put(after, before);
      this.table.nextRowid = nextRowid;
    });
  }

  private put(before: Row | null, after: Row | null): void {
    const { env, db, table, rules } = this;
    table.replace(before, after);
    if (rules.indexes.length === 0) return;
    const old = before && contextOf(table, before, env);
    const now = after && contextOf(table, after, env);
    for (const index of rules.indexes) {
      if (before && after && keepsKey(index, before, after)) continue;
      const from = before && index.keyOf(before, old!);
      const to = after && index.keyOf(after, now!);
      const { store } = db.ensureWritableIndexForDml(db.indexes.get(index.key)!);
      if (from) store.remove(from, before.rowid);
      if (to) store.insert(to, after.rowid, false);
    }
  }

  /**
   * Keep the foreign keys right after a row was written: the rows it names have to be there when the
   * statement is done, and those that named the row it was before follow it or keep it from changing.
   */
  private follow(before: Row | null, after: Row | null): void {
    const { env, db, name, table, rules } = this;
    if (!env.state.foreignKeysEnabled) return;
    const { own, others } = rules.foreignKeys(table, db, env);
    if (after)
      for (const key of own) {
        const values = key.valuesOf(after);
        if ((before && same(values, key.valuesOf(before))) || key.isMet(values, db)) continue;
        this.later(key, (db) => {
          const row = db.tables.get(name.toLowerCase())?.get(after.rowid);
          return !row || !same(values, key.valuesOf(row)) || key.isMet(values, db);
        });
      }
    if (before) for (const key of others) this.followParent(key, before, after);
  }

  private followParent(key: ForeignKey, before: Row, after: Row | null): void {
    const { env, db } = this;
    const { constraint, columns, child } = key;
    const values = key.valuesNaming(before);
    if (after && same(values, key.valuesNaming(after))) return;
    const children = key.childrenWith(values, db);
    if (children.length === 0) return;
    const action = (after ? constraint.onUpdate : constraint.onDelete) ?? "NO ACTION";
    if (action === "RESTRICT") throw foreignKeyFailed();
    // The default may be what the children had, so that they still name the row.
    let left = action === "NO ACTION" || action === "SET DEFAULT";
    if (action !== "NO ACTION")
      env.nested(() => {
        const writer = new Writer(env, db, child);
        const renamed = after && key.valuesNaming(after);
        for (const { rowid, values: known } of children) {
          const row = writer.table.get(rowid);
          // What was done for another one may have changed it already.
          if (!row || !same(key.valuesOf({ rowid, values: known }), key.valuesOf(row))) continue;
          const value = (index: number): SqlValue => {
            if (action === "CASCADE") return writer.store(columns[index]!, renamed![index]!);
            return action === "SET DEFAULT" ? writer.defaultOf(columns[index]!) : null;
          };
          const done =
            action === "CASCADE" && !after
              ? writer.delete(row, "abort")
              : writer.update(row, new Map(columns.map((offset, index) => [offset, value(index)])), "abort");
          if (done) env.state.totalChanges++;
          else left = true;
        }
      });
    if (left) this.later(key, (db) => key.childrenWith(values, db).length === 0 || key.isMet(values, db));
  }

  /** Check a foreign key once it has to hold: at the end of the statement, or of the transaction if it is deferred. */
  private later({ constraint }: ForeignKey, holds: (db: DatabaseState) => boolean): void {
    const { journal, transactions } = this.env;
    const check = (db: DatabaseState): void => {
      if (!holds(db)) throw foreignKeyFailed();
    };
    if (constraint.initiallyDeferred && transactions.inTransaction) transactions.later(this.db, check);
    else journal!.later(() => check(this.db));
  }
}

/** Whether a row that changes keeps its key in an index, or its rowid for null. */
const keepsKey = (index: IndexRule | null, before: Row, after: Row): boolean =>
  before.rowid === after.rowid &&
  (!index || (index.reads?.every((offset) => before.values[offset] === after.values[offset]) ?? false));

const same = (left: readonly SqlValue[], right: readonly SqlValue[]): boolean =>
  left.every((value, index) => value === right[index] || compareSql(value, right[index]!) === 0);
