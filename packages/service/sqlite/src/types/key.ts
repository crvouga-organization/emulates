import { SqlJsonText, SqlReal, type SqlValue } from "./value.ts";

/** A SQL value as a `Map` or `Set` finds it: two keys are the same when `compareSql` calls the values equal. */
export type SqlKey = number | bigint | string | null;

const TEXT = "\0t";
const BLOB = "\0b";

export function sqlKey(value: SqlValue): SqlKey {
  if (value === null || typeof value === "number") return value;
  if (typeof value === "string") return textKey(value);
  if (value instanceof SqlReal) return value.value;
  if (value instanceof SqlJsonText) return textKey(value.value);
  if (typeof value === "bigint") {
    // An INTEGER equals a REAL only when they are the same number, so only then do they share a key.
    const number = Number(value);
    return BigInt(number) === value ? number : value;
  }
  let key = BLOB;
  for (const byte of value) key += String.fromCharCode(byte);
  return key;
}

/** One key for several values. NULLs are equal here, as they are to DISTINCT, GROUP BY and UNION. */
export function sqlRowKey(values: readonly SqlValue[]): SqlKey {
  if (values.length === 1) return sqlKey(values[0]!);
  let key = "";
  for (const value of values) {
    const part = sqlKey(value);
    if (typeof part === "string") key += `s${part.length}:${part}`;
    else key += typeof part === "bigint" ? `i${part};` : `${part};`;
  }
  return key;
}

/** Text is its own key. Only text that could be taken for a tagged key gets a tag itself. */
function textKey(text: string): string {
  return text.charCodeAt(0) === 0 ? TEXT + text : text;
}
