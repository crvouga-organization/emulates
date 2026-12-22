import type { Rowid } from "./row.ts";
import { placeOf } from "./row-order.ts";

/** The most rowids in one piece. A write to a list that shares its pieces copies one of them. */
const MOST = 512;

interface Piece {
  readonly owner: object;
  readonly rowids: Rowid[];
}

/** Rowids in order, in pieces that forks share until one of them changes. */
export class RowidList {
  private pieces: Piece[] = [];
  private count = 0;

  constructor(readonly owner: object) {}

  get length(): number {
    return this.count;
  }

  get last(): Rowid | undefined {
    return this.pieces.at(-1)?.rowids.at(-1);
  }

  /** The same rowids for another owner. The two change on their own, provided that `owner` differs from the one here. */
  fork(owner: object): RowidList {
    const copy = new RowidList(owner);
    copy.pieces = this.pieces.slice();
    copy.count = this.count;
    return copy;
  }

  has(rowid: Rowid): boolean {
    const { piece, at } = this.find(rowid);
    return this.pieces[piece]?.rowids[at] === rowid;
  }

  add(rowid: Rowid): void {
    const { piece, at } = this.find(rowid);
    if (this.pieces[piece]?.rowids[at] === rowid) return;
    const rowids = this.writable(piece);
    this.count++;
    if (at < rowids.length) rowids.splice(at, 0, rowid);
    else rowids.push(rowid);
    if (rowids.length <= MOST) return;
    // Rows mostly come in order. Then the pieces before the last one stay full.
    const rest = rowids.splice(at === MOST ? MOST : MOST / 2);
    this.pieces.splice(piece + 1, 0, { owner: this.owner, rowids: rest });
  }

  remove(rowid: Rowid): void {
    const { piece, at } = this.find(rowid);
    if (this.pieces[piece]?.rowids[at] !== rowid) return;
    const rowids = this.writable(piece);
    this.count--;
    rowids.splice(at, 1);
    if (rowids.length === 0) this.pieces.splice(piece, 1);
  }

  /** All of them, in an array that no later write changes. */
  read(): readonly Rowid[] {
    return this.pieces.flatMap((piece) => piece.rowids);
  }

  /** Where a rowid is, or belongs: in the first piece that does not end before it, or in the last one. */
  private find(rowid: Rowid): { piece: number; at: number } {
    let low = 0;
    let high = this.pieces.length - 1;
    if (high < 0) return { piece: 0, at: 0 };
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.pieces[middle]!.rowids.at(-1)! < rowid) low = middle + 1;
      else high = middle;
    }
    return { piece: low, at: placeOf(this.pieces[low]!.rowids, rowid) };
  }

  private writable(index: number): Rowid[] {
    let piece = this.pieces[index];
    if (piece?.owner !== this.owner) {
      piece = { owner: this.owner, rowids: piece?.rowids.slice() ?? [] };
      this.pieces[index] = piece;
    }
    return piece.rowids;
  }
}
