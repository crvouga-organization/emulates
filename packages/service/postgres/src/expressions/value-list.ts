import { combinedKey, type Key, valuesKey } from "../indexes/keys.ts";
import { equalityType, equalKey } from "../planner/access.ts";
import { type Datum, type PgRecord, type TypedValue, type TypeId, UNKNOWN } from "../types/value.ts";
import type { EngineCtx } from "./context.ts";

/** Fewer values than this are compared one by one. */
const WORTH_A_SET = 8;

/** The values of a list by key, for tested values of certain types. */
interface ValueSet {
  readonly keys: ReadonlySet<Key>;
  /** the values with a NULL in them: they equal nothing, but whether they differ has to be compared */
  readonly open: readonly TypedValue[];
}

/**
 * The values that others are tested against by `IN`, `ANY` and `ALL`: a list, an array or the rows of a
 * subquery. A list is asked about row after row, so what it was found to hold is kept.
 */
export class ValueList {
  #asked = false;
  #types = "";
  #collation: string | undefined;
  #set: ValueSet | null = null;

  constructor(
    readonly type: TypeId,
    readonly values: readonly TypedValue[],
  ) {}

  /** True when a value of the list equals `tested`; otherwise the values that have yet to be compared with it. */
  find(ctx: EngineCtx, tested: TypedValue): true | readonly TypedValue[] {
    if (tested.v === null) return this.values.slice(0, 1); // one NULL result is as good as all
    if (this.values.length < WORTH_A_SET) return this.values;
    if (!this.#asked) {
      this.#asked = true; // a set takes longer to make than to do without once
      return this.values;
    }
    const isRow = tested.t === "record";
    const types = isRow ? (tested.v as PgRecord).types : [tested.t];
    const values: readonly Datum[] = isRow ? (tested.v as PgRecord).values : [tested.v];
    if (types.includes(UNKNOWN) || values.includes(null)) return this.values;
    const named = isRow ? `(${types.join()})` : tested.t;
    if (this.#types !== named || this.#collation !== tested.collation) {
      this.#types = named;
      this.#collation = tested.collation;
      this.#set = valueSet(ctx, types, isRow, tested.collation, this.values);
    }
    if (this.#set === null) return this.values;
    return this.#set.keys.has(valuesKey(types, values)!) ? true : this.#set.open;
  }
}

/** Null when some of the values have no key that the tested ones could have too. */
function valueSet(
  ctx: EngineCtx,
  tested: readonly TypeId[],
  isRow: boolean,
  collation: string | undefined,
  values: readonly TypedValue[],
): ValueSet | null {
  const keys = new Set<Key>();
  const open: TypedValue[] = [];
  try {
    for (const value of values) {
      const row = isRow ? (value.v as PgRecord | null) : null;
      if (isRow && (row?.kind !== "pgrecord" || row.values.length !== tested.length)) return null;
      const parts: Key[] = [];
      let differs = false;
      let hasNull = false;
      for (let i = 0; i < tested.length; i++) {
        const held = { type: tested[i]!, collation };
        const t = row ? row.types[i]! : value.t;
        const v: Datum = row ? row.values[i]! : value.v;
        if (v === null) {
          if (t !== UNKNOWN && equalityType(ctx.state, held, { type: t }) === null) return null;
          hasNull = true;
          continue;
        }
        const key = equalKey(ctx, held, { t, v });
        if (key === undefined) return null;
        if (key === null) differs = true;
        else parts.push(key);
      }
      if (hasNull) open.push(value);
      else if (!differs) keys.add(combinedKey(parts));
    }
  } catch {
    return null; // comparing one by one says what is wrong with a value, unless an equal one comes first
  }
  return { keys, open };
}
