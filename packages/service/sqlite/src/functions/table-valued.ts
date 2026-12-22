import { SqliteError } from "../errors/index.ts";
import type { ExecutionEnv } from "../executor/env.ts";
import { pragmaTvfColumns } from "../executor/pragma-engine.ts";
import { jsonEachRows, jsonTreeRows } from "../json/tvf.ts";
import { type SqlValue, toInteger } from "../types/value.ts";
import { ensurePragmaTvfsRegistered } from "./pragma-tvf.ts";
import {
  getTableValuedFunction,
  hasRegisteredTableValuedFunction,
  listRegisteredTableValuedFunctions,
  registerTableValuedFunction,
  type TableValuedResult,
} from "./table-valued-registry.ts";

export type { TableValuedResult };
export { registerTableValuedFunction };

const JSON_TVF_COLUMNS = ["key", "value", "type", "atom", "id", "parent", "fullkey", "path"] as const;

const jsonTvfResult = (rows: ReturnType<typeof jsonEachRows>): TableValuedResult => ({
  columns: JSON_TVF_COLUMNS,
  rows: rows.map((row) => JSON_TVF_COLUMNS.map((name) => row[name])),
});

registerTableValuedFunction("generate_series", (args) => {
  if (args.length < 2 || args.length > 3) {
    throw new SqliteError("wrong number of arguments to function generate_series()", "misuse");
  }
  const start = toInteger(args[0] ?? null);
  const stop = toInteger(args[1] ?? null);
  const step = args.length === 3 ? toInteger(args[2] ?? null) : 1n;
  if (start === null || stop === null || step === null) {
    throw new SqliteError("datatype mismatch", "datatype_mismatch");
  }
  if (step === 0n || step === 0) throw new SqliteError("step must not be zero", "misuse");
  const startN = typeof start === "bigint" ? start : BigInt(start);
  const stopN = typeof stop === "bigint" ? stop : BigInt(stop);
  const stepN = typeof step === "bigint" ? step : BigInt(step);
  const rows: SqlValue[][] = [];
  if (stepN > 0n) for (let value = startN; value <= stopN; value += stepN) rows.push([safeInt(value)]);
  else for (let value = startN; value >= stopN; value += stepN) rows.push([safeInt(value)]);
  return { columns: ["value"], rows };
});

registerTableValuedFunction("json_each", (args) => {
  if (args.length < 1 || args.length > 2) {
    throw new SqliteError("wrong number of arguments to function json_each()", "misuse");
  }
  return jsonTvfResult(jsonEachRows(args[0]!, args[1]));
});

registerTableValuedFunction("json_tree", (args) => {
  if (args.length < 1 || args.length > 2) {
    throw new SqliteError("wrong number of arguments to function json_tree()", "misuse");
  }
  return jsonTvfResult(jsonTreeRows(args[0]!, args[1]));
});

function safeInt(value: bigint): number | bigint {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value;
}

/**
 * Known output columns for a TVF without evaluating arguments.
 * Prefer this for FROM-item shape analysis when args may be correlated.
 */
export function tableValuedColumns(name: string): string[] | null {
  ensurePragmaTvfsRegistered();
  const lower = name.toLowerCase();
  if (lower === "generate_series") return ["value"];
  if (lower === "json_each" || lower === "json_tree") return [...JSON_TVF_COLUMNS];
  return pragmaTvfColumns(name);
}

/** The table a table-valued function gives for these arguments. */
export function callTableFunction(name: string, args: SqlValue[], env: ExecutionEnv): TableValuedResult {
  ensurePragmaTvfsRegistered();
  const fn = getTableValuedFunction(name);
  if (!fn) throw new SqliteError(`no such table-valued function: ${name}`, "no_such_table");
  return fn(args, env);
}

export function listTableValuedFunctions(): string[] {
  ensurePragmaTvfsRegistered();
  return listRegisteredTableValuedFunctions();
}

export function hasTableValuedFunction(name: string): boolean {
  ensurePragmaTvfsRegistered();
  return hasRegisteredTableValuedFunction(name);
}
