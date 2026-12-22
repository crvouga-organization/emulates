import { datumKey } from "../types/compare.ts";
import { type Datum, isEnumType, type TypeId } from "../types/value.ts";

/** What values are looked up by. Keys of different types may coincide: an index holds one type. */
export type Key = string | number | boolean;

/**
 * The key of a value: equal for equal values of one type and different for the others, like
 * {@link datumKey}, but without building a string for the types that need none.
 */
export function valueKey(type: TypeId, value: Exclude<Datum, null>): Key {
  switch (type) {
    // A Map tells -0 from 0 and NaN from NaN as little as PostgreSQL does.
    case "int2":
    case "int4":
    case "oid":
    case "date":
    case "float4":
    case "float8":
    case "bool":
    case "text":
    case "varchar":
    case "bpchar":
    case "name":
    case "uuid":
      return value as Key;
    case "int8":
    case "timestamp":
    case "timestamptz":
    case "time": {
      const near = Number(value);
      return Number.isSafeInteger(near) ? near : `i${value}`;
    }
    default:
      return isEnumType(type) ? (value as string) : datumKey(type, value);
  }
}

const INTEGERS: ReadonlySet<TypeId> = new Set(["int2", "int4", "int8", "oid"]);
const STRINGS: ReadonlySet<TypeId> = new Set(["text", "varchar", "name"]);

/** Whether values that are equal across these types have the same {@link valueKey}. */
export function keysAgree(a: TypeId, b: TypeId): boolean {
  return a === b || (INTEGERS.has(a) && INTEGERS.has(b)) || (STRINGS.has(a) && STRINGS.has(b));
}

export interface KeyColumn {
  readonly at: number;
  readonly type: TypeId;
}

/** A key as a part of one for several values: the length tells where a string ends, whatever it holds. */
const keyPart = (key: Key): string => (typeof key === "string" ? `${key.length}:${key}` : `${key};`);

/** One key for several, as {@link valuesKey} makes it. */
export const combinedKey = (keys: readonly Key[]): Key => (keys.length === 1 ? keys[0]! : keys.map(keyPart).join(""));

/**
 * The key of several values together. A row with a NULL among them has none (null), unless `nulls` says
 * that NULLs count as equal to one another.
 */
export function valuesKey(types: readonly TypeId[], values: readonly Datum[], nulls = false): Key | null {
  if (types.length === 1 && !nulls) return values[0] === null ? null : valueKey(types[0]!, values[0]!);
  let key = "";
  for (let i = 0; i < types.length; i++) {
    const value = values[i]!;
    if (value !== null) key += keyPart(valueKey(types[i]!, value));
    else if (nulls) key += "-";
    else return null;
  }
  return key;
}

/** {@link valuesKey} of the values a row has in some of its columns. */
export function columnsKey(columns: readonly KeyColumn[], row: readonly Datum[], nulls = false): Key | null {
  if (columns.length === 1 && !nulls) {
    const { at, type } = columns[0]!;
    const value = row[at] ?? null;
    return value === null ? null : valueKey(type, value);
  }
  return valuesKey(
    columns.map(({ type }) => type),
    columns.map(({ at }) => row[at] ?? null),
    nulls,
  );
}
