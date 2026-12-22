import type { CreateTriggerStmt, DropTriggerStmt, Expr } from "../ast/nodes.ts";
import { SqliteError, TriggerRaiseError } from "../errors/index.ts";
import { evalExpr } from "../expressions/eval.ts";
import { assertSchemaFunctionsSafe } from "../functions/schema-safety.ts";
import { normalizeMasterSql } from "../schema/master-sql.ts";
import { type DatabaseState, splitQualifiedName, type TriggerInfo } from "../storage/database-state.ts";
import type { Row } from "../storage/row.ts";
import { type CellInfo, RowShape } from "../storage/row-shape.ts";
import { isTruthySql, type SqlValue } from "../types/value.ts";
import type { ExecutionEnv } from "./env.ts";
import { executeStatement } from "./execute.ts";
import type { Policy } from "./journal.ts";
import { Names } from "./names.ts";
import { emptyResult, type ResultSet } from "./result.ts";
import { JoinedRow, type JoinedShape, joinShapes } from "./rows.ts";

export function executeCreateTrigger(stmt: CreateTriggerStmt, env: ExecutionEnv): ResultSet {
  const { schema, bare } = splitQualifiedName(stmt.name);
  const target = schema !== null ? env.state.databaseForSchema(schema, stmt.name) : env.state;
  const existing = target.triggers.get(bare.toLowerCase());
  if (existing && stmt.ifNotExists) {
    return emptyResult(0, env.state.lastInsertRowid);
  }

  const tableKey = splitQualifiedName(stmt.table).bare.toLowerCase();
  const isView = target.views.has(tableKey);
  const isTable = target.tables.has(tableKey);
  if (stmt.timing === "INSTEAD") {
    if (!isView) throw new SqliteError(`cannot create INSTEAD OF trigger on table: ${stmt.table}`, "other");
  } else if (isView) {
    throw new SqliteError(`cannot create ${stmt.timing} trigger on view: ${stmt.table}`, "other");
  } else if (!isTable) {
    throw new SqliteError(`no such table: ${stmt.table}`, "no_such_table");
  }

  if (existing) throw new SqliteError(`object already exists: ${bare}`, "other");

  target.createTrigger({
    name: bare,
    tableName: splitQualifiedName(stmt.table).bare,
    timing: stmt.timing,
    event: stmt.event,
    when: stmt.when,
    forEachRow: stmt.forEachRow,
    body: stmt.body,
    updateColumns: stmt.updateColumns,
    originalSql: env.statementSql ? normalizeMasterSql(env.statementSql) : null,
  });
  return emptyResult(0, env.state.lastInsertRowid);
}

export function executeDropTrigger(stmt: DropTriggerStmt, env: ExecutionEnv): ResultSet {
  env.state.dropTrigger(stmt.name, stmt.ifExists);
  return emptyResult(0, env.state.lastInsertRowid);
}

type Event = TriggerInfo["event"];
type Timing = TriggerInfo["timing"];

/** The columns that an UPDATE sets, by their place in a row, and what to. */
export type Changes = ReadonlyMap<number, SqlValue>;

/** The triggers of a table or view. */
export class Triggers {
  private readonly own: readonly TriggerInfo[];
  private readonly known = new Map<Event, EventTriggers>();

  constructor(
    db: DatabaseState,
    name: string,
    private readonly shape: RowShape,
    private readonly env: ExecutionEnv,
  ) {
    this.own = [...db.triggers.values()].filter((trigger) => trigger.tableName.toLowerCase() === name.toLowerCase());
  }

  /** Those for one kind of write. */
  on(event: Event): EventTriggers {
    let triggers = this.known.get(event);
    if (!triggers) {
      const own = this.own.filter((trigger) => trigger.event === event);
      triggers = new EventTriggers(event, own, this.shape, this.env);
      this.known.set(event, triggers);
    }
    return triggers;
  }
}

interface Trigger {
  info: TriggerInfo;
  when: Expr | null;
  /** The columns of UPDATE OF, by their place in a row. */
  watched: ReadonlySet<number> | null;
}

class EventTriggers {
  /** The newest first, as SQLite fires them. */
  private readonly triggers: readonly Trigger[];
  private readonly shape: JoinedShape;

  constructor(
    event: Event,
    triggers: readonly TriggerInfo[],
    { cells, rowidAt }: RowShape,
    private readonly env: ExecutionEnv,
  ) {
    const rows =
      triggers.length === 0 ? [] : event === "UPDATE" ? ["old", "new"] : [event === "INSERT" ? "new" : "old"];
    // Only OLD.x and NEW.x mean a column of the row. A bare x does not.
    const as = (table: string): CellInfo[] =>
      cells.map((cell) => ({ ...cell, table, tableLower: table, qualifiedOnly: true }));
    this.shape = joinShapes(rows.map((name) => new RowShape(as(name), rowidAt)));
    this.triggers = triggers
      .map((info) => {
        assertSchemaFunctionsSafe(info.when);
        assertSchemaFunctionsSafe(info.body);
        const when = info.when && env.alone(() => new Names(env, env.createCursor(this.shape)).bind(info.when!));
        const watched =
          info.updateColumns &&
          new Set(
            info.updateColumns.map((name) => cells.findIndex((cell) => cell.name.toLowerCase() === name.toLowerCase())),
          );
        return { info, when, watched };
      })
      .reverse();
  }

  /** Whether any fires at this time, for an update of the columns in `changes`. */
  has(timing: Timing, changes?: Pick<Changes, "keys">): boolean {
    return this.triggers.some((trigger) => trigger.info.timing === timing && isWatched(trigger, changes));
  }

  /**
   * Runs those for one row. `policy` is what the statement that writes it says about conflicts, if
   * it says anything. Returns false when one of them says RAISE(IGNORE), which leaves the row as it is.
   */
  fire(timing: Timing, old: Row | null, now: Row | null, policy: Policy | null, changes?: Changes): boolean {
    const scope = new JoinedRow(this.shape, old && now ? [old, now] : [old ?? now]);
    for (const trigger of this.triggers) {
      if (trigger.info.timing !== timing || !isWatched(trigger, changes)) continue;
      if (!this.env.within(scope, policy, () => this.run(trigger))) return false;
    }
    return true;
  }

  private run({ info, when }: Trigger): boolean {
    const env = this.env;
    const { state } = env;
    const { active } = env.journal!;
    if (when && isTruthySql(evalExpr(when, env.createEvalContext(env.triggerScope))) !== true) return true;
    if (active.has(info) && !state.recursiveTriggers) return true;
    const { lastInsertRowid, changes } = state;
    const outermost = !active.has(info);
    active.add(info);
    try {
      for (const statement of info.body) executeStatement(statement, env);
      return true;
    } catch (error) {
      if (error instanceof TriggerRaiseError && error.action === "IGNORE") return false;
      throw error;
    } finally {
      if (outermost) active.delete(info);
      state.lastInsertRowid = lastInsertRowid;
      state.changes = changes;
    }
  }
}

function isWatched({ watched }: Trigger, changes: Pick<Changes, "keys"> | undefined): boolean {
  if (!watched || !changes) return true;
  for (const offset of changes.keys()) if (watched.has(offset)) return true;
  return false;
}
