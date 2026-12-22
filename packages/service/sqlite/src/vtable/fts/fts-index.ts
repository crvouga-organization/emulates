import type { Row, Rowid } from "../../storage/row.ts";
import { RowStore } from "../../storage/row-store.ts";
import { WordIndex } from "./word-index.ts";

/** A row of a full-text table. */
export interface FtsRow extends Row {
  /** For each column its words, in the form that they are looked for in. */
  readonly words: readonly (readonly string[])[];
}

/** The rows of a full-text table, and which of them have which words. */
export class FtsIndex {
  readonly columns: readonly WordIndex[];

  constructor(
    columns: number | readonly WordIndex[],
    readonly rows = new RowStore<FtsRow>(),
  ) {
    this.columns = typeof columns === "number" ? Array.from({ length: columns }, () => new WordIndex()) : columns;
  }

  add({ rowid, values, words }: FtsRow): void {
    this.rows.set({ rowid, values, words: words.map((column, index) => this.columns[index]!.add(rowid, column)) });
  }

  delete(rowid: Rowid): void {
    this.rows.get(rowid)?.words.forEach((column, index) => {
      this.columns[index]!.remove(rowid, column);
    });
    this.rows.delete(rowid);
  }

  fork(): FtsIndex {
    return new FtsIndex(
      this.columns.map((column) => column.fork()),
      this.rows.fork(),
    );
  }
}
