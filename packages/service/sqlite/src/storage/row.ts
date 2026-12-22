import { SqliteError } from "../errors/index.ts";
import { cloneSqlValue, numberOf, type SqlValue } from "../types/value.ts";

export type Rowid = number | bigint;

/** Safe integers are numbers and all others bigints, so equal rowids are also `===`. */
export function compareRowids(left: Rowid, right: Rowid): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export const mismatch = (): SqliteError => new SqliteError("datatype mismatch", "datatype_mismatch", "SQLITE_MISMATCH");

/** The rowid that a value says, or null for NULL. */
export function rowidOf(value: SqlValue): Rowid | null {
  const number = numberOf(value);
  if (typeof number === "bigint" || Number.isSafeInteger(number)) return number;
  if (value === null) return null;
  throw mismatch();
}

export function incrementRowid(rowid: Rowid): Rowid {
  if (typeof rowid === "bigint") return rowid + 1n;
  return rowid < Number.MAX_SAFE_INTEGER ? rowid + 1 : BigInt(rowid) + 1n;
}

/** Heap row: `values[i]` is `table.columns[i]`. */
export interface Row {
  rowid: Rowid;
  values: SqlValue[];
}

/** What a statement gives the columns of a row, by their number. */
export type Given = ReadonlyMap<number, SqlValue>;

export type NamedRowValues = Map<string, SqlValue> | ReadonlyMap<string, SqlValue> | Record<string, SqlValue>;
export type RowValues = NamedRowValues | readonly SqlValue[];

export function normalizeColumnName(name: string): string {
  return name.toLowerCase();
}

export function rowValues(values: NamedRowValues): Map<string, SqlValue> {
  const result = new Map<string, SqlValue>();
  const entries = values instanceof Map ? values.entries() : Object.entries(values);
  for (const [name, value] of entries) {
    result.set(normalizeColumnName(name), value);
  }
  return result;
}

export function cloneRow(row: Row): Row {
  const values = new Array<SqlValue>(row.values.length);
  for (let i = 0; i < row.values.length; i++) values[i] = cloneSqlValue(row.values[i]!);
  return { rowid: row.rowid, values };
}

export function isValueArray(values: RowValues): values is readonly SqlValue[] {
  return Array.isArray(values);
}
