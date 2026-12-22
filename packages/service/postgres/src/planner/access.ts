import type { Expr } from "../ast/nodes.ts";
import type { EngineCtx } from "../expressions/context.ts";
import { type Key, keysAgree, valueKey, valuesKey } from "../indexes/keys.ts";
import type { DatabaseState } from "../storage/database-state.ts";
import { castTo, isTextType, unifyTypes } from "../types/cast.ts";
import { resolveCollation } from "../types/collation.ts";
import { type Numeric, numericToBigInt } from "../types/numeric.ts";
import { type Datum, type TypedValue, type TypeId, tv, UNKNOWN } from "../types/value.ts";

/** The conditions that have to hold for `expr` to: its operands when it is an AND, however deep. */
export function conjunctions(expr: Expr): Expr[] {
  if (expr.type === "binop" && expr.op === "and") {
    return [...conjunctions(expr.left), ...conjunctions(expr.right)];
  }
  return [expr];
}

/** What decides how a value is compared. */
export interface Comparand {
  readonly type: TypeId;
  readonly collation?: string | undefined;
}

/** Types without an equality operator, or whose equal values may have different keys. */
const WITHOUT_KEYS: ReadonlySet<TypeId> = new Set([UNKNOWN, "json", "record", "vector"]);

/**
 * The type `=` compares two values in, when equal values converted to it always have the same key, so that
 * a lookup by key misses none. Null when only the operator can tell.
 */
export function equalityType(state: DatabaseState, a: Comparand, b: Comparand): TypeId | null {
  const type = unifyTypes(a.type, b.type);
  if (type === null || WITHOUT_KEYS.has(type)) return null;
  if (!isTextType(type)) return type;
  const deterministic = ({ collation }: Comparand) =>
    resolveCollation(state, collation ?? state.defaultCollation).deterministic;
  return deterministic(a) && deterministic(b) ? type : null;
}

const INTEGERS: ReadonlySet<TypeId> = new Set(["int2", "int4", "int8"]);

/** A number that is not of an integer type as an integer: null when it is none, undefined when it may stand for several. */
function wholeNumber(type: TypeId, value: Datum): bigint | null | undefined {
  if (type === "numeric") {
    const { special, coef, dscale } = value as Numeric;
    return special !== null || coef % 10n ** BigInt(dscale) !== 0n ? null : numericToBigInt(value as Numeric);
  }
  if (type !== "float4" && type !== "float8") return undefined;
  const number = value as number;
  if (!Number.isInteger(number)) return null;
  // the integers are compared as floats, where greater ones coincide; float4 has 24 bits
  return Math.abs(number) < (type === "float4" ? 2 ** 24 : 2 ** 53) ? BigInt(number) : undefined;
}

/**
 * The key ({@link valueKey}) of the values of type `held.type` that equal `value`: null when none can,
 * undefined when only comparing them can tell. Fails where the comparison would, on a literal that is
 * no value of the type.
 */
export function equalKey(ctx: EngineCtx, held: Comparand, value: TypedValue): Key | null | undefined {
  if (value.v === null) return null;
  const sought = value.t === UNKNOWN ? castTo(ctx, value, held.type, {}) : value;
  const as = equalityType(ctx.state, held, { type: sought.t, collation: value.collation });
  if (as === null) return undefined;
  const common = sought.t === as ? sought : castTo(ctx, sought, as, {});
  if (keysAgree(held.type, as)) return valueKey(as, common.v!);
  if (!INTEGERS.has(held.type)) return undefined;
  const whole = wholeNumber(as, common.v);
  return typeof whole === "bigint" ? valueKey("int8", whole) : whole;
}

/** A column as one side of an equality, and the type both sides are compared in. */
export interface ComparedColumn {
  readonly at: number;
  readonly type: TypeId;
  readonly as: TypeId;
}

/** The key of what `row` holds in `columns`, the same as the other sides' when all are equal; null when one is NULL. */
export function comparedKey(ctx: EngineCtx, columns: readonly ComparedColumn[], row: readonly Datum[]): Key | null {
  const values: Datum[] = [];
  for (const { at, type, as } of columns) {
    const value = row[at] ?? null;
    if (value === null) return null;
    values.push(type === as ? value : castTo(ctx, tv(type, value), as, {}).v);
  }
  return valuesKey(
    columns.map(({ as }) => as),
    values,
  );
}
