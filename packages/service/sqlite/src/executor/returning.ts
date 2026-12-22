import type { Expr, FromItem, ResultColumn, SelectStmt } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import { evalExpr } from "../expressions/eval.ts";
import type { RowShape } from "../storage/row-shape.ts";
import type { SqlValue } from "../types/value.ts";
import { outputsOf, titlesOf } from "./columns.ts";
import type { ExecutionEnv } from "./env.ts";
import { Names } from "./names.ts";
import { StoredRow } from "./rows.ts";
import type { Target, Written } from "./target.ts";

/** A RETURNING clause. */
export class Returning {
  readonly titles: readonly string[];
  private readonly shape: RowShape;
  private readonly exprs: readonly Expr[];
  /** The SELECTs in it that read the table, which has other rows each time. */
  private readonly rereads: SelectStmt[] = [];

  constructor(columns: readonly ResultColumn[], { name, shape }: Pick<Target, "name" | "shape">, env: ExecutionEnv) {
    if (columns.some((column) => column.type === "star" && column.table !== null))
      throw new SqliteError('RETURNING may not use "TABLE.*" wildcards', "other");
    const outputs = outputsOf(columns, new Names(env, env.createCursor(shape)), {});
    this.shape = shape;
    this.exprs = outputs.map((output) => output.expr);
    this.titles = titlesOf(outputs, shape);
    addReaders(columns, name.toLowerCase(), this.rereads);
  }

  /** What adds to `rows` what the clause gives for each row that is written. */
  into(rows: SqlValue[][], env: ExecutionEnv): Written {
    const ctx = env.createCursor(this.shape);
    return (row) => {
      for (const select of this.rereads) env.firstRows?.delete(select);
      ctx.row = new StoredRow(this.shape, row);
      rows.push(this.exprs.map((expr) => evalExpr(expr, ctx)));
    };
  }
}

/** Adds to `found` the SELECTs in `node`, at any depth, that read a table. Returns whether there is one. */
function addReaders(node: unknown, tableLower: string, found: SelectStmt[]): boolean {
  if (typeof node !== "object" || node === null || node instanceof Uint8Array) return false;
  const item = node as FromItem | SelectStmt;
  let reads = item.type === "table" && item.name.toLowerCase() === tableLower;
  for (const child of Object.values(node)) if (addReaders(child, tableLower, found)) reads = true;
  if (reads && item.type === "select") found.push(item);
  return reads;
}
