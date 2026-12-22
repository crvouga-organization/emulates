import type { Expr, TableConstraint } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { ColumnTraits, EvalContext } from "../expressions/context.ts";
import { evalExpr } from "../expressions/eval.ts";
import { layoutsOf, TableAccess } from "../planner/access.ts";
import type { DatabaseState } from "../storage/database-state.ts";
import type { Row } from "../storage/row.ts";
import { isRowidName, ROWID } from "../storage/row-shape.ts";
import type { Table } from "../storage/table.ts";
import type { SqlValue } from "../types/value.ts";
import type { ExecutionEnv } from "./env.ts";

export type ForeignKeyConstraint = Extract<TableConstraint, { type: "foreign_key" }>;

/** A foreign key: the rows of a child table name rows of a parent table by the values in some columns. */
export class ForeignKey {
  /** The columns of the child by their place in a row. */
  readonly columns: readonly number[];
  private known: Link | null = null;

  constructor(
    readonly constraint: ForeignKeyConstraint,
    readonly child: string,
    private readonly db: DatabaseState,
    private readonly env: ExecutionEnv,
  ) {
    const table = db.getTable(child);
    this.columns = constraint.columns.map((name) => placeOf(table, name) ?? this.mismatch());
  }

  /** Fails when the parent table is missing or has no such columns. */
  check(): void {
    void this.link;
  }

  private get link(): Link {
    if (this.known) return this.known;
    const { constraint } = this;
    const db = this.db;
    const env = this.env;
    const table = db.getTable(this.child);
    const parent = db.tables.get(constraint.refTable.toLowerCase());
    if (!parent) {
      const attached = [...env.state.attached].find(([, { state }]) => state === db);
      const schema = attached?.[0] ?? db.schemaOf(this.child, null);
      throw new SqliteError(`no such table: ${schema}.${constraint.refTable}`, "no_such_table");
    }
    const names =
      constraint.refColumns ?? parent.columns.filter((column) => column.primaryKey).map((column) => column.name);
    if (names.length !== constraint.columns.length) this.mismatch();
    const named = names.map((name) => placeOf(parent, name) ?? this.mismatch());
    // The columns of the parent decide how the two compare.
    const { cells } = parent.shape(parent.name);
    const traits = named.map((place) => cells[place === ROWID ? parent.columns.length : place]!);
    this.known = {
      named,
      parents: new Finder({ table: parent, db }, named, null, env),
      children: new Finder({ table, db }, this.columns, traits, env),
    };
    return this.known;
  }

  private mismatch(): never {
    const message = `foreign key mismatch - "${this.child}" referencing "${this.constraint.refTable}"`;
    throw new SqliteError(message, "other");
  }

  /** What a row of the child has in its columns. */
  valuesOf(child: Row): SqlValue[] {
    return valuesAt(child, this.columns);
  }

  /** What the rows of the child have that name this row of the parent. */
  valuesNaming(parent: Row): SqlValue[] {
    return valuesAt(parent, this.link.named);
  }

  /** Whether the row that these values name is there. With a NULL among them they name none. */
  isMet(values: readonly SqlValue[], db: DatabaseState): boolean {
    const { parents } = this.link;
    return values.includes(null) || find(parents, values, this.constraint.refTable, db).length > 0;
  }

  /** The rows of the child that have these values. */
  childrenWith(values: readonly SqlValue[], db: DatabaseState): Row[] {
    return values.includes(null) ? [] : find(this.link.children, values, this.child, db);
  }
}

/** The two tables of a foreign key. */
interface Link {
  /** The columns of the parent that those of the child name. */
  named: readonly number[];
  parents: Finder;
  children: Finder;
}

/** A table that was dropped since has no rows. */
function find(finder: Finder, values: readonly SqlValue[], name: string, db: DatabaseState): Row[] {
  const table = db.tables.get(name.toLowerCase());
  return table ? finder.find(values, table, db) : [];
}

export const foreignKeyFailed = (): SqliteError =>
  new SqliteError("FOREIGN KEY constraint failed", "constraint_foreign", "SQLITE_CONSTRAINT_FOREIGNKEY");

export const foreignKeysOf = (table: Table): ForeignKeyConstraint[] =>
  table.constraints.filter((constraint) => constraint.type === "foreign_key");

const valuesAt = (row: Row, places: readonly number[]): SqlValue[] =>
  places.map((place) => (place === ROWID ? row.rowid : (row.values[place] ?? null)));

function placeOf(table: Table, name: string): number | undefined {
  const key = name.toLowerCase();
  return table.columnOffset(key) ?? (isRowidName(key) && !table.withoutRowid ? ROWID : undefined);
}

/** Finds rows of a table by the values in some columns, with whatever index there is for them. */
class Finder {
  private readonly terms: readonly Expr[];
  private readonly access: TableAccess;
  private readonly ctx: EvalContext;
  private row: Row | null = null;
  private values: readonly SqlValue[] = [];

  constructor(
    source: { table: Table; db: DatabaseState },
    places: readonly number[],
    /** How the values compare, when it is for them to decide that. */
    traits: readonly ColumnTraits[] | null,
    env: ExecutionEnv,
  ) {
    const { cells, rowidAt } = source.table.shape(source.table.name);
    // The values that are looked for have the positions after those of the row.
    const own = cells.length;
    const at = (position: number): Expr => ({ type: "column", table: null, name: "", position });
    this.terms = places.map((place, index) => {
      const column = at(place === ROWID ? rowidAt : place);
      const value = at(own + index);
      return { type: "binary", op: "=", left: traits ? value : column, right: traits ? column : value };
    });
    this.access = new TableAccess(source.table, layoutsOf(source, env), this.terms, {
      subject: (expr) => {
        if (expr.type !== "column" || expr.position! >= own) return null;
        return expr.position === rowidAt ? ROWID : expr.position!;
      },
      known: (expr) => expr.type === "column" && expr.position! >= own,
    });
    this.ctx = {
      at: (position) => {
        if (position >= own) return this.values[position - own]!;
        return position === rowidAt ? this.row!.rowid : (this.row!.values[position] ?? null);
      },
      describeAt: (position) => (position >= own ? (traits?.[position - own] ?? {}) : cells[position]),
      resolveColumn: () => null,
      getParameter: () => null,
      plan: (node, make) => env.plan(node, make),
    };
  }

  find(values: readonly SqlValue[], table: Table, db: DatabaseState): Row[] {
    this.values = values;
    const { rows, applied } = this.access.find({ table, db }, this.ctx);
    const rest = this.terms.filter((term) => !applied.includes(term));
    const found: Row[] = [];
    for (const row of rows) {
      this.row = row;
      if (rest.every((term) => evalExpr(term, this.ctx) === 1)) found.push(row);
    }
    this.row = null;
    return found;
  }
}
