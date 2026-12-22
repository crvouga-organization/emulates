import type { DatabaseState } from "../storage/database-state.ts";
import { type TypedValue, type TypeId, UNKNOWN } from "../types/value.ts";

/** Builtins whose result or side effects differ between calls (PostgreSQL `provolatile = 'v'`), and what they return. */
const VOLATILE_BUILTINS: ReadonlyMap<string, TypeId> = new Map<string, TypeId>([
  ["random", "float8"],
  ["random_normal", "float8"],
  ["setseed", "void"],
  ["gen_random_uuid", "uuid"],
  ["uuidv4", "uuid"],
  ["uuidv7", "uuid"],
  ["uuid_generate_v1", "uuid"],
  ["uuid_generate_v1mc", "uuid"],
  ["uuid_generate_v4", "uuid"],
  ["gen_random_bytes", "bytea"],
  ["gen_salt", "text"],
  ["array_shuffle", "anyarray"],
  ["array_sample", "anyarray"],
  ["clock_timestamp", "timestamptz"],
  ["timeofday", "text"],
  ["pg_sleep", "void"],
  ["pg_sleep_for", "void"],
  ["pg_sleep_until", "void"],
  ["set_config", "text"],
  ["nextval", "int8"],
  ["setval", "int8"],
  ["currval", "int8"],
  ["lastval", "int8"],
  ["pg_notify", "void"],
  ["txid_current", "int8"],
  ["txid_current_if_assigned", "int8"],
  ["pg_current_xact_id", "xid8"],
  ["pg_current_xact_id_if_assigned", "xid8"],
  ["pg_cancel_backend", "bool"],
  ["pg_terminate_backend", "bool"],
  ["pg_reload_conf", "bool"],
  ["pg_logical_emit_message", UNKNOWN],
]);

const VOLATILE_PREFIXES: ReadonlyArray<readonly [prefix: string, returns: TypeId]> = [
  ["pg_try_advisory", "bool"],
  ["pg_advisory_unlock_all", "void"],
  ["pg_advisory_unlock", "bool"],
  ["pg_advisory", "void"],
  ["lo_", UNKNOWN],
  ["pg_stat_reset", "void"],
  ["dblink", UNKNOWN],
];

function volatileBuiltin(name: string): TypeId | undefined {
  return VOLATILE_BUILTINS.get(name) ?? VOLATILE_PREFIXES.find(([prefix]) => name.startsWith(prefix))?.[1];
}

/** What a volatile builtin returns, without calling it; undefined for the other functions. */
export function volatileBuiltinType(name: string, args: readonly TypedValue[]): TypeId | undefined {
  const type = volatileBuiltin(name);
  return type === "anyarray" ? (args[0]?.t ?? UNKNOWN) : type;
}

function isVolatileFunction(state: DatabaseState, name: string[]): boolean {
  const user = state.findFunctions(name);
  if (user.some((fn) => fn.volatility !== "immutable" && fn.volatility !== "stable")) return true;
  return volatileBuiltin(name[name.length - 1]!) !== undefined;
}

/**
 * Whether evaluating `node` could call a volatile function: directly, through a view it reads, or
 * a TABLESAMPLE without REPEATABLE. Conservative: anything unrecognised counts as volatile.
 */
export function mayBeVolatile(state: DatabaseState, node: unknown): boolean {
  const seen = new Set<object>();
  const walk = (n: unknown): boolean => {
    if (n === null || typeof n !== "object") return false;
    if (seen.has(n)) return false;
    seen.add(n);
    if (Array.isArray(n)) return n.some(walk);
    const o = n as Record<string, unknown>;
    // FOR UPDATE / FOR SHARE takes row locks each time it runs
    if (o.type === "select" && o.lockingClause) return true;
    if (o.type === "func" && Array.isArray(o.name) && isVolatileFunction(state, o.name as string[])) return true;
    if (o.type === "from_table" && Array.isArray(o.name)) {
      const sample = o.tablesample as { repeatable: unknown } | undefined;
      if (sample && !sample.repeatable) return true;
      let view: ReturnType<DatabaseState["findView"]> = null;
      try {
        view = state.findView(o.name as string[]);
      } catch {
        return true;
      }
      if (view && !view.materialized && walk(view.query)) return true;
    }
    for (const key in o) {
      if (walk(o[key])) return true;
    }
    return false;
  };
  return walk(node);
}
