import type { BinaryExpr, BinaryOp, Expr, InExpr, SelectStmt } from "../ast/nodes.ts";
import { outOfContext, SqliteError } from "../errors/index.ts";
import type { Relation } from "../executor/relation.ts";
import { jsonArrow } from "../functions/json.ts";
import { defaultFunctionRegistry } from "../functions/registry.ts";
import { castSqlValue } from "../functions/scalar.ts";
import {
  arithmeticValue,
  asSqlReal,
  coerceToNumberPrefix,
  integerValueSql,
  isSqlReal,
  isTruthySql,
  type SqlValue,
  storageClassOf,
  textValue,
} from "../types/value.ts";
import { callRowFunction } from "../vtable/fts/functions.ts";
import {
  affinityOf,
  type Comparison,
  compareValues,
  comparisonOf,
  comparisonsOf,
  Members,
  membershipOf,
  rememberColumns,
  resultColumns,
} from "./comparison.ts";
import type { EvalContext } from "./context.ts";
import { globMatch, likeMatch } from "./like.ts";

const COMPARISONS: ReadonlySet<BinaryOp> = new Set([
  "=",
  "==",
  "!=",
  "<>",
  "<",
  "<=",
  ">",
  ">=",
  "IS",
  "IS NOT",
  "IS DISTINCT FROM",
  "IS NOT DISTINCT FROM",
]);

function numberValue(value: SqlValue): number {
  return coerceToNumberPrefix(value);
}

function integerValue(value: SqlValue): bigint {
  return integerValueSql(value);
}

function isRealStorage(value: SqlValue): boolean {
  return storageClassOf(value) === "real" || isSqlReal(value);
}

function booleanValue(value: boolean): SqlValue {
  return value ? 1 : 0;
}

function executeSelect(ctx: EvalContext, select: SelectStmt, limit?: number): Relation {
  if (!ctx.executeSelect) throw new SqliteError("subqueries are not available in this evaluation context", "misuse");
  return ctx.executeSelect(select, limit);
}

/** A name means the nearest column that has it, from a subquery outward to the queries around it. */
function resolveColumn(ctx: EvalContext, table: string | null, name: string): SqlValue {
  for (let scope: EvalContext | undefined = ctx; scope; scope = scope.parent) {
    if (!scope.findColumn) {
      try {
        return scope.resolveColumn(table, name);
      } catch (error) {
        if (scope.parent && error instanceof SqliteError && error.category === "no_such_column") continue;
        throw error;
      }
    }
    const value = scope.findColumn(table, name);
    if (value !== undefined) return value;
  }
  return ctx.resolveColumn(table, name);
}

/** What `make` works out about a node, once per run of a statement where the context can keep it. */
function noted<T extends object>(ctx: EvalContext, node: object, make: () => T): T {
  return ctx.note ? ctx.note(node, make) : make();
}

/** What `make` works out about a node from the schema alone, once per statement where the context can keep it. */
function planned<T extends object>(ctx: EvalContext, node: object, make: () => T): T {
  return ctx.plan ? ctx.plan(node, make) : make();
}

function sqlAnd(left: SqlValue, right: () => SqlValue): SqlValue {
  const leftTruth = isTruthySql(left);
  if (leftTruth === false) return 0;
  const rightTruth = isTruthySql(right());
  if (rightTruth === false) return 0;
  if (leftTruth === null || rightTruth === null) return null;
  return 1;
}

function sqlOr(left: SqlValue, right: () => SqlValue): SqlValue {
  const leftTruth = isTruthySql(left);
  if (leftTruth === true) return 1;
  const rightTruth = isTruthySql(right());
  if (rightTruth === true) return 1;
  if (leftTruth === null || rightTruth === null) return null;
  return 0;
}

function compareResult(op: BinaryOp, left: SqlValue, right: SqlValue, how: Comparison): SqlValue {
  const order = compareValues(left, right, how);
  switch (op) {
    case "IS":
    case "IS NOT DISTINCT FROM":
      return booleanValue(order === null ? left === right : order === 0);
    case "IS NOT":
    case "IS DISTINCT FROM":
      return booleanValue(order === null ? left !== right : order !== 0);
  }
  if (order === null) return null;
  switch (op) {
    case "=":
    case "==":
      return booleanValue(order === 0);
    case "!=":
    case "<>":
      return booleanValue(order !== 0);
    case "<":
      return booleanValue(order < 0);
    case "<=":
      return booleanValue(order <= 0);
    case ">":
      return booleanValue(order > 0);
    case ">=":
      return booleanValue(order >= 0);
    default:
      throw new SqliteError(`unsupported comparison operator: ${op}`, "unsupported");
  }
}

/** The text that MATCH looks for. */
export const matchText = (value: SqlValue): string => (value === null ? "" : textValue(value));

function evalBinary(expr: BinaryExpr, ctx: EvalContext): SqlValue {
  const { op, left: leftExpr, right: rightExpr } = expr;
  if (op === "MATCH") {
    if (leftExpr.type !== "column" || !ctx.matchFts) throw outOfContext("MATCH");
    return booleanValue(ctx.matchFts(leftExpr, matchText(evalExpr(rightExpr, ctx))));
  }

  if (op === "AND") return sqlAnd(evalExpr(leftExpr, ctx), () => evalExpr(rightExpr, ctx));
  if (op === "OR") return sqlOr(evalExpr(leftExpr, ctx), () => evalExpr(rightExpr, ctx));
  const comparison = COMPARISONS.has(op);
  if (comparison && (isRow(leftExpr, ctx) || isRow(rightExpr, ctx))) return compareRowValues(expr, ctx);

  let left = evalExpr(leftExpr, ctx);
  let right = evalExpr(rightExpr, ctx);
  if (comparison)
    return compareResult(
      op,
      left,
      right,
      planned(ctx, expr, () => comparisonOf(leftExpr, rightExpr, ctx)),
    );
  if (op === "->" || op === "->>") return jsonArrow(left, right, op);
  if (op === "LIKE" || op === "NOT LIKE" || op === "GLOB" || op === "NOT GLOB") {
    if (left === null || right === null) return null;
    const matches = op.includes("LIKE")
      ? likeMatch(textValue(left), textValue(right), null, ctx.functionContext?.caseSensitiveLike === true)
      : globMatch(textValue(left), textValue(right));
    return booleanValue(op.startsWith("NOT") ? !matches : matches);
  }
  if (left === null || right === null) return null;
  if (op === "+" || op === "-" || op === "*" || op === "/" || op === "%") {
    left = arithmeticValue(left);
    right = arithmeticValue(right);
  }
  switch (op) {
    case "+":
      if (storageClassOf(left) === "integer" && storageClassOf(right) === "integer") {
        return integerArithmetic("+", left, right);
      }
      return realResult(numberValue(left) + numberValue(right));
    case "-":
      if (storageClassOf(left) === "integer" && storageClassOf(right) === "integer") {
        return integerArithmetic("-", left, right);
      }
      return realResult(numberValue(left) - numberValue(right));
    case "*":
      if (storageClassOf(left) === "integer" && storageClassOf(right) === "integer") {
        return integerArithmetic("*", left, right);
      }
      return realResult(numberValue(left) * numberValue(right));
    case "/": {
      const divisor = numberValue(right);
      if (divisor === 0) return null;
      if (storageClassOf(left) === "integer" && storageClassOf(right) === "integer") {
        if (integerValue(left) === I64_MIN && integerValue(right) === -1n) return asSqlReal(-Number(I64_MIN));
        const quotient = integerValue(left) / integerValue(right);
        return quotient <= BigInt(Number.MAX_SAFE_INTEGER) && quotient >= BigInt(Number.MIN_SAFE_INTEGER)
          ? Number(quotient)
          : quotient;
      }
      return realResult(numberValue(left) / divisor);
    }
    case "%": {
      const divisor = integerValue(right);
      if (divisor === 0n) return null;
      const remainder = integerValue(left) % divisor;
      if (isRealStorage(left) || isRealStorage(right)) {
        return asSqlReal(Number(remainder));
      }
      return safeIntegerResult(remainder);
    }
    case "||":
      return textValue(left) + textValue(right);
    case "&":
      return safeIntegerResult(integerValue(left) & integerValue(right));
    case "|":
      return safeIntegerResult(integerValue(left) | integerValue(right));
    case "<<":
      return shiftInteger(left, right, true);
    case ">>":
      return shiftInteger(left, right, false);
    case "IN":
    case "NOT IN":
      throw new SqliteError(`${op} requires an IN expression node`, "misuse");
    default:
      throw new SqliteError(`unsupported binary operator: ${op}`, "unsupported");
  }
}

function realResult(value: number): SqlValue {
  return Number.isNaN(value) ? null : asSqlReal(value);
}

function shiftInteger(left: SqlValue, right: SqlValue, leftward: boolean): SqlValue {
  let count = integerValue(right);
  if (count < 0n) {
    count = -count;
    leftward = !leftward;
  }
  const value = integerValue(left);
  if (count >= 64n) return !leftward && value < 0n ? -1 : 0;
  return safeIntegerResult(leftward ? BigInt.asIntN(64, value << count) : value >> count);
}

function safeIntegerResult(value: bigint): number | bigint {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value;
}

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

function integerArithmetic(op: "+" | "-" | "*", left: SqlValue, right: SqlValue): SqlValue {
  const a = integerValue(left);
  const b = integerValue(right);
  const result = op === "+" ? a + b : op === "-" ? a - b : a * b;
  if (result < I64_MIN || result > I64_MAX) {
    return asSqlReal(Number(result));
  }
  return safeIntegerResult(result);
}

/** Whether an operand is several values side by side, written out or from a subquery. */
const isRow = (expr: Expr, ctx: EvalContext): boolean =>
  expr.type === "row" || (expr.type === "subquery" && resultColumns(expr, ctx).length > 1);

/** The values of a row value, or of the first row of a subquery that stands for one. */
export function evalRow(expr: Expr, ctx: EvalContext): readonly SqlValue[] {
  if (expr.type === "row") return expr.values.map((value) => evalExpr(value, ctx));
  if (expr.type !== "subquery") throw new SqliteError("row value misused", "misuse");
  const result = executeSelect(ctx, expr.select, 1);
  rememberColumns(expr, result.columns, ctx);
  return result.rows[0] ?? result.columns.map(() => null);
}

function compareRowValues(expr: BinaryExpr, ctx: EvalContext): SqlValue {
  const { op } = expr;
  const left = evalRow(expr.left, ctx);
  const right = evalRow(expr.right, ctx);
  if (left.length !== right.length) throw new SqliteError("row value misused", "misuse");
  const how = planned(ctx, expr, () => comparisonsOf(expr.left, expr.right, ctx));
  const last = left.length - 1;
  switch (op) {
    case "IS":
    case "IS NOT DISTINCT FROM":
      return booleanValue(left.every((value, index) => compareResult("IS", value, right[index]!, how[index]!) === 1));
    case "IS NOT":
    case "IS DISTINCT FROM":
      return booleanValue(
        left.some((value, index) => compareResult("IS NOT", value, right[index]!, how[index]!) === 1),
      );
    case "=":
    case "==":
    case "!=":
    case "<>": {
      let unknown = false;
      for (let index = 0; index <= last; index++) {
        const order = compareValues(left[index]!, right[index]!, how[index]!);
        if (order === null) unknown = true;
        else if (order !== 0) return booleanValue(op === "!=" || op === "<>");
      }
      return unknown ? null : booleanValue(op === "=" || op === "==");
    }
    default: {
      // The first pair that is not equal decides, and an unknown pair leaves the rest undecided.
      for (let index = 0; index < last; index++) {
        const order = compareValues(left[index]!, right[index]!, how[index]!);
        if (order === null) return null;
        if (order !== 0) return booleanValue(op.startsWith("<") ? order < 0 : order > 0);
      }
      return compareResult(op, left[last]!, right[last]!, how[last]!);
    }
  }
}

function evalIn(expr: InExpr, ctx: EvalContext): SqlValue {
  const { expr: needle, values } = expr;
  const needles = needle.type === "row" ? needle.values : [needle];
  const row = needles.map((part) => evalExpr(part, ctx));
  let members: Members;
  if (Array.isArray(values)) {
    const make = (): Members =>
      new Members(
        values.map((value) => {
          if (needle.type !== "row") return [evalExpr(value, ctx)];
          if (value.type !== "row" || value.values.length !== row.length)
            throw new SqliteError("row value misused", "misuse");
          return value.values.map((part) => evalExpr(part, ctx));
        }),
        needles.map((part) => membershipOf(part, undefined, ctx)),
      );
    const list = planned(ctx, expr, () => ({ constant: values.every(isConstant) }));
    members = list.constant ? noted(ctx, values, make) : make();
  } else {
    const result = executeSelect(ctx, values);
    if (result.columns.length !== row.length)
      throw new SqliteError(`sub-select returns ${result.columns.length} columns - expected ${row.length}`, "other");
    members = result.lookup(
      "members",
      () =>
        new Members(
          result.rows,
          needles.map((part, index) => membershipOf(part, result.columns[index]!, ctx)),
        ),
    );
  }
  const found = members.includes(row);
  return found === null ? null : booleanValue(found !== expr.not);
}

/** Whether the value is written in the statement or bound to it, and so the same for every row. */
function isConstant(expr: Expr): boolean {
  if (expr.type === "row") return expr.values.every(isConstant);
  if (expr.type === "unary") return isConstant(expr.expr);
  return expr.type === "literal" || expr.type === "null" || expr.type === "parameter";
}

/**
 * Evaluate a parsed SQL expression against `ctx` (columns, parameters, functions).
 *
 * @param expr - Expression AST node from {@link parse}.
 * @param ctx - Column / parameter / function resolution.
 */
export function evalExpr(expr: Expr, ctx: EvalContext): SqlValue {
  switch (expr.type) {
    case "literal": {
      if (expr.forceReal && typeof expr.value === "number") {
        return asSqlReal(expr.value);
      }
      // Mutable result bytes must never alias a prepared statement's literal.
      return expr.value instanceof Uint8Array ? expr.value.slice() : expr.value;
    }
    case "null":
      return null;
    case "column":
      return expr.position !== undefined && ctx.at ? ctx.at(expr.position) : resolveColumn(ctx, expr.table, expr.name);
    case "parameter":
      return ctx.getParameter(expr.name);
    case "collate":
      return evalExpr(expr.expr, ctx);
    case "unary": {
      const value = evalExpr(expr.expr, ctx);
      if (expr.op === "NOT") {
        const truth = isTruthySql(value);
        return truth === null ? null : booleanValue(!truth);
      }
      if (value === null) return null;
      if (expr.op === "+") return value;
      if (expr.op === "-") {
        const numeric = arithmeticValue(value);
        if (storageClassOf(numeric) === "integer") return integerArithmetic("-", 0, numeric);
        return realResult(-numberValue(numeric));
      }
      return ~integerValue(value);
    }
    case "is_bool": {
      const truth = isTruthySql(evalExpr(expr.expr, ctx));
      if (!expr.not && expr.sense) return booleanValue(truth === true);
      if (!expr.not && !expr.sense) return booleanValue(truth === false);
      if (expr.not && expr.sense) return booleanValue(truth !== true);
      return booleanValue(truth !== false);
    }
    case "binary":
      return evalBinary(expr, ctx);
    case "between": {
      const value = evalExpr(expr.expr, ctx);
      const lower = evalExpr(expr.lower, ctx);
      const how = planned(ctx, expr, () => ({
        lower: comparisonOf(expr.expr, expr.lower, ctx),
        upper: comparisonOf(expr.expr, expr.upper, ctx),
      }));
      const result = sqlAnd(compareResult(">=", value, lower, how.lower), () =>
        compareResult("<=", value, evalExpr(expr.upper, ctx), how.upper),
      );
      if (result === null) return null;
      return expr.not ? booleanValue(result === 0) : result;
    }
    case "in":
      return evalIn(expr, ctx);
    case "like": {
      const value = evalExpr(expr.expr, ctx);
      const pattern = evalExpr(expr.pattern, ctx);
      const escape = expr.escape === null ? null : evalExpr(expr.escape, ctx);
      if (value === null || pattern === null || (escape === null && expr.escape !== null)) return null;
      const match =
        expr.op === "LIKE"
          ? likeMatch(
              textValue(value),
              textValue(pattern),
              escape === null ? null : textValue(escape),
              ctx.functionContext?.caseSensitiveLike === true,
            )
          : globMatch(textValue(value), textValue(pattern));
      return booleanValue(expr.not ? !match : match);
    }
    case "case": {
      if (expr.base === null) {
        for (const branch of expr.whens) {
          if (isTruthySql(evalExpr(branch.when, ctx)) === true) return evalExpr(branch.then, ctx);
        }
      } else {
        const base = evalExpr(expr.base, ctx);
        for (const branch of expr.whens) {
          const { base: baseExpr } = expr;
          const when = evalExpr(branch.when, ctx);
          const how = planned(ctx, branch, () => comparisonOf(baseExpr, branch.when, ctx));
          if (compareValues(base, when, how) === 0) return evalExpr(branch.then, ctx);
        }
      }
      return expr.else === null ? null : evalExpr(expr.else, ctx);
    }
    case "cast":
      return castSqlValue(evalExpr(expr.expr, ctx), expr.typeName);
    case "function": {
      if (expr.args === "*") throw new SqliteError(`wrong number of arguments to function ${expr.name}()`, "misuse");
      if (expr.ofRow) {
        const [table, ...args] = expr.args;
        if (table?.type !== "column" || !ctx.fullTextRow) throw outOfContext(expr.name);
        const row = ctx.fullTextRow(table);
        return callRowFunction(
          expr.name,
          row,
          args.map((arg) => evalExpr(arg, ctx)),
        );
      }
      const name = expr.name.toLowerCase();
      if (name === "raise") {
        evalRaiseFunction(expr.args, ctx);
        throw new SqliteError("RAISE() did not abort execution", "misuse");
      }
      if (name === "typeof" && expr.args.length === 1 && expr.args[0]?.type === "column") {
        const value = evalExpr(expr.args[0], ctx);
        // A REAL column may hold a plain number, which alone cannot tell 1.0 from 1.
        return typeof value === "number" && affinityOf(expr.args[0], ctx) === "REAL" ? "real" : storageClassOf(value);
      }
      if (name === "iif" || name === "if") {
        if (expr.args.length < 2)
          throw new SqliteError(`wrong number of arguments to function ${expr.name}()`, "other");
        for (let i = 0; i + 1 < expr.args.length; i += 2) {
          if (isTruthySql(evalExpr(expr.args[i]!, ctx)) === true) return evalExpr(expr.args[i + 1]!, ctx);
        }
        return expr.args.length % 2 ? evalExpr(expr.args[expr.args.length - 1]!, ctx) : null;
      }
      const fn = (ctx.functions ?? defaultFunctionRegistry).lookupScalar(expr.name);
      if (!fn) throw new SqliteError(`no such function: ${expr.name}`, "other");
      return fn(
        expr.args.map((arg) => evalExpr(arg, ctx)),
        ctx.functionContext ?? {},
      );
    }
    case "exists":
      return booleanValue(executeSelect(ctx, expr.select, 1).rows.length > 0 !== expr.not);
    case "subquery": {
      const result = executeSelect(ctx, expr.select, 1);
      if (result.columns.length > 1) throw new SqliteError("sub-select returns more than 1 column", "other");
      rememberColumns(expr, result.columns, ctx);
      return result.rows[0]?.[0] ?? null;
    }
    case "aggregate":
    case "window": {
      const value = ctx.computed?.get(expr);
      if (value !== undefined) return value;
      const [kind, { name }] = expr.type === "window" ? ["window", expr.func] : ["aggregate", expr];
      throw new SqliteError(`misuse of ${kind} function ${name}()`, "misuse");
    }
    case "row":
      throw new SqliteError("row value cannot be used as a scalar value", "misuse");
  }
}

function evalRaiseFunction(args: Expr[], ctx: EvalContext): never {
  if (!ctx.raise) throw new SqliteError("RAISE() may only be used within a trigger-program", "other");
  if (args.length < 1 || args.length > 2) {
    throw new SqliteError("wrong number of arguments to function RAISE()", "misuse");
  }
  const action = raiseActionName(args[0]!);
  if (!action) throw new SqliteError("bad argument to RAISE()", "other");
  let message: string | undefined;
  if (args.length === 2) {
    const value = evalExpr(args[1]!, ctx);
    message = value === null ? undefined : String(value);
  }
  ctx.raise(action, message);
  throw new SqliteError(message ?? "RAISE", "other");
}

function raiseActionName(expr: Expr): "IGNORE" | "ABORT" | "FAIL" | "ROLLBACK" | null {
  if (expr.type === "column" && expr.table === null) {
    const name = expr.name.toUpperCase();
    if (name === "IGNORE" || name === "ABORT" || name === "FAIL" || name === "ROLLBACK") return name;
  }
  if (expr.type === "literal" && typeof expr.value === "string") {
    const name = expr.value.toUpperCase();
    if (name === "IGNORE" || name === "ABORT" || name === "FAIL" || name === "ROLLBACK") return name;
  }
  return null;
}
