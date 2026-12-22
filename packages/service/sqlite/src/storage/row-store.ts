import { ForkMap } from "@crvouga/emulates-core";
import { incrementRowid, type Row, type Rowid } from "./row.ts";
import { RowidList } from "./rowid-list.ts";

const after = (last: Rowid | undefined): Rowid => (last === undefined ? 1 : incrementRowid(last));

/** Rows by their rowid. None may be changed, only put in the place of another. Forks share all that neither has written. */
export class RowStore<R extends Row = Row> {
  private rows = new ForkMap<Rowid, R>();
  private order = new RowidList({});

  get size(): number {
    return this.rows.size;
  }

  /** The rowid that a row gets when a statement asks for none. */
  get next(): Rowid {
    return after(this.order.last);
  }

  /** The same once the row with this rowid is gone. */
  nextWithout(rowid: Rowid): Rowid {
    return this.order.last === rowid ? after(this.rowids().at(-2)) : this.next;
  }

  /** The rowids, from the least to the greatest. */
  rowids(): readonly Rowid[] {
    return this.order.read();
  }

  /** The rows, in the order that they came in. */
  values(): Iterable<R> {
    return this.rows.values();
  }

  get(rowid: Rowid): R | undefined {
    return this.rows.get(rowid);
  }

  set(row: R): void {
    this.rows.set(row.rowid, row);
    this.order.add(row.rowid);
  }

  delete(rowid: Rowid): void {
    if (this.rows.delete(rowid)) this.order.remove(rowid);
  }

  /** What puts the row with this rowid back to what it is now. */
  keep(rowid: Rowid): () => void {
    const row = this.rows.get(rowid);
    return () => {
      this.delete(rowid);
      if (row) this.set(row);
    };
  }

  /** The same rows, which change on their own from here on. It takes as long for any number of them. */
  fork(): RowStore<R> {
    const copy = new RowStore<R>();
    copy.rows = this.rows.fork();
    copy.order = this.order.fork({});
    this.order = this.order.fork({});
    return copy;
  }
}
