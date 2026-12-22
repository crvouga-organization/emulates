import type { Expr, SetItem } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { EvalContext } from "../expressions/context.ts";
import { evalExpr, evalRow } from "../expressions/eval.ts";
import { type DatabaseState, splitQualifiedName, type TriggerInfo } from "../storage/database-state.ts";
import type { Row } from "../storage/row.ts";
import { isRowidName, ROWID } from "../storage/row-shape.ts";
import type { SqlValue } from "../types/value.ts";
import { type ExecutionEnv, noSuchColumn } from "./env.ts";
import type { Names } from "./names.ts";
import { isSchemaCatalog } from "./source.ts";
import type { Changes } from "./triggers.ts";
import { ViewWriter } from "./view-writer.ts";
import { VirtualWriter } from "./virtual-writer.ts";
import { Writer } from "./writer.ts";

/** Told of each row that was written, before the triggers that fire after it. */
export type Written = (row: Row) => void;

/** What a statement writes to. */
export type Target = Writer | ViewWriter | VirtualWriter;

export function targetOf(name: string, event: TriggerInfo["event"], env: ExecutionEnv): Target {
  const { schema, bare } = splitQualifiedName(name);
  const db: DatabaseState = env.state.databaseForSchema(schema, name);
  const key = bare.toLowerCase();
  if (isSchemaCatalog(key)) throw new SqliteError(`table ${bare} may not be modified`, "misuse");
  const virtual = db.virtualTables.get(key);
  if (virtual) return new VirtualWriter(virtual, db.schemaOf(bare, schema), env);
  const view = db.views.get(key);
  return view ? new ViewWriter(view, event, db, env) : new Writer(env, db, bare);
}

/** Where the rows of a target have a column, or undefined when it has none of that name. */
export function placeOf({ shape }: Pick<Target, "shape">, name: string): number | undefined {
  const key = name.toLowerCase();
  const place = shape.cells.findIndex((cell) => !cell.rowid && cell.name.toLowerCase() === key);
  if (place >= 0) return place;
  return shape.rowidAt >= 0 && isRowidName(key) ? ROWID : undefined;
}

/** What SET says: which columns a row gets other values in, and how to work them out. */
export class Assignments {
  readonly places: ReadonlySet<number>;
  private readonly items: readonly { places: readonly number[]; expr: Expr }[];

  constructor(set: readonly SetItem[], names: Names, target: Target) {
    this.items = set.map(({ columns, expr }) => {
      const several = columns.length > 1;
      const bound = several ? names.operand(expr) : names.bind(expr);
      const width = several ? names.widthOf(bound) : 1;
      if (width !== columns.length)
        throw new SqliteError(`${columns.length} columns assigned ${width} values`, "other");
      const places = columns.map((name) => {
        const place = placeOf(target, name);
        if (place === undefined) throw noSuchColumn({ table: null, name });
        if (target.generated.has(place))
          throw new SqliteError(`cannot UPDATE generated column "${target.shape.cells[place]!.name}"`, "misuse");
        return place;
      });
      return { places, expr: bound };
    });
    this.places = new Set(this.items.flatMap((item) => item.places));
  }

  /** `ctx` has the row that the values are worked out from. The last one for a column counts. */
  evaluate(ctx: EvalContext, target: Target): Changes {
    const changes = new Map<number, SqlValue>();
    for (const { places, expr } of this.items) {
      const values = places.length > 1 ? evalRow(expr, ctx) : [evalExpr(expr, ctx)];
      places.forEach((place, index) => {
        changes.set(place, target.store(place, values[index]!));
      });
    }
    return changes;
  }
}
