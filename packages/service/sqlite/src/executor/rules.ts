import type { Expr, IndexedColumn } from "../ast/nodes.ts";
import { type KeyReader, keyColumns, keyReader } from "../indexes/keys.ts";
import type { DatabaseState } from "../storage/database-state.ts";
import type { Table } from "../storage/table.ts";
import type { ExecutionEnv } from "./env.ts";
import { ForeignKey, type ForeignKeyConstraint, foreignKeysOf } from "./foreign-keys.ts";
import { Names } from "./names.ts";
import { Triggers } from "./triggers.ts";

/** An index, as whoever writes a row sees it. */
export interface IndexRule {
  /** What the schema has it under. */
  readonly key: string;
  readonly name: string;
  readonly unique: boolean;
  readonly columns: readonly IndexedColumn[];
  readonly where: Expr | null;
  readonly keyOf: KeyReader;
  /** The columns that alone decide the key of a row, or null when expressions take part in it. */
  readonly reads: readonly number[] | null;
}

/** What no two rows of a table may both have: a rowid, or the key of a unique index. */
export interface UniqueKey {
  /** null for the rowid. */
  readonly index: IndexRule | null;
  /** The columns that ON CONFLICT names it by. */
  readonly columns: readonly IndexedColumn[];
  readonly primary: boolean;
}

/** What the schema asks of the rows of a table, worked out once for all of those that a statement writes. */
export class Rules {
  /** The place of the column that is another name for the rowid. */
  readonly alias: number | null;
  /** The columns that may not be NULL. */
  readonly notNull: readonly number[];
  readonly generatedNotNull: readonly number[];
  readonly checks: readonly { expr: Expr; name: string }[];
  /** The generated columns, and those of them that are STORED. */
  readonly generated: ReadonlySet<number>;
  readonly stored: readonly number[];
  readonly indexes: readonly IndexRule[];
  /** In the order that SQLite looks at them: the rowid, and then the newest index first. */
  readonly keys: readonly UniqueKey[];
  readonly triggers: Triggers;
  private readonly own: readonly ForeignKeyConstraint[];
  private readonly others: readonly { child: string; constraint: ForeignKeyConstraint }[];
  private links: { own: ForeignKey[]; others: ForeignKey[] } | null = null;

  static of(table: Table, db: DatabaseState, env: ExecutionEnv): Rules {
    // All copies of a table that writes make have the same list of columns.
    return env.plan(table.columns, () => env.alone(() => new Rules(table, db, env)));
  }

  private constructor(table: Table, db: DatabaseState, env: ExecutionEnv) {
    const { columns, constraints, strict, withoutRowid } = table;
    const shape = table.shape(table.name);
    const alias = table.integerPkColumn();
    this.alias = alias ? columns.indexOf(alias) : null;
    const notNull = columns.flatMap((column, offset) =>
      offset !== this.alias && (column.notNull || (column.primaryKey && (strict || withoutRowid))) ? [offset] : [],
    );
    this.notNull = notNull.filter((offset) => !columns[offset]!.generated);
    this.generatedNotNull = notNull.filter((offset) => columns[offset]!.generated);
    const names = new Names(env, env.createCursor(shape));
    this.checks = constraints.flatMap((constraint) =>
      constraint.type === "check"
        ? [{ expr: names.bind(constraint.expr), name: constraint.name ?? constraint.expr.sourceSql ?? table.name }]
        : [],
    );
    this.generated = new Set(columns.flatMap(({ generated }, offset) => (generated ? [offset] : [])));
    this.stored = [...this.generated].filter((offset) => columns[offset]!.generated!.stored);
    this.indexes = table.indexes.flatMap((name) => {
      const key = name.toLowerCase();
      const index = db.indexes.get(key);
      if (!index) return [];
      const { unique, columns, where } = index;
      return [
        {
          key,
          name: index.name,
          unique,
          columns,
          where,
          keyOf: keyReader(index, table),
          reads: keyColumns(index, table),
        },
      ];
    });
    const primary = new Set(table.primaryKey.map((column) => column.name.toLowerCase()));
    const keys = this.indexes.flatMap((index): UniqueKey[] => {
      const { unique, columns } = index;
      const isPrimary =
        index.name.startsWith("sqlite_autoindex_") &&
        columns.length === primary.size &&
        columns.every((column) => primary.has(column.name.toLowerCase()));
      return unique ? [{ index, columns, primary: isPrimary }] : [];
    });
    if (!withoutRowid)
      keys.push({
        index: null,
        columns: [{ name: alias?.name ?? "rowid", collate: alias?.collate ?? null, order: null }],
        primary: alias !== undefined,
      });
    this.keys = keys.reverse();
    this.triggers = new Triggers(db, table.name, shape, env);
    this.own = foreignKeysOf(table);
    this.others = [...db.tables.values()].flatMap((child) =>
      foreignKeysOf(child).flatMap((constraint) =>
        constraint.refTable.toLowerCase() === table.name.toLowerCase() ? [{ child: child.name, constraint }] : [],
      ),
    );
  }

  /** Whether another table, or the table itself, names its rows. */
  get isReferenced(): boolean {
    return this.others.length > 0;
  }

  /** The foreign keys of the table, and those that name its rows. They are looked into only where they are enforced. */
  foreignKeys(table: Table, db: DatabaseState, env: ExecutionEnv): { own: ForeignKey[]; others: ForeignKey[] } {
    this.links ??= {
      own: this.own.map((constraint) => new ForeignKey(constraint, table.name, db, env)),
      others: this.others.map(({ child, constraint }) => new ForeignKey(constraint, child, db, env)),
    };
    return this.links;
  }
}
