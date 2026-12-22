import type { Expr, FuncCall, TypeName } from "../ast/nodes.ts";
import type { ResolvedType } from "../types/resolve.ts";
import type { PgArray, TypedValue, TypeId } from "../types/value.ts";
import type { ValueList } from "./value-list.ts";

/**
 * What a statement has found out about its expressions that holds for every row. An expression belongs to
 * one place in one query, so its columns have the same types whatever row it is evaluated for.
 */
export class ExprMemo {
  /** types that were found without evaluating the expression for a row; null when only that can tell */
  readonly types = new Map<Expr, TypeId | null>();
  /** conditions that are known to be made of boolean parts, the ones that were never evaluated included */
  readonly conditions = new Set<Expr>();
  /** expressions made of literals and parameters only; null for the ones that are not */
  readonly constants = new Map<Expr, TypedValue | null>();
  /** literals and parameters in the type they are used in */
  readonly converted = new Map<Expr, TypedValue>();
  /** lists made of constants only; null for the ones that are not */
  readonly lists = new Map<Expr, ValueList | null>();
  /** arrays that values were tested against */
  readonly arrays = new WeakMap<PgArray, ValueList>();
  readonly typeNames = new Map<TypeName, ResolvedType>();
  /** calls that no function a user wrote answers to */
  readonly builtins = new Set<FuncCall>();
}
