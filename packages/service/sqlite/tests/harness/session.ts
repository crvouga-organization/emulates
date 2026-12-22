import { okResult, rowidKind } from "./assert.ts";
import type { ErrorPhase, QueryResult, SqlValue } from "./types.ts";

export function sessionFields(
  lastInsertRowid: number | bigint,
  totalChanges: number,
  inTransaction: boolean,
): Pick<QueryResult, "totalChanges" | "inTransaction" | "lastInsertRowidKind"> {
  return {
    lastInsertRowidKind: rowidKind(lastInsertRowid),
    totalChanges,
    inTransaction,
  };
}

export function okWithSession(
  columns: string[],
  rows: Record<string, SqlValue>[],
  changes: number,
  lastInsertRowid: number | bigint,
  totalChanges: number,
  inTransaction: boolean,
  values?: SqlValue[][],
): QueryResult {
  return okResult(columns, rows, changes, lastInsertRowid, values, { totalChanges, inTransaction });
}

export function failResult(
  error: QueryResult["error"],
  totalChanges = 0,
  inTransaction = false,
  phase?: ErrorPhase,
): QueryResult {
  return {
    ok: false,
    columns: [],
    rows: [],
    changes: 0,
    lastInsertRowid: 0,
    lastInsertRowidKind: "number",
    totalChanges,
    inTransaction,
    error: error
      ? {
          ...error,
          phase: error.phase ?? phase,
        }
      : error,
  };
}
