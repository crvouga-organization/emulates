import type { Expr, FromItem, TableFuncFrom, TableRef } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { EvalContext } from "../expressions/context.ts";
import { isPragmaTvfName } from "../functions/pragma-tvf.ts";
import { assertSchemaFunctionsSafe } from "../functions/schema-safety.ts";
import { callTableFunction, hasTableValuedFunction, tableValuedColumns } from "../functions/table-valued.ts";
import {
  type Found,
  layoutsOf,
  RelationAccess,
  TableAccess,
  type TableSource,
  type View,
  type Wanted,
} from "../planner/access.ts";
import { buildSchemaCatalog } from "../schema/catalog.ts";
import type { DatabaseState, ViewInfo } from "../storage/database-state.ts";
import type { Row } from "../storage/row.ts";
import { type CellInfo, RowShape } from "../storage/row-shape.ts";
import type { Table } from "../storage/table.ts";
import type { SqlValue } from "../types/value.ts";
import type { ExecutionEnv, Need } from "./env.ts";
import { generateValues } from "./generated.ts";
import { Relation } from "./relation.ts";
import { virtualSource } from "./virtual-source.ts";

/** The rows of a source while a query reads them. */
export interface Reader {
  /** The rows that the terms of the {@link Plan} may be true for. `take` is how many are likely to be read. */
  find(ctx: EvalContext, take?: number): Found;
  /** Every row, in the order of the source. */
  all(): Iterable<Row>;
  /** The order of two rows in the source. */
  compare(left: Row, right: Row): number;
}

/** How a query looks for the rows of a source. */
export interface Plan {
  /** Whether the terms can make fewer rows do. */
  readonly restricts: boolean;
  /** `args` are the values of {@link Source.args}, and `limit` how many rows are read at most. */
  open(parent?: EvalContext, args?: SqlValue[], limit?: number): Reader;
}

/** How a query sees a source. */
export interface SourceView extends View {
  /** Whether it reads the column at this position. */
  uses(position: number): boolean;
}

/** A table, view, subquery or table function in FROM, known by its columns before a row of it is read. */
export interface Source {
  readonly shape: RowShape;
  /** What it takes from around the query. */
  readonly needs: readonly Need[];
  /** The arguments of a table function, which its rows depend on. */
  readonly args?: readonly Expr[];
  /** It may have other rows each time it is read, even for the same needs. */
  readonly varies?: boolean;
  plan(terms: readonly Expr[], view: SourceView, wanted?: readonly Wanted[]): Plan;
}

export function sourceOf(
  item: Exclude<FromItem, { type: "join" }>,
  env: ExecutionEnv,
  parent: EvalContext | undefined,
): Source {
  if (item.type === "subquery") {
    const { columns, needs, varies } = env.selects.describe(item.select, env, parent);
    const source = relationSource(shapeOf(columns, item.alias), needs, (outer, _args, limit) =>
      env.selects.run(item.select, env, outer, limit),
    );
    return { ...source, varies: varies && needs.length > 0 };
  }
  if (item.type === "table_func") return functionSource(item, env);
  // SQLite's pragma_* tables can be read without parentheses.
  if (isPragmaTvfName(item.name) && hasTableValuedFunction(item.name))
    return functionSource({ ...item, type: "table_func", args: [] }, env);
  return namedSource(item, env);
}

function namedSource(item: TableRef, env: ExecutionEnv): Source {
  const { schema, name } = item;
  const alias = item.alias ?? name;
  const key = name.toLowerCase();
  const cte = schema === null && !item.target ? env.ctes.get(key) : undefined;
  if (cte) {
    const needs: Need[] = [{ type: "cte", name: key }];
    return relationSource(shapeOf(cte.describe(env), alias), needs, () => env.ctes.get(key)!.read(env));
  }
  const written = schema ? `${schema}.${name}` : name;
  const database = (): DatabaseState => env.state.databaseForSchema(schema, written);
  const db = database();
  const owner = db.schemaOf(name, schema);
  const view = db.views.get(key);
  if (view) return viewSource(view, alias, owner, env);
  const virtual = db.virtualTables.get(key);
  if (virtual) return virtualSource(virtual, alias, owner, item, database, env);
  if (isSchemaCatalog(key)) {
    const temporary = key.startsWith("sqlite_temp_") || schema?.toLowerCase() === "temp";
    const catalog = (): Table =>
      env.note(item, () => buildSchemaCatalog(database(), name, temporary ? "temp" : "main"));
    return tableSource(() => ({ table: catalog(), db }), alias, owner, env);
  }
  // Looked up again for each run: a write puts a copy in the place of a table that a snapshot shares.
  return tableSource(
    () => {
      const current = database();
      return { table: current.getTable(name, written), db: current };
    },
    alias,
    owner,
    env,
  );
}

export const isSchemaCatalog = (key: string): boolean =>
  key === "sqlite_schema" || key === "sqlite_master" || key === "sqlite_temp_schema" || key === "sqlite_temp_master";

/** The shape of rows with these columns, for a source that goes by `alias`. */
const shapeOf = (columns: readonly CellInfo[], alias: string, schema?: string): RowShape =>
  new RowShape(columns.map((column) => ({ ...column, schema, table: alias, tableLower: alias.toLowerCase() })));

function tableSource(open: () => TableSource, alias: string, schema: string, env: ExecutionEnv): Source {
  // The plan outlives the table, as each transaction that writes to it makes another.
  const { table } = open();
  const { virtualColumns } = table;
  return {
    shape: table.shape(alias, schema),
    needs: [],
    plan(terms, view, wanted) {
      const current = open();
      const access = new TableAccess(current.table, layoutsOf(current, env), terms, view, wanted);
      const generated = virtualColumns.filter((offset) => view.uses(offset));
      return {
        restricts: access.restricts,
        open() {
          const source = open();
          const reader: Reader = {
            find: (ctx, take) => access.find(source, ctx, take),
            all: () => source.table.scan(),
            compare: (left, right) => source.table.compareRows(left, right),
          };
          if (generated.length === 0) return reader;
          // Each row is completed once, so that a join knows a row it comes to again.
          const completed = new Map<Row, Row>();
          const complete = (row: Row): Row => {
            let known = completed.get(row);
            if (!known) {
              known = { rowid: row.rowid, values: generateValues(source.table, row, generated, env) };
              completed.set(row, known);
            }
            return known;
          };
          return {
            ...reader,
            find(ctx, take) {
              const found = reader.find(ctx, take);
              return {
                count: found.count,
                applied: found.applied,
                ordered: found.ordered,
                total: () => found.total(),
                rows: mapped(found.rows, complete),
              };
            },
            all: () => mapped(reader.all(), complete),
          };
        },
      };
    },
  };
}

function* mapped(rows: Iterable<Row>, map: (row: Row) => Row): Generator<Row> {
  for (const row of rows) yield map(row);
}

/** A source whose rows are worked out as a whole, when a query first comes to them. */
export function relationSource(
  shape: RowShape,
  needs: readonly Need[],
  read: (parent?: EvalContext, args?: SqlValue[], limit?: number) => Relation,
  args?: readonly Expr[],
): Source {
  return {
    shape,
    needs,
    args,
    plan(terms, view) {
      const access = new RelationAccess(terms, view);
      return {
        restricts: access.restricts,
        open(parent, values, limit) {
          let relation: Relation | undefined;
          const rows = (): Relation => {
            relation ??= read(parent, values, limit);
            return relation;
          };
          return {
            find: (ctx) => access.find(rows(), ctx),
            all: () => rows(),
            compare: (left, right) => rows().compare(left, right),
          };
        },
      };
    },
  };
}

/** The views that are being looked into, to notice one that reads itself. */
const entered = new Set<ViewInfo>();

function viewSource(view: ViewInfo, alias: string, schema: string, env: ExecutionEnv): Source {
  assertSchemaFunctionsSafe(view.select);
  const columns = columnsOfView(view, env);
  return relationSource(shapeOf(columns, alias, schema), [], (_parent, _args, limit) =>
    env.alone(() => env.selects.run(view.select, env, undefined, limit)),
  );
}

export function columnsOfView(view: ViewInfo, env: ExecutionEnv): CellInfo[] {
  if (entered.has(view)) throw new SqliteError(`view ${view.name} is circularly defined`, "other");
  entered.add(view);
  try {
    const { columns } = env.alone(() => env.selects.describe(view.select, env));
    if (view.columns && view.columns.length !== columns.length)
      throw new SqliteError(
        `expected ${view.columns.length} columns for '${view.name}' but got ${columns.length}`,
        "other",
      );
    return columns.map((column, index) => ({ ...column, name: view.columns?.[index] ?? column.name }));
  } finally {
    entered.delete(view);
  }
}

function functionSource(item: TableFuncFrom, env: ExecutionEnv): Source {
  const { schema, name, args, alias } = item;
  const columns = tableValuedColumns(name);
  if (!columns) {
    const written = schema ? `${schema}.${name}` : name;
    const database = (): DatabaseState => env.state.databaseForSchema(schema, written);
    const db = database();
    const virtual = db.virtualTables.get(name.toLowerCase());
    if (virtual) return virtualSource(virtual, alias ?? name, db.schemaOf(name, schema), item, database, env);
    if (db.tables.has(name.toLowerCase())) throw new SqliteError(`'${name}' is not a function`, "other");
    throw new SqliteError(`no such table: ${written}`, "no_such_table");
  }
  const cells = columns.map((column): CellInfo => ({ table: null, name: column, affinity: "BLOB" }));
  const read = (_parent?: EvalContext, values: SqlValue[] = []): Relation =>
    new Relation({ columns: cells }, callTableFunction(name, values, env).rows);
  return relationSource(shapeOf(cells, alias ?? name), [], read, args);
}
