import type { CreateVirtualTableStmt, SelectStmt } from "../ast/nodes.ts";
import { parse } from "../parser/index.ts";
import { normalizeMasterSql } from "../schema/master-sql.ts";
import { splitQualifiedName } from "../storage/database-state.ts";
import type { ExecutionEnv } from "./env.ts";
import { quoted } from "./full-text-rows.ts";
import { emptyResult, type ResultSet } from "./result.ts";

export function executeCreateVirtualTable(stmt: CreateVirtualTableStmt, env: ExecutionEnv): ResultSet {
  const schema = splitQualifiedName(stmt.name).schema ?? "main";
  const columnsOf = (table: string): string[] => {
    const [select] = parse(`SELECT * FROM ${quoted(schema)}.${quoted(table)}`);
    return env.selects.describe(select as SelectStmt, env).columns.map((column) => column.name);
  };
  const sql = env.statementSql ? normalizeMasterSql(env.statementSql) : null;
  env.state.createVirtualTable(stmt, sql, columnsOf);
  env.state.recordChange(0);
  return emptyResult(0, env.state.lastInsertRowid);
}
