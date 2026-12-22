import type { Expr, FrameBound, OrderByItem } from "../ast/nodes.ts";

/** `expr` with `map` applied to each expression directly inside it. A SELECT inside it is left as it is. */
export function mapChildren(expr: Expr, map: (child: Expr) => Expr): Expr {
  const maybe = (child: Expr | null): Expr | null => child && map(child);
  const ordered = (items: OrderByItem[]): OrderByItem[] => items.map((item) => ({ ...item, expr: map(item.expr) }));
  switch (expr.type) {
    case "unary":
    case "is_bool":
    case "cast":
    case "collate":
      return { ...expr, expr: map(expr.expr) };
    case "binary":
      return { ...expr, left: map(expr.left), right: map(expr.right) };
    case "between":
      return { ...expr, expr: map(expr.expr), lower: map(expr.lower), upper: map(expr.upper) };
    case "in":
      return { ...expr, expr: map(expr.expr), values: Array.isArray(expr.values) ? expr.values.map(map) : expr.values };
    case "like":
      return { ...expr, expr: map(expr.expr), pattern: map(expr.pattern), escape: maybe(expr.escape) };
    case "case":
      return {
        ...expr,
        base: maybe(expr.base),
        // biome-ignore lint/suspicious/noThenProperty: CASE WHEN/THEN AST field, not a thenable
        whens: expr.whens.map((branch) => ({ when: map(branch.when), then: map(branch.then) })),
        else: maybe(expr.else),
      };
    case "function":
    case "aggregate":
      return {
        ...expr,
        args: expr.args === "*" ? "*" : expr.args.map(map),
        orderBy: ordered(expr.orderBy),
        filter: maybe(expr.filter),
      };
    case "window": {
      const { window } = expr;
      const bound = (item: FrameBound): FrameBound => ("expr" in item ? { ...item, expr: map(item.expr) } : item);
      return {
        ...expr,
        func: mapChildren(expr.func, map) as typeof expr.func,
        window: {
          ...window,
          partitionBy: window.partitionBy.map(map),
          orderBy: ordered(window.orderBy),
          frame: window.frame && { ...window.frame, start: bound(window.frame.start), end: bound(window.frame.end) },
        },
      };
    }
    case "row":
      return { ...expr, values: expr.values.map(map) };
    default:
      return expr;
  }
}

/** Calls `visit` with each expression directly inside `expr`. */
export function eachChild(expr: Expr, visit: (child: Expr) => void): void {
  if (expr.type === "column" || expr.type === "literal" || expr.type === "parameter") return;
  if (expr.type === "binary") {
    visit(expr.left);
    visit(expr.right);
    return;
  }
  mapChildren(expr, (child) => {
    visit(child);
    return child;
  });
}

/** `expr` itself or the first expression inside it that `test` accepts. */
export function findExpr<T extends Expr>(expr: Expr, test: (expr: Expr) => expr is T): T | undefined {
  if (test(expr)) return expr;
  let found: T | undefined;
  eachChild(expr, (child) => {
    found ??= findExpr(child, test);
  });
  return found;
}

/** Whether `test` accepts `expr` or any expression inside it. */
export const someExpr = (expr: Expr, test: (expr: Expr) => boolean): boolean =>
  findExpr(expr, test as (expr: Expr) => expr is Expr) !== undefined;

/** The terms that `op` joins, from left to right. */
function terms(expr: Expr, op: "AND" | "OR"): Expr[] {
  const found: Expr[] = [];
  const pending = [expr];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (next.type === "binary" && next.op === op) pending.push(next.right, next.left);
    else found.push(next);
  }
  return found;
}

export const conjunctions = (expr: Expr): Expr[] => terms(expr, "AND");
export const disjunctions = (expr: Expr): Expr[] => terms(expr, "OR");

export const hasSubquery = (expr: Expr): boolean =>
  someExpr(
    expr,
    (item) => item.type === "subquery" || item.type === "exists" || (item.type === "in" && !Array.isArray(item.values)),
  );
