import { SqliteError } from "../errors/index.ts";
import type { DatabaseState, TriggerInfo, ViewInfo } from "../storage/database-state.ts";
import type { Row } from "../storage/row.ts";
import { RowShape } from "../storage/row-shape.ts";
import { type SqlValue, unwrapSqlValue } from "../types/value.ts";
import type { ExecutionEnv } from "./env.ts";
import type { Policy } from "./journal.ts";
import { columnsOfView } from "./source.ts";
import type { Written } from "./target.ts";
import { type Changes, Triggers } from "./triggers.ts";

/** Writes to a view by the INSTEAD OF triggers it has. No row of it counts as changed. */
export class ViewWriter {
  readonly name: string;
  readonly shape: RowShape;
  readonly generated: ReadonlySet<number> = new Set();
  private readonly triggers: Triggers;

  constructor(
    view: ViewInfo,
    private readonly event: TriggerInfo["event"],
    db: DatabaseState,
    env: ExecutionEnv,
  ) {
    const { name } = view;
    this.name = name;
    const plan = env.plan(view, () => {
      const cells = columnsOfView(view, env).map((cell) => ({ ...cell, table: name, tableLower: name.toLowerCase() }));
      const shape = new RowShape(cells);
      return { shape, triggers: new Triggers(db, name, shape, env) };
    });
    this.shape = plan.shape;
    this.triggers = plan.triggers;
  }

  /** Throws when the view has no trigger for what a statement does. */
  check(places?: Pick<Changes, "keys">): void {
    if (!this.triggers.on(this.event).has("INSTEAD", places))
      throw new SqliteError(`cannot modify ${this.name} because it is a view`, "other");
  }

  store(_place: number, value: SqlValue): SqlValue {
    return unwrapSqlValue(value);
  }

  current(row: Row): Row {
    return row;
  }

  complete(row: Row): Row {
    return row;
  }

  insert(
    given: ReadonlyMap<number, number>,
    source: readonly SqlValue[],
    policy: Policy | null,
    written: Written,
  ): void {
    const values = this.shape.cells.map((_, place) => {
      const index = given.get(place);
      return index === undefined ? null : unwrapSqlValue(source[index]!);
    });
    const row = { rowid: -1, values };
    this.fire(null, row, row, policy, written);
  }

  update(row: Row, changes: Changes, policy: Policy | null, written: Written): void {
    const after = { rowid: row.rowid, values: row.values.slice() };
    for (const [place, value] of changes) after.values[place] = value;
    this.fire(row, after, after, policy, written, changes);
  }

  delete(row: Row, policy: Policy | null, written: Written): void {
    this.fire(row, null, row, policy, written);
  }

  private fire(
    old: Row | null,
    now: Row | null,
    result: Row,
    policy: Policy | null,
    written: Written,
    changes?: Changes,
  ): void {
    if (this.triggers.on(this.event).fire("INSTEAD", old, now, policy, changes)) written(result);
  }
}
