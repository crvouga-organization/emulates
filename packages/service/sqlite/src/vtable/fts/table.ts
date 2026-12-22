import { SqliteError } from "../../errors/index.ts";
import { type Given, mismatch, type Row, type Rowid, rowidOf } from "../../storage/row.ts";
import { isSqlReal, type SqlValue, textValue } from "../../types/value.ts";
import type { Text } from "./auxiliary.ts";
import { FtsIndex, type FtsRow } from "./fts-index.ts";
import { FtsMatch } from "./match.ts";
import { type FtsDeclaration, type FtsKind, type FtsTableOptions, readFtsOptions } from "./options.ts";
import { type FtsQuery, join, parseFts5Query } from "./query.ts";
import { parseFts3Query } from "./query3.ts";
import { type VocabularyType, vocabulary } from "./vocabulary.ts";

/** The most queries that a table remembers the rows of. */
const MOST_MATCHES = 64;

/** Commands that tell FTS5 how to keep its index on disk, which it is not on here. */
const TUNING = new Set([
  "automerge",
  "crisismerge",
  "deletemerge",
  "hashsize",
  "merge",
  "pgsz",
  "secure-delete",
  "usermerge",
]);

/** The weights in a text such as `bm25(10.0, 5.0)`, which is the one way that there is to rank rows. */
export function weightsIn(ranking: SqlValue): number[] | null {
  const [, list] = /^\s*bm25\s*\(([^()]*)\)\s*$/i.exec(textValue(ranking)) ?? [];
  if (list === undefined) return null;
  const weights =
    list.trim() === "" ? [] : list.split(",").map((weight) => (weight.trim() ? Number(weight) : Number.NaN));
  return weights.some(Number.isNaN) ? null : weights;
}

/** An FTS3, FTS4 or FTS5 table. */
export class FtsTable {
  readonly columns: readonly string[];
  /** The column that is another name for the rowid: `docid`, which only FTS3 and FTS4 have. */
  readonly rowidColumn: number | null;
  private readonly matches = new Map<string, FtsMatch>();

  private constructor(
    readonly name: string,
    readonly kind: FtsKind,
    readonly originalSql: string | null,
    readonly options: FtsTableOptions,
    private index: FtsIndex,
    /** How much each column counts for the hidden column `rank`. */
    public rank: readonly number[],
  ) {
    this.columns = options.columns.map((column) => column.name);
    this.rowidColumn = kind === "fts5" ? null : this.columns.length + 1;
  }

  static create(declaration: FtsDeclaration, originalSql: string | null): FtsTable {
    const { table, kind } = declaration;
    const options = readFtsOptions(declaration);
    return new FtsTable(table, kind, originalSql, options, new FtsIndex(options.columns.length), []);
  }

  /** A copy that changes on its own. It takes as long for a table of any size. */
  clone(): FtsTable {
    const { name, kind, originalSql, options, index, rank } = this;
    return new FtsTable(name, kind, originalSql, options, index.fork(), rank);
  }

  get size(): number {
    return this.index.rows.size;
  }

  get(rowid: Rowid): FtsRow | undefined {
    return this.index.rows.get(rowid);
  }

  /** The rowid of a row that asks for none. */
  get next(): Rowid {
    return this.index.rows.next;
  }

  rowids(): readonly Rowid[] {
    return this.index.rows.rowids();
  }

  /** The rowid that a value gives a new row, or `row`. */
  rowidOf(value: SqlValue, row?: Row): Rowid {
    if (row && this.kind !== "fts5" && value === null) return row.rowid;
    const rowid = row && this.kind === "fts5" && isSqlReal(value) ? null : rowidOf(value);
    if (rowid === null) throw mismatch();
    return rowid;
  }

  /** The rows that have what `text` asks for, in one column or in any, and that `besides` finds too. */
  match(text: string, column: number | null, besides: FtsMatch | null = null): FtsMatch {
    const own = `${column} ${text}`;
    if (besides?.texts.includes(own)) return besides;
    const texts = [...(besides?.texts ?? []), own];
    const key = texts.join("\0");
    let match = this.matches.get(key);
    if (!match) {
      const query = this.parse(text, column);
      match = new FtsMatch(
        this.index,
        besides ? join("and", besides.query, query) : query,
        texts,
        this.kind === "fts5",
      );
      if (this.matches.size >= MOST_MATCHES) this.matches.clear();
      this.matches.set(key, match);
    }
    return match;
  }

  /** A value of a row and the words in it, or null for NULL. */
  read(value: SqlValue): Text | null {
    if (value === null) return null;
    const text = textValue(value);
    return { text, tokens: this.options.tokenize(text) };
  }

  insert(given: Given, rowid: Rowid, replace: boolean): void {
    this.assertFree(rowid, replace);
    this.put(this.indexed({ rowid, values: this.columns.map((_, column) => given.get(column) ?? null) }));
  }

  update(row: Row, given: Given, rowid: Rowid, replace: boolean): void {
    const moved = rowid !== row.rowid;
    this.assertUpdates(given, moved);
    if (moved) this.assertFree(rowid, replace);
    const values = this.columns.map((_, column) => (given.has(column) ? given.get(column)! : row.values[column]!));
    // The words of a text that stays are known, unless the text is in another table, where it may have changed.
    const before = this.options.content === "external" ? undefined : this.get(row.rowid);
    const written = this.indexed({ rowid, values }, (column) =>
      given.has(column) ? undefined : before?.words[column],
    );
    this.remove(row.rowid);
    this.put(written);
  }

  delete(rowid: Rowid): void {
    const { content, contentlessDelete } = this.options;
    if (content === "contentless" && !contentlessDelete)
      throw this.withoutTexts(`cannot DELETE from contentless fts5 table: ${this.name}`);
    this.remove(rowid);
  }

  /** What puts the row with this rowid back to what it is now. */
  keep(rowid: Rowid): () => void {
    const row = this.get(rowid);
    return () => {
      if (row) this.put(row);
      else this.remove(rowid);
    };
  }

  /**
   * Carry out what was inserted into the hidden column of the name of the table, and return what undoes it.
   * `argument` was inserted into `rank`, and `content` reads the table that has the texts.
   */
  command(value: SqlValue, argument: SqlValue, rowid: Rowid | null, content: () => readonly Row[]): () => void {
    const { kind, rank, options } = this;
    const failure = new SqliteError("SQL logic error", "other");
    const command = textValue(value).toLowerCase();
    if (/^(optimize|integrity-check|flush)$/.test(command)) return () => {};
    if (command === "rebuild") {
      if (options.content === "contentless")
        throw new SqliteError("'rebuild' may not be used with a contentless fts5 table", "other");
      if (options.content === "normal") return () => {};
      const rebuilt = new FtsIndex(this.columns.length);
      for (const row of content()) rebuilt.add(this.indexed(row));
      return this.replace(rebuilt);
    }
    if (kind !== "fts5") {
      if (/^(auto)?merge=\d+(,\d+)?$/.test(command)) return () => {};
      throw failure;
    }
    if (command === "delete" && options.content !== "normal") {
      if (options.contentlessDelete)
        throw new SqliteError("'delete' may not be used with a contentless_delete=1 table", "other");
      if (rowid === null) return () => {};
      const undo = this.keep(rowid);
      this.remove(rowid);
      return undo;
    }
    if (command === "delete-all") {
      if (options.content === "normal")
        throw new SqliteError(
          "'delete-all' may only be used with a contentless or external content fts5 table",
          "other",
        );
      return this.replace(new FtsIndex(this.columns.length));
    }
    if (command === "rank") {
      const weights = weightsIn(argument);
      if (!weights) throw failure;
      this.rank = weights;
      return () => {
        this.rank = rank;
      };
    }
    if (TUNING.has(command) && Number.isInteger(argument)) return () => {};
    throw failure;
  }

  /** Its words, for a table that lists them. */
  vocabulary(type: VocabularyType): SqlValue[][] {
    return vocabulary(this.index, this.options, type);
  }

  private parse(text: string, column: number | null): FtsQuery {
    const { columns, kind, options } = this;
    const { tokenize, detail } = options;
    if (kind !== "fts5") return parseFts3Query(text, { columns, column, tokenize, firsts: kind === "fts4" });
    const words = (part: string): string[] => tokenize(part).map((token) => token.word);
    return parseFts5Query(text, { columns, column, words, detail });
  }

  /** What the index has of a row. `known` gives the words of a column that need not be looked for. */
  private indexed(
    { rowid, values }: Row,
    known: (column: number) => readonly string[] | undefined = () => undefined,
  ): FtsRow {
    const { columns, content, contentlessUnindexed, tokenize } = this.options;
    const words = values.map((value, column) => {
      if (value === null || columns[column]!.unindexed) return [];
      return known(column) ?? tokenize(textValue(value)).map((token) => token.word);
    });
    const kept = values.map((value, column) => {
      const keeps = content === "normal" || (contentlessUnindexed && columns[column]!.unindexed);
      return keeps ? value : null;
    });
    return { rowid, values: kept, words };
  }

  /** Write a row, in the place of the one with its rowid if there is one. */
  private put(row: FtsRow): void {
    this.remove(row.rowid);
    this.index.add(row);
  }

  private remove(rowid: Rowid): void {
    this.matches.clear();
    this.index.delete(rowid);
  }

  /** Returns what puts the index back that the table has now. */
  private replace(index: FtsIndex): () => void {
    const { index: before } = this;
    this.matches.clear();
    this.index = index;
    return () => this.replace(before);
  }

  private assertFree(rowid: Rowid, replace: boolean): void {
    if (!replace && this.get(rowid))
      throw new SqliteError("constraint failed", "constraint", "SQLITE_CONSTRAINT_PRIMARYKEY");
  }

  /** Without the texts of a row, a table cannot write only some of them. */
  private assertUpdates(given: Given, moved: boolean): void {
    const { columns, content, contentlessDelete } = this.options;
    if (content !== "contentless") return;
    const written = columns.flatMap(({ unindexed }, column) => (unindexed ? [] : [given.has(column)]));
    if (!moved && !written.includes(true)) return;
    if (!contentlessDelete) throw this.withoutTexts(`cannot UPDATE contentless fts5 table: ${this.name}`);
    if (written.includes(false))
      throw this.withoutTexts(`cannot UPDATE a subset of columns on fts5 contentless-delete table: ${this.name}`);
  }

  private withoutTexts(message: string): SqliteError {
    return new SqliteError(this.kind === "fts5" ? message : "SQL logic error", "other");
  }
}
