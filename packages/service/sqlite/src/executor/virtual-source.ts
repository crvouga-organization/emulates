import type { BinaryExpr, Expr, TableFuncFrom, TableRef } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { EvalContext } from "../expressions/context.ts";
import { evalExpr, matchText } from "../expressions/eval.ts";
import { type Found, RelationAccess, RowidAccess } from "../planner/access.ts";
import type { AnyVirtualTable, DatabaseState } from "../storage/database-state.ts";
import { compareRowids, type Row, type Rowid } from "../storage/row.ts";
import { type CellInfo, ROWID, RowShape } from "../storage/row-shape.ts";
import { affinityFromTypeName, type SqlValue, textValue } from "../types/value.ts";
import { FtsTable, weightsIn } from "../vtable/fts/table.ts";
import type { ExecutionEnv } from "./env.ts";
import { FullTextRows, type Match } from "./full-text-rows.ts";
import { isRank } from "./names.ts";
import { Relation } from "./relation.ts";
import { relationSource, type Source } from "./source.ts";

/** A virtual table that has rows of its own. */
export type StoredTable = Extract<AnyVirtualTable, { insert: unknown }>;

export const isStored = (table: AnyVirtualTable): table is StoredTable => "insert" in table;

/** The rows of a stored table while a query reads them. */
interface Rows {
  readonly size: number;
  /** The row with this rowid, if there is one and `match` finds it. `weights` are for its rank. */
  get(rowid: Rowid, match: Match | null, weights?: readonly number[]): Row | undefined;
  /** The rows that `match` finds, or all of them. */
  scan(match?: Match | null, descending?: boolean, weights?: readonly number[]): Iterable<Row>;
}

/** What a query calls to read a table: its name in FROM, or a call of it with what to look for. */
type Item = TableRef | TableFuncFrom;

export function virtualSource(
  virtual: AnyVirtualTable,
  alias: string,
  schema: string,
  item: Item,
  database: () => DatabaseState,
  env: ExecutionEnv,
): Source {
  if (isStored(virtual)) {
    const current = (): AnyVirtualTable => database().getAnyVirtualTable(item.name);
    return storedSource(virtual, virtualShape(virtual, alias, schema), schema, item, current, env);
  }
  const traits = { table: alias, tableLower: alias.toLowerCase(), affinity: "BLOB" } as const;
  const cells = virtual.columns.map((name): CellInfo => ({ ...traits, name }));
  const read = (): Relation => new Relation({ columns: cells }, valuesOf(database(), item.name, schema));
  return relationSource(new RowShape(cells), [], () => env.keep(item, read));
}

/** The columns of a virtual table as statements know them, with those that no star lists. */
export function virtualShape(table: StoredTable, alias: string, schema?: string): RowShape {
  const cell = (name: string, traits: Partial<CellInfo> = {}): CellInfo => ({
    schema,
    table: alias,
    tableLower: alias.toLowerCase(),
    name,
    ...traits,
  });
  const { columns, name, kind, rowidColumn } = table;
  const cells = columns.map((column, index) => {
    const typeName = declaredType(table, index);
    return cell(column, { typeName, affinity: affinityFromTypeName(typeName) });
  });
  if (table instanceof FtsTable) {
    cells.push(cell(name, { hidden: true, fullText: table.kind }));
    cells.push(kind === "fts5" ? cell("rank", { hidden: true, rankOf: name }) : cell("docid", { hidden: true }));
  }
  if (rowidColumn !== null) cells[rowidColumn] = { ...cells[rowidColumn]!, affinity: "INTEGER" };
  const rowid = cell("rowid", { rowid: true, affinity: "INTEGER", typeName: "INTEGER" });
  return new RowShape([...cells, rowid], cells.length);
}

function declaredType(table: StoredTable, column: number): string | null {
  if (table.kind === "geopoly") return table.columnDefinitions[column]!.typeName;
  if (table.kind !== "rtree" || column >= table.boxed) return null;
  return column === 0 || table.affinity === "INTEGER" ? "INT" : "REAL";
}

function storedSource(
  virtual: StoredTable,
  shape: RowShape,
  schema: string,
  item: Item,
  current: () => AnyVirtualTable,
  env: ExecutionEnv,
): Source {
  const { columns, rowidColumn } = virtual;
  const isFullText = virtual instanceof FtsTable;
  const args = item.type === "table_func" ? item.args : [];
  if (item.type === "table_func" && virtual.kind !== "fts5")
    throw new SqliteError(`'${item.name}' is not a function`, "other");
  if (args.length > 2) throw new SqliteError(`too many arguments on ${item.name}() - max 2`, "other");
  return {
    shape,
    needs: [],
    args,
    plan(terms, view, [first] = []) {
      const matches: { term: BinaryExpr; column: number | null }[] = [];
      let ranking: BinaryExpr | null = null;
      for (const term of isFullText ? terms : []) {
        if (term.type !== "binary" || term.op !== "MATCH" || !view.known(term.right)) continue;
        const column = view.subject(term.left);
        if (typeof column === "number") matches.push({ term, column: column < columns.length ? column : null });
        else if (isRank(term.left) && view.subject(term.left.args[0] as Expr) === columns.length) ranking = term;
      }
      const matched: Expr[] = matches.map(({ term }) => term);
      if (ranking) matched.push(ranking);
      const byRowid = new RowidAccess(terms, view, rowidColumn);
      const byValue = new RelationAccess(terms, view);
      const subject = first?.subject;
      const ordered = isFullText && (subject === ROWID || (subject !== undefined && subject === rowidColumn));
      const descending = ordered ? first!.desc : undefined;

      const find = (rows: Rows, match: Match | null, ctx: EvalContext, weights?: readonly number[]): Found => {
        const named = byRowid.find(ctx);
        if (named) {
          const found = named.rowids.flatMap((rowid) => rows.get(rowid, match, weights) ?? []);
          const applied = [...matched, ...named.applied];
          return { rows: found, count: found.length, applied, ordered: false, total: () => found.length };
        }
        if (!match && byValue.restricts) {
          const all = env.keep(item, () => Relation.of(shape.cells, [...rows.scan()]));
          return byValue.find(all, ctx);
        }
        const count = match ? match.rowids.length : rows.size;
        const found = rows.scan(match, descending, weights);
        return { rows: found, count, applied: matched, ordered, total: () => count };
      };
      return {
        restricts: matched.length > 0 || byRowid.restricts || byValue.restricts,
        open(_parent, [text, rank] = []) {
          const table = current();
          const rows: Rows =
            table instanceof FtsTable
              ? new FullTextRows(table, schema, env)
              : (table as Exclude<StoredTable, FtsTable>);
          const matchOf = (ctx: EvalContext): Match | null => {
            let match = text === undefined ? null : (table as FtsTable).match(matchText(text), null);
            for (const { term, column } of matches)
              match = (table as FtsTable).match(matchText(evalExpr(term.right, ctx)), column, match);
            return match;
          };
          return {
            find(ctx) {
              const wanted = ranking ? evalExpr(ranking.right, ctx) : rank;
              return find(rows, matchOf(ctx), ctx, wanted === undefined ? undefined : rankedBy(wanted));
            },
            all: () => rows.scan(),
            compare: (left, right) => compareRowids(left.rowid, right.rowid),
          };
        },
      };
    },
  };
}

function rankedBy(ranking: SqlValue): number[] {
  const weights = weightsIn(ranking);
  if (!weights) throw new SqliteError(`parse error in rank function: ${textValue(ranking)}`, "other");
  return weights;
}

/** The rows of the tables that describe others. */
function valuesOf(db: DatabaseState, name: string, schema: string): SqlValue[][] {
  const virtual = db.getAnyVirtualTable(name);
  if (virtual.kind === "dbstat") return databasePages(db);
  if (virtual.kind !== "fts5vocab") return [];
  const { ftsTable, vocabType } = virtual;
  const table = db.virtualTables.get(ftsTable.toLowerCase());
  if (table instanceof FtsTable && (table.kind === "fts5") === (vocabType !== "aux"))
    return table.vocabulary(vocabType);
  throw new SqliteError(vocabType === "aux" ? "SQL logic error" : `no such fts5 table: ${schema}.${ftsTable}`, "other");
}

/** `dbstat`: a page for each table, in the order of its columns. */
function databasePages(db: DatabaseState): SqlValue[][] {
  const sizes: [string, number][] = [["sqlite_schema", db.tables.size + db.views.size + db.virtualTables.size]];
  for (const table of db.tables.values()) sizes.push([table.name, table.rowCount()]);
  for (const table of db.virtualTables.values()) sizes.push([table.name, isStored(table) ? table.size : 0]);
  return sizes.map(([name, cells], index) => [
    name,
    "/",
    index + 1,
    "leaf",
    cells,
    cells * 8,
    0,
    0,
    (index + 1) * 4096,
    4096,
  ]);
}
