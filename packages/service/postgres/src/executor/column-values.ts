import { pgError } from "../errors/error.ts";
import { applyDomainChecks } from "../expressions/eval.ts";
import { sequenceNextval } from "../functions/misc-fns.ts";
import type { ColumnMeta, TableData } from "../storage/database-state.ts";
import { castTo } from "../types/cast.ts";
import { type Datum, type TypedValue, tv } from "../types/value.ts";
import { type ExecEnv, RowScope } from "./relation.ts";
import { evalScalar } from "./select.ts";

/** The scope of expressions over one row of `table`, whose columns are also known as `label`'s. */
export function tableRowScope(env: ExecEnv, table: TableData, label: string, row: Datum[]): RowScope {
  const cols = table.columns.map((c) => ({ name: c.name, type: c.type.id, table: label }));
  return new RowScope(cols, row, env.outer, new Set([label]));
}

/** cast an expression result for assignment to a column */
export function coerceToColumn(env: ExecEnv, v: TypedValue, col: ColumnMeta): Datum {
  const ctx = env.ctx;
  const out = castTo(ctx, v, col.type.id, { assignment: true, mod: col.type.mod });
  if (col.domain) {
    applyDomainChecks(ctx, col.domain, out);
  }
  return out.v;
}

export function columnDefault(env: ExecEnv, col: ColumnMeta): Datum {
  if (col.identity) {
    const seq = env.ctx.state.findSequence(col.identity.sequence.split("."));
    if (!seq) throw pgError("undefined_object", `sequence for identity column "${col.name}" not found`, "42704");
    const next = sequenceNextval(env.ctx, seq);
    return castTo(env.ctx, tv("int8", next), col.type.id, {}).v;
  }
  if (col.defaultExpr) {
    const v = evalScalar(env, null, col.defaultExpr);
    return coerceToColumn(env, v, col);
  }
  return null;
}

export function computeGeneratedColumns(env: ExecEnv, table: TableData, row: Datum[]): void {
  for (let i = 0; i < table.columns.length; i++) {
    const col = table.columns[i]!;
    if (!col.generated) continue;
    const scope = tableRowScope(env, table, table.name, row);
    const v = evalScalar(env, scope, col.generated);
    row[i] = coerceToColumn(env, v, col);
  }
}
