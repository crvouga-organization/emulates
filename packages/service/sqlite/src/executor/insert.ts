import type { Expr, IndexedColumn, InsertStmt } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import { exprEquals } from "../expressions/equals.ts";
import { evalExpr } from "../expressions/eval.ts";
import { hasSubquery } from "../expressions/walk.ts";
import { splitQualifiedName } from "../storage/database-state.ts";
import { type Row, type Rowid, rowidOf } from "../storage/row.ts";
import { ROWID, RowShape, starLists } from "../storage/row-shape.ts";
import { integerResult, integerValueSql, isTruthySql, type SqlValue } from "../types/value.ts";
import { ordinal } from "./compound.ts";
import type { ExecutionEnv } from "./env.ts";
import type { Policy } from "./journal.ts";
import { Names } from "./names.ts";
import type { ResultSet } from "./result.ts";
import { Returning } from "./returning.ts";
import { JoinedRow, type JoinedShape, joinShapes } from "./rows.ts";
import type { UniqueKey } from "./rules.ts";
import { type Outcome, writeStatement } from "./statement.ts";
import { Assignments, placeOf, type Target, targetOf, type Written } from "./target.ts";
import { ViewWriter } from "./view-writer.ts";
import { Writer } from "./writer.ts";

const POLICIES: Record<InsertStmt["mode"], Policy | null> = {
  insert: null,
  replace: "replace",
  insert_or_replace: "replace",
  insert_or_ignore: "ignore",
  insert_or_abort: "abort",
  insert_or_rollback: "rollback",
  insert_or_fail: "fail",
};

export function executeInsert(stmt: InsertStmt, env: ExecutionEnv): ResultSet {
  return writeStatement(stmt, env, () => {
    const target = targetOf(stmt.table, "INSERT", env);
    const plan = env.plan(stmt, () => new InsertPlan(stmt, target, env));
    const policy = env.policy ?? POLICIES[stmt.mode];
    if (target instanceof Writer) target.check("INSERT");
    const write = ({ written }: Outcome): void => {
      const rows = plan.read(env);
      env.writing(() => {
        const inserter = target instanceof Writer ? new Inserter(target, plan, env) : null;
        for (const source of rows)
          (inserter ?? (target as Exclude<Target, Writer>)).insert(plan.given, source, policy, written);
        inserter?.finish();
      });
    };
    return { target, returning: plan.returning, write };
  });
}

/** An ON CONFLICT clause. */
interface Upsert {
  /** What it is about when another row has the same. */
  keys: readonly UniqueKey[];
  /** What it makes of that row, or null for DO NOTHING. */
  update: { assignments: Assignments; where: Expr | null } | null;
}

/** What an INSERT does, as far as its text and the schema say. */
class InsertPlan {
  /** Which value of a source row each column gets, by the place of the column. */
  readonly given: ReadonlyMap<number, number>;
  readonly returning: Returning | null;
  readonly upserts: readonly Upsert[];
  /** The unique keys of the table, in the order to look for rows that have the same. */
  readonly keys: readonly UniqueKey[];
  /** The rows that ON CONFLICT DO UPDATE reads: the one there is, and the one that was not inserted. */
  readonly both: JoinedShape | null = null;
  private readonly values: readonly (readonly Expr[])[] | null;
  private readonly nested: boolean;

  constructor(
    private readonly stmt: InsertStmt,
    target: Target,
    env: ExecutionEnv,
  ) {
    const { columns, values, select, upsert, returning } = stmt;
    if (values?.some((row) => row.length !== values[0]!.length))
      throw new SqliteError("all VALUES must have the same number of terms", "other");
    const { name, shape, generated } = target;
    if (target instanceof ViewWriter) target.check();
    const listed =
      columns ??
      shape.cells.filter((cell, place) => starLists(cell, null) && !generated.has(place)).map((cell) => cell.name);
    this.given = givenTo(target, listed);

    const names = new Names(env, env.createCursor(new RowShape([])));
    this.values = values?.map((row) => row.map((expr) => names.bind(expr))) ?? null;
    this.nested = this.values?.some((row) => row.some(hasSubquery)) ?? true;
    const width = values ? values[0]!.length : env.selects.describe(select!, env).columns.length;
    if (width !== listed.length)
      throw new SqliteError(
        columns
          ? `${width} values for ${listed.length} columns`
          : `table ${name} has ${listed.length} columns but ${width} values were supplied`,
        "other",
      );

    this.upserts = [];
    this.keys = [];
    if (target instanceof Writer) {
      const { keys } = target.rules;
      if (upsert) {
        const { cells, rowidAt } = target.table.shape("excluded");
        const excluded = new RowShape(
          cells.map((cell) => ({ ...cell, qualifiedOnly: true })),
          rowidAt,
        );
        const { schema } = splitQualifiedName(stmt.table);
        this.both = joinShapes([target.table.shape(stmt.alias ?? name, target.db.schemaOf(name, schema)), excluded]);
        this.upserts = upsertsOf(stmt, target, new Names(env, env.createCursor(this.both)), env);
      }
      this.keys = [...new Set([...this.upserts.flatMap((clause) => clause.keys), ...keys])];
    } else if (upsert)
      throw new SqliteError(
        target instanceof ViewWriter ? "cannot UPSERT a view" : `UPSERT not implemented for virtual table "${name}"`,
        "other",
      );
    this.returning = returning.length > 0 ? new Returning(returning, target, env) : null;
  }

  /** All rows that the statement gives, before it writes any. */
  read(env: ExecutionEnv): readonly (readonly SqlValue[])[] {
    const { values } = this;
    if (!values) return env.reading(() => env.selects.run(this.stmt.select!, env).rows);
    const ctx = env.createEvalContext();
    const read = (): SqlValue[][] => values.map((row) => row.map((expr) => evalExpr(expr, ctx)));
    return this.nested ? env.reading(read) : read();
  }
}

function givenTo(target: Target, columns: readonly string[]): Map<number, number> {
  const { name, shape, generated } = target;
  const alias = target instanceof Writer ? target.rules.alias : null;
  const given = new Map<number, number>();
  columns.forEach((column, index) => {
    const place = placeOf(target, column);
    if (place === undefined) throw new SqliteError(`table ${name} has no column named ${column}`, "other");
    if (generated.has(place))
      throw new SqliteError(`cannot INSERT into generated column "${shape.cells[place]!.name}"`, "misuse");
    // The last value for the rowid counts, but the first for any other column.
    if (place === ROWID || place === alias) given.set(ROWID, index);
    else if (!given.has(place)) given.set(place, index);
  });
  return given;
}

function upsertsOf(stmt: InsertStmt, writer: Writer, names: Names, env: ExecutionEnv): Upsert[] {
  const upserts: Upsert[] = [];
  for (let clause = stmt.upsert; clause; clause = clause.next ?? null) {
    const { targetExprs, targetWhere, action } = clause;
    const keys = targetExprs ? keysNamed(targetExprs, targetWhere, writer, env) : writer.rules.keys;
    if (keys.length === 0 && targetExprs) {
      const which = stmt.upsert!.next ? `${ordinal(upserts.length + 1)} ` : "";
      throw new SqliteError(`${which}ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint`, "other");
    }
    const update =
      action === "nothing"
        ? null
        : {
            assignments: new Assignments(action.set, names, writer),
            where: action.where && names.bind(action.where),
          };
    upserts.push({ keys, update });
  }
  return upserts;
}

/** The unique keys of a table that ON CONFLICT (...) names. */
function keysNamed(targets: readonly Expr[], where: Expr | null, writer: Writer, env: ExecutionEnv): UniqueKey[] {
  const { shape, rules } = writer;
  const names = new Names(env, env.createCursor(shape));
  const named = targets.map((expr) => names.bind(expr));
  const condition = where && names.bind(where);
  const isRowid = (place: number | undefined): boolean => place === shape.rowidAt || place === rules.alias;
  const isNamed = (column: IndexedColumn): boolean => {
    const expr = names.bind(column.expr ?? { type: "column", table: null, name: column.name });
    return named.some((target) => {
      const plain = target.type === "collate" ? target.expr : target;
      const collated =
        target.type !== "collate" || target.collation.toLowerCase() === (column.collate ?? "binary").toLowerCase();
      if (exprEquals(target, expr) || (collated && exprEquals(plain, expr))) return true;
      return plain.type === "column" && expr.type === "column" && isRowid(plain.position) && isRowid(expr.position);
    });
  };
  return rules.keys.filter(({ index, columns }) => {
    if (columns.length !== named.length || !columns.every(isNamed)) return false;
    return !index?.where || (condition !== null && exprEquals(names.bind(index.where), condition));
  });
}

/** Adds rows to a table, unless ON CONFLICT or OR says otherwise. */
class Inserter {
  private readonly sequence: Sequence | null;

  constructor(
    private readonly writer: Writer,
    private readonly plan: InsertPlan,
    private readonly env: ExecutionEnv,
  ) {
    const counts = writer.table.columns.some((column) => column.autoincrement);
    this.sequence = counts ? new Sequence(writer, env) : null;
  }

  insert(
    given: ReadonlyMap<number, number>,
    source: readonly SqlValue[],
    policy: Policy | null,
    written: Written,
  ): void {
    const { plan, sequence } = this;
    const writer = this.writer;
    const { table, rules } = writer;
    const { alias } = rules;
    const values = table.columns.map((column, offset) => {
      const index = given.get(offset);
      if (index !== undefined) return writer.store(offset, source[index]!);
      return column.generated || offset === alias ? null : writer.defaultOf(offset);
    });
    const index = given.get(ROWID);
    const wanted = index === undefined ? null : rowidOf(source[index]!);
    const withRowid = (rowid: Rowid): Row => {
      if (alias !== null) values[alias] = rowid;
      return { rowid, values };
    };
    const triggers = rules.triggers.on("INSERT");
    if (triggers.has("BEFORE") && !triggers.fire("BEFORE", null, writer.seen(withRowid(wanted ?? -1)), policy)) return;

    const row = withRowid(wanted ?? table.newRowid());
    sequence?.use(row.rowid);
    if (!writer.admit(row, policy)) return;
    for (const key of plan.keys) {
      const other = writer.holder(key, row);
      if (!other) continue;
      const clause = plan.upserts.find((upsert) => upsert.keys.includes(key));
      if (clause) this.upsert(clause, other, row, written);
      if (clause || !writer.resolve(key, other, policy)) return;
    }
    writer.add(row, policy, written);
  }

  private upsert({ update }: Upsert, other: Row, row: Row, written: Written): void {
    if (!update) return;
    const writer = this.writer;
    const rows = [writer.complete(other), writer.complete(row)];
    const ctx = this.env.createEvalContext(new JoinedRow(this.plan.both!, rows));
    if (update.where && isTruthySql(evalExpr(update.where, ctx)) !== true) return;
    writer.update(other, update.assignments.evaluate(ctx, writer), "abort", written);
  }

  finish(): void {
    this.sequence?.finish();
  }
}

/**
 * The greatest rowid that an AUTOINCREMENT table has had, which none after it is below. SQLite keeps
 * it in a table that statements can change too.
 */
class Sequence {
  private readonly name: string;
  private readonly writer: Writer;
  private readonly row: Row | undefined;
  private readonly before: bigint;
  private greatest: bigint;

  constructor({ table, db }: Writer, env: ExecutionEnv) {
    this.name = table.name;
    this.writer = new Writer(env, db, "sqlite_sequence");
    for (const row of this.writer.table.scan()) if (!this.row && row.values[0] === table.name) this.row = row;
    this.before = integerValueSql(this.row?.values[1] ?? null);
    this.greatest = this.before;
    table.resetAutoincrement(this.greatest);
  }

  use(rowid: Rowid): void {
    const used = BigInt(rowid);
    if (used > this.greatest) this.greatest = used;
  }

  finish(): void {
    const { row, writer, greatest } = this;
    if (row && greatest === this.before) return;
    const seq = integerResult(greatest);
    if (row) writer.write(row, { rowid: row.rowid, values: [row.values[0]!, seq] });
    else writer.write(null, { rowid: writer.table.newRowid(), values: [this.name, seq] });
  }
}
