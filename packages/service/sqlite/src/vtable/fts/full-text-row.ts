import type { Row, Rowid } from "../../storage/row.ts";
import type { SqlValue } from "../../types/value.ts";
import type { Text } from "./auxiliary.ts";
import type { FtsRow } from "./fts-index.ts";
import type { FtsMatch, Instance } from "./match.ts";
import type { FtsTable } from "./table.ts";

/** A row of a full-text table while a query reads it, and what MATCH looks for in it. */
export class FullTextRow implements FtsRow {
  constructor(
    readonly table: FtsTable,
    private readonly of: Row,
    readonly match: FtsMatch | null,
    /** How much each column counts for `rank`. */
    readonly weights: readonly number[],
  ) {}

  get rowid(): Rowid {
    return this.of.rowid;
  }

  get values(): SqlValue[] {
    return this.of.values;
  }

  get words(): FtsRow["words"] {
    return this.table.get(this.rowid)?.words ?? [];
  }

  /** The phrases that MATCH found in it, or none when it was read without one. */
  get instances(): Instance[] {
    return this.match?.instancesIn(this) ?? [];
  }

  /** The text of one of its columns, or null for NULL. */
  readonly read = (column: number): Text | null => this.table.read(this.values[column] ?? null);

  /** The row as another MATCH finds it, or null when it does not. `column` is null to look in all of them. */
  matching(text: string, column: number | null): FullTextRow | null {
    const match = this.table.match(text, column, this.match);
    if (match === this.match) return this;
    return match.has(this.rowid) ? new FullTextRow(this.table, this.of, match, this.weights) : null;
  }
}
