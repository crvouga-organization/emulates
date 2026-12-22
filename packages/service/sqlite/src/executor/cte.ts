import type { Cte, FromItem, SelectStmt, WithClause } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { EvalContext } from "../expressions/context.ts";
import type { CellInfo } from "../storage/row-shape.ts";
import { type SqlKey, sqlRowKey } from "../types/key.ts";
import type { SqlValue } from "../types/value.ts";
import { type CompoundOp, checkWidths, Limits, orderOfColumns, splitCompound } from "./compound.ts";
import type { ExecutionEnv, Need } from "./env.ts";
import { compareSortKeys, sortKey } from "./order.ts";
import { Relation } from "./relation.ts";

/** A table that exists only while a statement runs. */
export interface CteSource {
  /** Its columns, without working out any row. */
  describe(env: ExecutionEnv): readonly CellInfo[];
  read(env: ExecutionEnv): Relation;
  /** Its rows are the same for as long as this is. */
  readonly version: unknown;
}

/** The tables that WITH clauses declare, by lower-case name. */
export type CteScope = ReadonlyMap<string, CteSource>;

/** The scope inside a WITH clause: what is around it, and its own tables, which all see each other. */
export function declareCtes(clause: WithClause, env: ExecutionEnv, parent?: EvalContext): CteScope {
  const scope = new Map(env.ctes);
  const declared = new Set<string>();
  for (const cte of clause.ctes) {
    const key = cte.name.toLowerCase();
    if (declared.has(key)) throw new SqliteError(`duplicate WITH table name: ${cte.name}`, "other");
    declared.add(key);
    scope.set(key, new DeclaredTable(cte, scope, parent));
  }
  return scope;
}

const SEEN: Pick<DeclaredTable, "needs"> = { needs: [] };

/** What a statement needs from around its WITH clause, given what it needs inside. */
export function needsAround(clause: WithClause, scope: CteScope, needs: readonly Need[]): Need[] {
  const own = new Map<string, Pick<DeclaredTable, "needs">>();
  for (const { name } of clause.ctes) own.set(name.toLowerCase(), scope.get(name.toLowerCase()) as DeclaredTable);
  const around: Need[] = [];
  const add = (need: Need): void => {
    const table = need.type === "cte" ? own.get(need.name) : undefined;
    if (!table) around.push(need);
    else {
      own.set(need.name, SEEN);
      table.needs.forEach(add);
    }
  };
  needs.forEach(add);
  return around;
}

/** Run `run` with only the given CTEs in scope. */
export function withinCtes<T>(env: ExecutionEnv, scope: CteScope, run: () => T): T {
  const outer = env.ctes;
  env.ctes = scope;
  try {
    return run();
  } finally {
    env.ctes = outer;
  }
}

/** The recursive step of a table reads itself: the one row that is next. */
interface Recursion {
  first: SelectStmt;
  steps: readonly SelectStmt[];
  op: CompoundOp;
}

/** A table of a WITH clause. Its rows are worked out when they are first read, and then kept. */
class DeclaredTable implements CteSource {
  /** What it needs from outside itself, once it has been described. */
  readonly needs: Need[] = [];
  readonly version = this;
  private readonly key: string;
  private columns: readonly CellInfo[] | null = null;
  private rows: Relation | null = null;
  private running = false;

  constructor(
    private readonly cte: Cte,
    private readonly scope: CteScope,
    private readonly parent: EvalContext | undefined,
  ) {
    this.key = cte.name.toLowerCase();
  }

  describe(env: ExecutionEnv): readonly CellInfo[] {
    this.columns ??= this.within(env, () => {
      const recursion = this.recursion(env);
      const columns = this.named(this.describeSelect(recursion?.first ?? this.cte.select, env), env);
      if (recursion) {
        const row: CteSource = { describe: () => columns, read: () => new Relation({ columns }, []), version: null };
        this.stepping(env, row, () => {
          for (const step of recursion.steps)
            checkWidths(recursion.op, columns.length, this.describeSelect(step, env).length);
        });
      }
      return columns;
    });
    return this.columns;
  }

  read(env: ExecutionEnv): Relation {
    if (!this.rows) {
      const columns = this.describe(env);
      this.rows = this.within(env, () => {
        const recursion = this.recursion(env);
        if (recursion) return this.recurse(recursion, columns, env);
        return env.selects.run(this.cte.select, env, this.parent).as(columns);
      });
    }
    return this.rows;
  }

  private recursion(env: ExecutionEnv): Recursion | null {
    return env.plan(this.cte, () => ({ parts: splitRecursion(this.cte) })).parts;
  }

  private describeSelect(select: SelectStmt, env: ExecutionEnv): readonly CellInfo[] {
    const { columns, needs } = env.selects.describe(select, env, this.parent);
    this.needs.push(...needs.filter((need) => need.type !== "cte" || need.name !== this.key));
    return columns;
  }

  /** Run a part of the table where it was declared, whoever asks for it. */
  private within<T>(env: ExecutionEnv, run: () => T): T {
    if (this.running) throw new SqliteError(`circular reference: ${this.cte.name}`, "other");
    this.running = true;
    try {
      return withinCtes(env, this.scope, run);
    } finally {
      this.running = false;
    }
  }

  /** Run a recursive step, which sees `row` as the table. */
  private stepping<T>(env: ExecutionEnv, row: CteSource, run: () => T): T {
    return withinCtes(env, new Map(this.scope).set(this.key, row), run);
  }

  private named(columns: readonly CellInfo[], env: ExecutionEnv): readonly CellInfo[] {
    const { name, columns: names } = this.cte;
    if (!names) return columns;
    if (names.length !== columns.length)
      throw new SqliteError(`table ${name} has ${columns.length} values for ${names.length} columns`, "other");
    return env.plan(columns, () => columns.map((column, index) => ({ ...column, name: names[index]! })));
  }

  /**
   * The rows of `first`, and those that the steps make of each row in turn. A row is worked out when
   * a reader comes to it, so a query that stops early can read a recursion that has no end.
   */
  private recurse({ first, steps, op }: Recursion, columns: readonly CellInfo[], env: ExecutionEnv): Relation {
    const { cte, parent } = this;
    const order = orderOfColumns(cte.select, columns);
    const terms = order.map((item) => item.term);
    const { skip, take } = new Limits(cte.select.limit, env).read();
    const seen = op === "UNION" ? new Set<SqlKey>() : null;
    let queue: { key: SqlValue[]; values: SqlValue[] }[] = [];
    let head = 0;
    const add = (values: SqlValue[]): void => {
      if (seen) {
        const key = sqlRowKey(values);
        if (seen.has(key)) return;
        seen.add(key);
      }
      const item = {
        key: sortKey(
          order.map(({ position }) => values[position]!),
          terms,
        ),
        values,
      };
      let low = order.length > 0 ? head : queue.length;
      let high = queue.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (compareSortKeys(queue[middle]!.key, item.key, terms) <= 0) low = middle + 1;
        else high = middle;
      }
      if (low === queue.length) queue.push(item);
      else queue.splice(low, 0, item);
    };
    for (const values of env.selects.run(first, env, parent).rows) add(values);

    const advance = (current: SqlValue[]): void => {
      const row: CteSource = {
        describe: () => columns,
        read: () => new Relation({ columns }, [current]),
        version: current,
      };
      const added = this.within(env, () =>
        this.stepping(env, row, () => steps.flatMap((step) => env.selects.run(step, env, parent).rows)),
      );
      for (const values of added) add(values);
    };

    const known: SqlValue[][] = [];
    let skipped = 0;
    let last: SqlValue[] | null = null;
    return new Relation({ columns }, known, () => {
      while (known.length < take) {
        if (last) {
          advance(last);
          last = null;
        }
        const next = queue[head++];
        if (!next) return false;
        if (head > 1024 && head * 2 > queue.length) {
          queue = queue.slice(head);
          head = 0;
        }
        last = next.values;
        if (skipped < skip) skipped++;
        else {
          known.push(last);
          return true;
        }
      }
      return false;
    });
  }
}

/** The SELECTs before the first that reads the table itself, and those from there on. */
function splitRecursion({ name, select }: Cte): Recursion | null {
  const arms = splitCompound(select);
  const at = arms.findIndex(({ select: arm }) => readsTable(arm.from, name.toLowerCase()));
  const step = arms[at];
  if (at < 1 || !step || (step.op !== "UNION" && step.op !== "UNION ALL")) return null;
  if (arms.slice(at).some((arm) => arm.op !== step.op)) return null;
  const chain = (index: number): SelectStmt => {
    const next = index + 1 < at ? arms[index + 1]! : null;
    return { ...arms[index]!.select, compound: next && { op: next.op!, select: chain(index + 1) } };
  };
  return { first: chain(0), steps: arms.slice(at).map((arm) => arm.select), op: step.op };
}

function readsTable(item: FromItem | null, nameLower: string): boolean {
  if (item?.type === "join") return readsTable(item.left, nameLower) || readsTable(item.right, nameLower);
  if (item?.type === "subquery")
    return splitCompound(item.select).some((arm) => readsTable(arm.select.from, nameLower));
  return item?.type === "table" && item.schema === null && item.name.toLowerCase() === nameLower;
}
