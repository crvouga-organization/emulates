import type { Row } from "../storage/row.ts";
import { type CellInfo, type Place, ROWID, RowShape } from "../storage/row-shape.ts";
import type { SqlValue } from "../types/value.ts";

/** A row that expressions read. Its shape says where a column is. */
export interface ScopeRow {
  readonly shape: RowShape;
  at(position: number): SqlValue;
  /** The row it has from one of its sources, or null. */
  from(source: number): Row | null;
  /** Give it another row of one of its sources. A query does so at each row, rather than make a new one. */
  put(source: number, row: Row | null): void;
  /** The same row, which stays as it is when this one is given others. */
  keep(): ScopeRow;
}

/** A row of one source. Its values stay where they are stored, so reading a table copies nothing. */
export class StoredRow implements ScopeRow {
  constructor(
    readonly shape: RowShape,
    private row: Row | null,
  ) {}

  at(position: number): SqlValue {
    const { row } = this;
    if (row === null) return null;
    return position === this.shape.rowidAt ? row.rowid : (row.values[position] ?? null);
  }

  from(): Row | null {
    return this.row;
  }

  put(_source: number, row: Row | null): void {
    this.row = row;
  }

  keep(): StoredRow {
    return new StoredRow(this.shape, this.row);
  }
}

/** A row put together from a row of each source, or from none where an outer join found no match. */
export class JoinedRow implements ScopeRow {
  constructor(
    readonly shape: JoinedShape,
    private readonly rows: (Row | null)[],
  ) {}

  at(position: number): SqlValue {
    let place: Place | undefined = this.shape.places[position];
    let value: SqlValue = null;
    for (; place && value === null; place = place.otherwise) {
      const row = this.rows[place.source];
      if (row) value = place.offset === ROWID ? row.rowid : (row.values[place.offset] ?? null);
    }
    return value;
  }

  from(source: number): Row | null {
    return this.rows[source] ?? null;
  }

  put(source: number, row: Row | null): void {
    this.rows[source] = row;
  }

  keep(): JoinedRow {
    return new JoinedRow(this.shape, this.rows.slice());
  }
}

export class JoinedShape extends RowShape {
  constructor(
    cells: readonly CellInfo[],
    readonly places: readonly Place[],
  ) {
    super(cells);
  }

  override placeAt(position: number): Place {
    return this.places[position]!;
  }
}

/** The places of a source's cells, in their order. */
export const placesOf = (shape: RowShape, source: number): Place[] =>
  shape.cells.map((_, position) => ({ source, offset: position === shape.rowidAt ? ROWID : position }));

/** The shape of rows with the cells of each source after those of the one before it. */
export function joinShapes(shapes: readonly RowShape[]): JoinedShape {
  return new JoinedShape(
    shapes.flatMap((shape) => shape.cells),
    shapes.flatMap(placesOf),
  );
}
