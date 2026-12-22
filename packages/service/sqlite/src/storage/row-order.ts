import type { SqlValue } from "../types/value.ts";
import { compareRowids, type Rowid } from "./row.ts";

/** Entries in the order of some of their values: an index, or a table by its key. */
export interface RowOrder {
  readonly length: number;
  /** How the first values of the entry at `position` compare with `values`, NULL being the least of all. */
  compareAt(position: number, values: readonly SqlValue[]): number;
}

/** The position of the first entry that starts with `values` or comes after them; past those that do with `after`. */
export function seek(order: RowOrder, values: readonly SqlValue[], after = false): number {
  let low = 0;
  let high = order.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const sign = order.compareAt(middle, values);
    if (sign < 0 || (after && sign === 0)) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Where `rowid` is in a sorted list, or belongs. */
export function placeOf(rowids: readonly Rowid[], rowid: Rowid): number {
  if (rowids.length === 0 || compareRowids(rowids[rowids.length - 1]!, rowid) < 0) return rowids.length;
  let low = 0;
  let high = rowids.length - 1;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareRowids(rowids[middle]!, rowid) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

export const hasRowid = (rowids: readonly Rowid[], rowid: Rowid): boolean => rowids[placeOf(rowids, rowid)] === rowid;

/** Add `rowid` to a sorted list that does not have it. */
export function addRowid(rowids: Rowid[], rowid: Rowid): void {
  const at = placeOf(rowids, rowid);
  if (at === rowids.length) rowids.push(rowid);
  else rowids.splice(at, 0, rowid);
}

/** Take `rowid` out of a sorted list that has it. */
export function removeRowid(rowids: Rowid[], rowid: Rowid): void {
  rowids.splice(placeOf(rowids, rowid), 1);
}
