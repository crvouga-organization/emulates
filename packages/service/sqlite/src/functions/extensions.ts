import { outOfContext, SqliteError } from "../errors/index.ts";
import type { SqlValue } from "../types/value.ts";
import type { ScalarFunction } from "./registry.ts";

function requireArgs(name: string, args: SqlValue[], min: number, max = min): void {
  if (args.length < min || args.length > max) {
    throw new SqliteError(`wrong number of arguments to function ${name}()`, "other");
  }
}

/** A function that needs the row of a full-text table. Where it has one, the evaluator does not ask for this. */
const withoutRow =
  (name: string): ScalarFunction =>
  () => {
    throw outOfContext(name);
  };

/** FTS auxiliary functions. */
export const ftsAuxFunctions: Readonly<Record<string, ScalarFunction>> = {
  bm25: withoutRow("bm25"),
  highlight: withoutRow("highlight"),
  snippet: withoutRow("snippet"),
  matchinfo: withoutRow("matchinfo"),
  offsets: withoutRow("offsets"),
};

export const rtreeAuxFunctions: Readonly<Record<string, ScalarFunction>> = {
  rtreecheck(args) {
    requireArgs("rtreecheck", args, 1, 2);
    if (args.length === 1) return "ok";
    throw new SqliteError("SQL logic error", "other");
  },
  rtreenode(args) {
    requireArgs("rtreenode", args, 2);
    return "{}";
  },
  rtreedepth(args) {
    requireArgs("rtreedepth", args, 1);
    return 0;
  },
};
