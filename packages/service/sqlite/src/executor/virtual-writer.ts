import { SqliteError } from "../errors/index.ts";
import type { AnyVirtualTable } from "../storage/database-state.ts";
import type { Row } from "../storage/row.ts";
import { ROWID, type RowShape } from "../storage/row-shape.ts";
import { type SqlValue, unwrapSqlValue } from "../types/value.ts";
import { FtsTable } from "../vtable/fts/table.ts";
import type { ExecutionEnv } from "./env.ts";
import { Content } from "./full-text-rows.ts";
import type { Policy } from "./journal.ts";
import type { Written } from "./target.ts";
import type { Changes } from "./triggers.ts";
import { isStored, type StoredTable, virtualShape } from "./virtual-source.ts";

/** Writes rows of a full-text, R*Tree or Geopoly table. */
export class VirtualWriter {
  readonly name: string;
  readonly shape: RowShape;
  readonly generated: ReadonlySet<number> = new Set();
  private readonly table: StoredTable;

  constructor(
    table: AnyVirtualTable,
    private readonly schema: string,
    private readonly env: ExecutionEnv,
  ) {
    if (!isStored(table)) throw new SqliteError(`table ${table.name} may not be modified`, "misuse");
    this.table = table;
    this.name = table.name;
    this.shape = virtualShape(table, table.name);
  }

  store(_place: number, value: SqlValue): SqlValue {
    return unwrapSqlValue(value);
  }

  current(row: Row): Row {
    return row;
  }

  complete(row: Row): Row {
    return row;
  }

  insert(
    given: ReadonlyMap<number, number>,
    source: readonly SqlValue[],
    policy: Policy | null,
    written: Written,
  ): void {
    const { table, env, shape } = this;
    const changes = new Map<number, SqlValue>();
    for (const [place, index] of given) changes.set(place, unwrapSqlValue(source[index]!));
    const value = this.rowidIn(changes, true) ?? null;
    const wanted = value === null ? null : table.rowidOf(value);
    // SQLite asks the table for nothing here, so what it made of the values does not show.
    const row = { rowid: wanted ?? -1, values: shape.cells.map((_, place) => changes.get(place) ?? null) };
    // A full-text table takes its commands in the hidden column of its own name.
    const command = table instanceof FtsTable ? (changes.get(table.columns.length) ?? null) : null;
    if (table instanceof FtsTable && command !== null) {
      const argument = changes.get(table.columns.length + 1) ?? null;
      env.journal!.wrote(table.command(command, argument, wanted, () => new Content(table, this.schema, env).rows));
      env.state.lastInsertRowid = 0;
      written(row);
      return;
    }
    const rowid = wanted ?? table.next;
    const undo = table.keep(rowid);
    if (!this.unlessTaken(policy, () => table.insert(changes, rowid, policy === "replace"))) return;
    env.journal!.wrote(undo);
    env.state.lastInsertRowid = rowid;
    written(row);
  }

  update(row: Row, changes: Changes, policy: Policy | null, written: Written): void {
    const { table, env } = this;
    const value = this.rowidIn(changes, false);
    const rowid = value === undefined ? row.rowid : table.rowidOf(value, row);
    const undo = [...new Set([row.rowid, rowid])].map((item) => table.keep(item));
    if (!this.unlessTaken(policy, () => table.update(row, changes, rowid, policy === "replace"))) return;
    env.journal!.wrote(() => {
      for (const restore of undo) restore();
    });
    written(row);
  }

  delete(row: Row, _policy: Policy | null, written: Written): void {
    this.env.journal!.wrote(this.table.keep(row.rowid));
    this.table.delete(row.rowid);
    written(row);
  }

  /**
   * The rowid that a statement gives. A table with a column for it does not listen to its other names,
   * except that new rows of FTS3 and FTS4 may have it by any.
   */
  private rowidIn(changes: Changes, isNew: boolean): SqlValue | undefined {
    const { rowidColumn, kind } = this.table;
    if (rowidColumn === null) return changes.get(ROWID);
    const named = changes.get(rowidColumn);
    if (!isNew || kind === "rtree") return named;
    const rowid = changes.get(ROWID) ?? null;
    if (named != null && rowid !== null) throw new SqliteError("SQL logic error", "other");
    return named ?? rowid;
  }

  /** Returns false when OR IGNORE lets go of a row that the table does not take. */
  private unlessTaken(policy: Policy | null, write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error) {
      const refused = error instanceof SqliteError && error.code.startsWith("SQLITE_CONSTRAINT");
      if (policy === "ignore" && refused) return false;
      throw error;
    }
  }
}
