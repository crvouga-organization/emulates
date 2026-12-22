import type { ColumnRefExpr } from "../ast/nodes.ts";
import type { ColumnTraits } from "../expressions/context.ts";

/** A column of a row in scope: the names that reach it, and how it compares. */
export interface CellInfo extends ColumnTraits {
  /** In lower case. Only a column of a table or view in FROM has one. */
  schema?: string;
  table: string | null;
  tableLower?: string | null;
  name: string;
  nameLower?: string;
  /** Reached only by its qualified name (such as `excluded`), and left out of a bare `*`. */
  qualifiedOnly?: boolean;
  /** Right-hand duplicate of a column merged by JOIN ... USING. */
  hiddenByUsing?: boolean;
  /** The cell is the rowid of its table, reached by any of the rowid names. No `*` lists it. */
  rowid?: boolean;
  /** Reached by its name like any other, but no `*` lists it. */
  hidden?: boolean;
  /**
   * Of a column that RIGHT or FULL JOIN ... USING merged with its counterpart: the position of the
   * value that either has, which is what the name alone means, and what a bare `*` lists.
   */
  merged?: number;
}

/** Stands for the rowid where the offset of a column is expected. */
export const ROWID = -1;

/** Where a row finds a value: in which of the rows it is made of, and which value of that. */
export interface Place {
  source: number;
  /** The number of a column, or {@link ROWID}. */
  offset: number;
  /** Where to look when that is NULL: a column merged by RIGHT or FULL JOIN ... USING takes the side that has one. */
  otherwise?: Place;
}

/** No column has the name. */
export const NO_CELL = -1;
/** Several columns have the name. */
export const AMBIGUOUS = -2;

export const isRowidName = (nameLower: string): boolean =>
  nameLower === "rowid" || nameLower === "_rowid_" || nameLower === "oid";

const isOfTable = ({ schema, table, tableLower: own = table?.toLowerCase() }: CellInfo, tableLower: string): boolean =>
  own === tableLower || (schema !== undefined && `${schema}.${own}` === tableLower);

/** The position of the cell a name means, {@link NO_CELL} or {@link AMBIGUOUS}. */
export function findCell(cells: readonly CellInfo[], table: string | null, name: string): number {
  const nameLower = name.toLowerCase();
  const tableLower = table?.toLowerCase();
  const search = (named: (cell: CellInfo) => boolean): number => {
    let found = NO_CELL;
    for (let index = 0; index < cells.length; index++) {
      const cell = cells[index]!;
      if (!named(cell)) continue;
      if (tableLower === undefined ? cell.hiddenByUsing || cell.qualifiedOnly : !isOfTable(cell, tableLower)) continue;
      if (found !== NO_CELL) return AMBIGUOUS;
      found = tableLower === undefined ? (cell.merged ?? index) : index;
    }
    return found;
  };
  const found = search((cell) => !cell.rowid && (cell.nameLower ?? cell.name.toLowerCase()) === nameLower);
  return found === NO_CELL && isRowidName(nameLower) ? search((cell) => cell.rowid === true) : found;
}

/** Whether `*` (of any table) or `table.*` lists the cell. */
export function starLists(cell: CellInfo, table: string | null): boolean {
  if (cell.rowid || cell.hidden) return false;
  return table === null ? !cell.hiddenByUsing && !cell.qualifiedOnly : isOfTable(cell, table.toLowerCase());
}

/** How the values of a row are laid out. Every row of a source shares one, so a name is looked up once. */
export class RowShape {
  private readonly positions = new Map<string | null, Map<string, number>>();
  private readonly stars = new Map<string | null, readonly number[]>();
  private readonly columns: ColumnRefExpr[] = [];

  constructor(
    readonly cells: readonly CellInfo[],
    /** The position whose value is the rowid of the stored row, which is not among its values. */
    readonly rowidAt = NO_CELL,
  ) {}

  position(table: string | null, name: string): number {
    let names = this.positions.get(table);
    if (!names) {
      names = new Map();
      this.positions.set(table, names);
    }
    let position = names.get(name);
    if (position === undefined) {
      position = findCell(this.cells, table, name);
      names.set(name, position);
    }
    return position;
  }

  placeAt(position: number): Place {
    return { source: 0, offset: position === this.rowidAt ? ROWID : position };
  }

  /** The positions that `*` or `table.*` stands for, in the order it lists them. */
  star(table: string | null): readonly number[] {
    let star = this.stars.get(table);
    if (!star) {
      star = this.cells.flatMap((cell, position) =>
        starLists(cell, table) ? [table === null ? (cell.merged ?? position) : position] : [],
      );
      this.stars.set(table, star);
    }
    return star;
  }

  /** The expression that is the column at a position. */
  columnAt(position: number): ColumnRefExpr {
    let column = this.columns[position];
    if (!column) {
      const { table, name } = this.cells[position]!;
      column = { type: "column", table, name, position };
      this.columns[position] = column;
    }
    return column;
  }

  hasTable(table: string): boolean {
    const tableLower = table.toLowerCase();
    return this.cells.some((cell) => isOfTable(cell, tableLower));
  }
}
