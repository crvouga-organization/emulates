import type { Expr } from "../ast/nodes.ts";

/**
 * Structural equality for matching WHERE expressions to index expressions. With `anyTable`, a
 * column is the same whatever its table is called, for expressions known to be about one table.
 */
export function exprEquals(left: Expr, right: Expr, anyTable = false): boolean {
  if (left.type !== right.type) return false;
  const same = (a: Expr, b: Expr): boolean => exprEquals(a, b, anyTable);
  switch (left.type) {
    case "null":
      return true;
    case "literal":
      return (
        right.type === "literal" &&
        Boolean(left.forceReal) === Boolean(right.forceReal) &&
        valuesEqual(left.value, right.value)
      );
    case "column":
      if (right.type !== "column") return false;
      // Two names of one place are the same column, such as x and t.x.
      if (left.position !== undefined && right.position !== undefined) return left.position === right.position;
      return (
        (anyTable || (left.table ?? "").toLowerCase() === (right.table ?? "").toLowerCase()) &&
        left.name.toLowerCase() === right.name.toLowerCase()
      );
    case "unary":
      return right.type === "unary" && left.op === right.op && same(left.expr, right.expr);
    case "is_bool":
      return (
        right.type === "is_bool" && left.not === right.not && left.sense === right.sense && same(left.expr, right.expr)
      );
    case "binary":
      return (
        right.type === "binary" && left.op === right.op && same(left.left, right.left) && same(left.right, right.right)
      );
    case "function":
      return (
        right.type === "function" &&
        left.name.toLowerCase() === right.name.toLowerCase() &&
        left.distinct === right.distinct &&
        argsEqual(left.args, right.args, same)
      );
    case "collate":
      return (
        right.type === "collate" &&
        left.collation.toLowerCase() === right.collation.toLowerCase() &&
        same(left.expr, right.expr)
      );
    case "cast":
      return (
        right.type === "cast" &&
        (left.typeName ?? "").toUpperCase() === (right.typeName ?? "").toUpperCase() &&
        same(left.expr, right.expr)
      );
    default:
      return JSON.stringify(left, written(anyTable)) === JSON.stringify(right, written(anyTable));
  }
}

/** Leaves out of a column where the executor found it, and its table when that does not matter. */
const written =
  (anyTable: boolean) =>
  (key: string, value: unknown): unknown => {
    if (key === "position" || key === "sourceSql" || (anyTable && key === "table")) return undefined;
    if (key === "name" && typeof value === "string") return value.toLowerCase();
    return typeof value === "bigint" ? `${value}n` : value;
  };

function argsEqual(left: Expr[] | "*", right: Expr[] | "*", same: (left: Expr, right: Expr) => boolean): boolean {
  if (left === "*" || right === "*") return left === right;
  if (left.length !== right.length) return false;
  return left.every((expr, index) => same(expr, right[index]!));
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    if (left.length !== right.length) return false;
    return left.every((byte, index) => byte === right[index]);
  }
  return false;
}
