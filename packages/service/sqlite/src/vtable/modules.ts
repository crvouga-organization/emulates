import { SqliteError } from "../errors/index.ts";
import type { Given, Row, Rowid } from "../storage/row.ts";
import { RowStore } from "../storage/row-store.ts";
import { dequoted, wordsIn } from "./arguments.ts";
import type { VocabularyType } from "./fts/vocabulary.ts";
import {
  type Affinity,
  asSqlReal,
  coerceToNumberPrefix,
  integerResult,
  integerValueSql,
  type SqlValue,
} from "../types/value.ts";

const I32_MAX = 2 ** 31 - 1;

const float = new Float32Array(1);
const bits = new Int32Array(float.buffer);

/** The 32-bit number next to `value` that is not greater, or not less. */
function toFloat32(value: number, direction: "down" | "up"): number {
  const near = Math.fround(value);
  if (direction === "down" ? near <= value : near >= value) return near;
  float[0] = near;
  // Among numbers with the same sign, the next one further from zero has the next bits.
  bits[0]! += value < 0 === (direction === "down") ? 1 : -1;
  return float[0];
}

/** Boxes by their number, for the rtree and rtree_i32 modules. Queries look at each of them. */
export class RTreeVirtualTable {
  readonly kind = "rtree" as const;
  readonly rowidColumn = 0;

  private constructor(
    readonly name: string,
    readonly columns: readonly string[],
    /** How many of the columns are the number of a box and its coordinates. The others may have any value. */
    readonly boxed: number,
    /** Of the coordinates. Those of rtree_i32 are integers. */
    readonly affinity: Extract<Affinity, "REAL" | "INTEGER">,
    readonly originalSql: string | null,
    private readonly rows = new RowStore(),
  ) {}

  static create(
    name: string,
    args: readonly string[],
    affinity: Extract<Affinity, "REAL" | "INTEGER">,
    originalSql: string | null,
  ): RTreeVirtualTable {
    const refused = (message: string): SqliteError => new SqliteError(message, "other");
    const columns = args.map((argument) => wordsIn(argument)[0] ?? "");
    const others = args.findIndex((argument) => argument.startsWith("+"));
    const boxed = others < 0 ? args.length : others;
    if (args.slice(boxed).some((argument) => !argument.startsWith("+")))
      throw refused("Auxiliary rtree columns must be last");
    if (boxed < 3) throw refused("Too few columns for an rtree table");
    if (boxed > 11) throw refused("Too many columns for an rtree table");
    if (boxed % 2 === 0) throw refused("Wrong number of columns for an rtree table");
    const names = columns.map((column) => column.toLowerCase());
    const twice = columns.find((_, index) => names.indexOf(names[index]!) < index);
    if (twice !== undefined) throw refused(`duplicate column name: ${twice}`);
    return new RTreeVirtualTable(name, columns, boxed, affinity, originalSql);
  }

  get size(): number {
    return this.rows.size;
  }

  /** The rowid of a row that asks for none. */
  get next(): Rowid {
    return this.rows.next;
  }

  get(rowid: Rowid): Row | undefined {
    return this.rows.get(rowid);
  }

  scan(): Iterable<Row> {
    return this.rows.values();
  }

  insert(given: Given, rowid: Rowid, replace: boolean): void {
    this.put(rowid, given, null, replace);
  }

  update(row: Row, given: Given, rowid: Rowid, replace: boolean): void {
    this.put(rowid, given, row, replace);
  }

  delete(rowid: Rowid): void {
    this.rows.delete(rowid);
  }

  /** What puts the row with this rowid back to what it is now. */
  keep(rowid: Rowid): () => void {
    return this.rows.keep(rowid);
  }

  clone(): RTreeVirtualTable {
    const { name, columns, boxed, affinity, originalSql, rows } = this;
    return new RTreeVirtualTable(name, columns, boxed, affinity, originalSql, rows.fork());
  }

  /** The rowid that a value of the first column gives a new row, or `row`. NULL stands for the next one. */
  rowidOf(value: SqlValue, row?: Row): Rowid {
    if (value !== null) return integerResult(integerValueSql(value));
    return row ? this.rows.nextWithout(row.rowid) : this.next;
  }

  /** Write a row, in the place of `row` if there is one. */
  private put(rowid: Rowid, given: Given, row: Row | null, replace: boolean): void {
    const { name, columns, boxed, rows } = this;
    const valueAt = (column: number): SqlValue =>
      given.get(column) ?? (given.has(column) ? null : (row?.values[column] ?? null));
    const values: SqlValue[] = [rowid];
    for (let column = 1; column < boxed; column += 2) {
      const [least, greatest] = [this.coordinate(valueAt(column), "down"), this.coordinate(valueAt(column + 1), "up")];
      if (least > greatest)
        throw new SqliteError(
          `rtree constraint failed: ${name}.(${columns[column]}<=${columns[column + 1]})`,
          "constraint",
          "SQLITE_CONSTRAINT",
        );
      values.push(...(this.affinity === "REAL" ? [asSqlReal(least), asSqlReal(greatest)] : [least, greatest]));
    }
    for (let column = boxed; column < columns.length; column++) values.push(valueAt(column));
    if (!replace && rowid !== row?.rowid && rows.get(rowid))
      throw new SqliteError(
        `UNIQUE constraint failed: ${name}.${columns[0]}`,
        "constraint_unique",
        "SQLITE_CONSTRAINT",
      );
    if (row) rows.delete(row.rowid);
    // A row that takes the place of another comes after all others.
    rows.delete(rowid);
    rows.set({ rowid, values });
  }

  private coordinate(value: SqlValue, direction: "down" | "up"): number {
    const number = coerceToNumberPrefix(value);
    if (this.affinity === "INTEGER") return Math.max(-I32_MAX - 1, Math.min(I32_MAX, Math.trunc(number)));
    return toFloat32(number, direction);
  }
}

export class DbStatVirtualTable {
  readonly kind = "dbstat" as const;
  readonly name: string;
  readonly columns = [
    "name",
    "path",
    "pageno",
    "pagetype",
    "ncell",
    "payload",
    "unused",
    "mx_payload",
    "pgoffset",
    "pgsize",
  ];
  readonly originalSql: string | null;
  readonly schemaArg: string | null;

  constructor(name: string, schemaArg: string | null = null, originalSql: string | null = null) {
    this.name = name;
    this.schemaArg = schemaArg;
    this.originalSql = originalSql;
  }

  clone(): DbStatVirtualTable {
    return new DbStatVirtualTable(this.name, this.schemaArg, this.originalSql);
  }
}

export class BytecodeVirtualTable {
  readonly kind = "bytecode" as const;
  readonly name: string;
  readonly columns = ["addr", "opcode", "p1", "p2", "p3", "p4", "p5", "comment", "subprog"];
  readonly originalSql: string | null;

  constructor(name: string, originalSql: string | null = null) {
    this.name = name;
    this.originalSql = originalSql;
  }

  clone(): BytecodeVirtualTable {
    return new BytecodeVirtualTable(this.name, this.originalSql);
  }
}

export class TablesUsedVirtualTable {
  readonly kind = "tables_used" as const;
  readonly name: string;
  readonly columns = ["type", "schema", "name"];
  readonly originalSql: string | null;

  constructor(name: string, originalSql: string | null = null) {
    this.name = name;
    this.originalSql = originalSql;
  }

  clone(): TablesUsedVirtualTable {
    return new TablesUsedVirtualTable(this.name, this.originalSql);
  }
}

const VOCABULARY_COLUMNS: Record<VocabularyType, readonly string[]> = {
  row: ["term", "doc", "cnt"],
  col: ["term", "col", "doc", "cnt"],
  instance: ["term", "doc", "col", "offset"],
  aux: ["term", "col", "documents", "occurrences"],
};

/** The fts5vocab module, and fts4aux. */
export class FtsVocabVirtualTable {
  readonly kind = "fts5vocab" as const;
  readonly columns: readonly string[];

  private constructor(
    readonly name: string,
    readonly ftsTable: string,
    readonly vocabType: VocabularyType,
    readonly originalSql: string | null,
  ) {
    this.columns = VOCABULARY_COLUMNS[vocabType];
  }

  static create(
    module: "fts5vocab" | "fts4aux",
    name: string,
    args: readonly string[],
    originalSql: string | null,
  ): FtsVocabVirtualTable {
    const words = args.map(dequoted);
    if (module === "fts4aux") words.push("aux");
    // An argument before those two names a schema.
    if (words.length < 2 || words.length > 3) throw new SqliteError("wrong number of vtable arguments", "other");
    const [table, type] = words.slice(-2) as [string, string];
    const vocabType = type.toLowerCase();
    if (!Object.hasOwn(VOCABULARY_COLUMNS, vocabType) || (vocabType === "aux" && module === "fts5vocab"))
      throw new SqliteError(`fts5vocab: unknown table type: '${type}'`, "other");
    return new FtsVocabVirtualTable(name, table, vocabType as VocabularyType, originalSql);
  }

  clone(): FtsVocabVirtualTable {
    return this;
  }
}
