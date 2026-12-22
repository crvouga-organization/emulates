import type { SelectStmt } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import { parse } from "../parser/index.ts";
import { type Row, type Rowid, rowidOf } from "../storage/row.ts";
import { RowShape } from "../storage/row-shape.ts";
import type { SqlValue } from "../types/value.ts";
import { FullTextRow } from "../vtable/fts/full-text-row.ts";
import type { FtsMatch } from "../vtable/fts/match.ts";
import type { FtsTable } from "../vtable/fts/table.ts";
import type { ExecutionEnv } from "./env.ts";
import { StoredRow } from "./rows.ts";

/** What MATCH finds in a full-text table. */
export type Match = FtsMatch;

/** A row whose values are worked out when they are first read. */
class LateRow implements Row {
  private known: SqlValue[] | undefined;

  constructor(
    readonly rowid: Rowid,
    private readonly read: () => SqlValue[],
  ) {}

  get values(): SqlValue[] {
    this.known ??= this.read();
    return this.known;
  }
}

/** The rows of a full-text table while a query reads them. */
export class FullTextRows {
  private readonly content: Content | null;

  constructor(
    private readonly table: FtsTable,
    schema: string,
    env: ExecutionEnv,
  ) {
    this.content = table.options.content === "external" ? new Content(table, schema, env) : null;
  }

  get size(): number {
    return this.content ? this.content.rows.length : this.table.size;
  }

  get(rowid: Rowid, match: Match | null, weights = this.table.rank): Row | undefined {
    if (match) return match.has(rowid) ? this.found(rowid, match, weights) : undefined;
    const row = this.content ? this.content.get(rowid) : this.table.get(rowid);
    return row && this.shown(row, null, weights);
  }

  *scan(
    match: Match | null = null,
    descending = this.table.options.descending,
    weights = this.table.rank,
  ): Generator<Row> {
    const all = match || !this.content ? null : this.content.rows;
    const rowids = match ? match.rowids : all ? [] : this.table.rowids();
    const { length } = all ?? rowids;
    for (let count = 0; count < length; count++) {
      const at = descending ? length - 1 - count : count;
      yield all ? this.shown(all[at]!, null, weights) : this.found(rowids[at]!, match, weights);
    }
  }

  /** The row with a rowid that the index has. */
  private found(rowid: Rowid, match: Match | null, weights: readonly number[]): Row {
    const { content, table } = this;
    const row = content ? new LateRow(rowid, () => content.valuesOf(rowid)) : table.get(rowid)!;
    return this.shown(row, match, weights);
  }

  private shown(row: Row, match: Match | null, weights: readonly number[]): Row {
    const { rowid } = row;
    // After the columns of FTS3 and FTS4 come the one that stands for the table and `docid`.
    const own = this.table.kind === "fts5" ? row : new LateRow(rowid, () => [...row.values, null, rowid]);
    return new FullTextRow(this.table, own, match, weights);
  }
}

export const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The row that a query for one row of the content looks for. */
const WANTED = new RowShape([{ table: "wanted", name: "id", affinity: "INTEGER" }]);

/** The table or view that has the texts of a full-text table, which itself has only the words then. */
export class Content {
  private readonly one: SelectStmt;
  private readonly every: SelectStmt;
  private known: Row[] | undefined;

  constructor(
    private readonly table: FtsTable,
    private readonly schema: string,
    private readonly env: ExecutionEnv,
  ) {
    const { options, columns } = table;
    const { one, every } = env.plan(options, () => {
      const id = `T.${quoted(options.contentRowid)}`;
      const values = [id, ...columns.map((name) => `T.${quoted(name)}`)].join(", ");
      const from = `SELECT ${values} FROM ${quoted(schema)}.${quoted(options.contentTable!)} AS T`;
      const [one, every] = parse(`${from} WHERE ${id} = wanted.id; ${from} ORDER BY ${id}`) as SelectStmt[];
      return { one: one!, every: every! };
    });
    this.one = one;
    this.every = every;
  }

  /** All rows, in the order of their rowids. */
  get rows(): readonly Row[] {
    this.known ??= this.env.alone(() => this.env.selects.run(this.every, this.env)).rows.map(rowOf);
    return this.known;
  }

  get(rowid: Rowid): Row | undefined {
    const { env } = this;
    const [values] = env.alone(() => {
      const wanted = env.createCursor(WANTED, undefined, new StoredRow(WANTED, { rowid, values: [rowid] }));
      return env.selects.run(this.one, env, wanted, 1).rows;
    });
    return values && rowOf(values);
  }

  /** The values of a row that the index has. It may be that nothing has them any more. */
  valuesOf(rowid: Rowid): SqlValue[] {
    const row = this.get(rowid);
    if (row) return row.values;
    const { kind, columns, options } = this.table;
    if (kind !== "fts5") return columns.map(() => null);
    throw new SqliteError(
      `fts5: missing row ${rowid} from content table '${this.schema}'.'${options.contentTable}'`,
      "other",
      "SQLITE_CORRUPT_VTAB",
    );
  }
}

const rowOf = ([id, ...values]: readonly SqlValue[]): Row => ({ rowid: rowidOf(id!) ?? 0, values });
