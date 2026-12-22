import type { ColumnDef } from "../ast/nodes.ts";
import { SqliteError, unsupported } from "../errors/index.ts";
import { decodeGeopoly, encodeGeopoly, geopolyInputIsError } from "../functions/geopoly.ts";
import { parse } from "../parser/index.ts";
import { type Given, mismatch, type Row, type Rowid } from "../storage/row.ts";
import { RowStore } from "../storage/row-store.ts";
import { applyAffinity, integerResult, isSqlJsonText, isSqlReal, type SqlValue } from "../types/value.ts";

const GREATEST_ROWID = 2n ** 63n - 1n;

/** Logical Geopoly storage. Spatial predicates use the same geometry functions as full scans. */
export class GeopolyVirtualTable {
  readonly kind = "geopoly" as const;
  readonly rowidColumn = null;
  readonly columns: readonly string[];

  constructor(
    readonly name: string,
    readonly columnDefinitions: readonly ColumnDef[],
    readonly originalSql: string | null = null,
    private readonly rows = new RowStore(),
  ) {
    this.columns = columnDefinitions.map((column) => column.name);
  }

  static create(name: string, moduleArgs: readonly string[], originalSql: string | null): GeopolyVirtualTable {
    const declaration = parse(`CREATE TABLE x(${["_shape", ...moduleArgs].join(",")})`)[0];
    if (declaration?.type !== "create_table") throw new SqliteError("invalid geopoly declaration");
    const table = new GeopolyVirtualTable(name, declaration.columns, originalSql);
    const names = new Set<string>();
    for (const column of table.columns) {
      if (names.has(column.toLowerCase())) throw new SqliteError(`duplicate column name: ${column}`);
      names.add(column.toLowerCase());
    }
    return table;
  }

  get size(): number {
    return this.rows.size;
  }

  /** The rowid of a row that asks for none. */
  get next(): Rowid {
    const { next } = this.rows;
    if (next > GREATEST_ROWID) unsupported("Geopoly random rowid allocation after INT64_MAX");
    // Unlike other tables, this one never picks a number below 1 by itself.
    return next < 1 ? 1 : next;
  }

  get(rowid: Rowid): Row | undefined {
    return this.rows.get(rowid);
  }

  scan(): Iterable<Row> {
    return this.rows.values();
  }

  insert(given: Given, rowid: Rowid, replace: boolean): void {
    const shape = normalizeShape(given.get(0) ?? null);
    const values = this.columns.map((_, column) => (column === 0 ? shape : (given.get(column) ?? null)));
    if (!replace) this.assertFree(rowid);
    // A row that takes the place of another comes after all others.
    this.rows.delete(rowid);
    this.rows.set({ rowid, values });
  }

  update(row: Row, given: Given, rowid: Rowid, replace: boolean): void {
    const moved = rowid !== row.rowid;
    // SQLite's xUpdate receives an SQL NULL nochange marker for _shape. A changed
    // rowid consequently needs an explicit shape, just like the native module.
    if (moved && !given.has(0)) normalizeShape(null);
    const shape = given.has(0) ? normalizeShape(given.get(0)!) : row.values[0]!;
    if (moved && !replace) this.assertFree(rowid);
    const values = row.values.map((value, column) =>
      column === 0 ? shape : given.has(column) ? given.get(column)! : value,
    );
    this.rows.delete(row.rowid);
    this.rows.delete(rowid);
    this.rows.set({ rowid, values });
  }

  delete(rowid: Rowid): void {
    this.rows.delete(rowid);
  }

  /** What puts the row with this rowid back to what it is now. */
  keep(rowid: Rowid): () => void {
    return this.rows.keep(rowid);
  }

  clone(): GeopolyVirtualTable {
    return new GeopolyVirtualTable(this.name, this.columnDefinitions, this.originalSql, this.rows.fork());
  }

  /** The rowid that a value says. NULL stands for the next one. */
  rowidOf(value: SqlValue): Rowid {
    return value === null ? this.next : geopolyRowid(value);
  }

  private assertFree(rowid: Rowid): void {
    if (this.rows.get(rowid))
      throw new SqliteError(`UNIQUE constraint failed: ${this.name}._shape`, "constraint_unique", "SQLITE_CONSTRAINT");
  }
}

function normalizeShape(value: SqlValue): SqlValue {
  const raw = isSqlJsonText(value) ? value.value : value;
  if (geopolyInputIsError(raw)) throw new SqliteError("_shape does not contain a valid polygon");
  const polygon = decodeGeopoly(raw);
  // Native xUpdate canonicalizes TEXT only; BLOB byte order remains observable.
  return typeof raw === "string" && polygon ? encodeGeopoly(polygon) : raw;
}

function geopolyRowid(value: SqlValue): Rowid {
  const numeric = applyAffinity(value, "INTEGER");
  const raw = isSqlReal(numeric) ? numeric.value : numeric;
  if (typeof raw === "bigint" && raw >= -GREATEST_ROWID - 1n && raw <= GREATEST_ROWID) return integerResult(raw);
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= -(2 ** 63) && raw < 2 ** 63)
    return integerResult(BigInt(raw));
  throw mismatch();
}
