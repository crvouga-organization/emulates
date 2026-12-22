/**
 * Register all oracle-exposed `pragma_*` eponymous table-valued functions.
 * Imported for side effects from table-valued / select.
 */
import { isPragmaTvfName, PRAGMA_TVF_NAMES, queryPragma } from "../executor/pragma-engine.ts";
import { registerTableValuedFunction } from "./table-valued-registry.ts";

let registered = false;

/** Idempotent registration of every oracle `pragma_*` TVF. */
export function ensurePragmaTvfsRegistered(): void {
  if (registered) return;
  registered = true;
  for (const baseName of PRAGMA_TVF_NAMES)
    registerTableValuedFunction(`pragma_${baseName}`, (args, env) => queryPragma(baseName, args, env));
}

export { isPragmaTvfName };
