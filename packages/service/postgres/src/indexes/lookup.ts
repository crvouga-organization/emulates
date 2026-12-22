import { type UniqueSpec, uniqueKeyOf } from "../constraints/enforce.ts";
import type { ExecEnv } from "../executor/relation.ts";
import type { TableData } from "../storage/database-state.ts";
import type { Datum } from "../types/value.ts";
import { KeyIndex, type KeyOf } from "./index.ts";
import { columnsKey, type Key, type KeyColumn } from "./keys.ts";

/** What an index answers, whatever it is made from. */
export type KeyLookup = Pick<KeyIndex, "has" | "ids" | "first">;

/** Where the named columns are, and what they hold. */
export function keyColumns(table: TableData, names: readonly string[]): KeyColumn[] {
  return names.map((name) => {
    const at = table.columnIndex(name);
    return { at, type: table.columns[at]!.type.id };
  });
}

/**
 * The rows of `table` by what they hold in `columns` (see {@link columnsKey}). Rows with a NULL among
 * them are left out unless `nulls` is set. The index is built when it is first asked for; whether the
 * user declared one makes no difference.
 */
export function columnsIndex(table: TableData, columns: readonly KeyColumn[], nulls = false): KeyLookup {
  let name = nulls ? "columns and nulls" : "columns";
  for (const { at, type } of columns) name += ` ${at} ${type}`;
  return table.derive(name, () => new KeyIndex((row) => columnsKey(columns, row, nulls)), undefined);
}

const identities = new WeakMap<object, number>();
let lastIdentity = 0;
function identityOf(object: object | null): number {
  if (object === null) return 0;
  let identity = identities.get(object);
  if (identity === undefined) {
    identity = ++lastIdentity;
    identities.set(object, identity);
  }
  return identity;
}

function plainColumns(table: TableData, spec: UniqueSpec): KeyColumn[] | null {
  if (spec.where || spec.keys.some((key) => key.expr)) return null;
  return spec.keys.map(({ colIdx }) => ({ at: colIdx, type: table.columns[colIdx]!.type.id }));
}

/** The rows a uniqueness rule compares, by {@link uniqueIndexKey}. */
export function uniqueIndex(env: ExecEnv, table: TableData, spec: UniqueSpec): KeyLookup {
  const columns = plainColumns(table, spec);
  if (columns) return columnsIndex(table, columns, spec.nullsNotDistinct);
  // Expressions run functions, which a user may replace: a row leaves under the key it was entered with.
  const keyOf: KeyOf<{ env: ExecEnv; table: TableData }> = (row, context) =>
    uniqueKeyOf(context.env, context.table, spec, row);
  const keys = spec.keys.map((key) => (key.expr ? `=${identityOf(key.expr)}` : key.colIdx));
  const name = `unique ${keys.join(" ")} where ${identityOf(spec.where)} nulls ${spec.nullsNotDistinct}`;
  return table.derive(name, () => new KeyIndex(keyOf, { remember: true }), { env, table });
}

/** What `row` is compared by under a uniqueness rule; null when it cannot be a duplicate. */
export function uniqueIndexKey(env: ExecEnv, table: TableData, spec: UniqueSpec, row: Datum[]): Key | null {
  const columns = plainColumns(table, spec);
  return columns ? columnsKey(columns, row, spec.nullsNotDistinct) : uniqueKeyOf(env, table, spec, row);
}
