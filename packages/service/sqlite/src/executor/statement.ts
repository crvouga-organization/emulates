import type { WithClause } from "../ast/nodes.ts";
import { TriggerRaiseError } from "../errors/index.ts";
import type { SqlValue } from "../types/value.ts";
import { declareCtes, withinCtes } from "./cte.ts";
import type { ExecutionEnv } from "./env.ts";
import { Journal, type Policy } from "./journal.ts";
import { type ResultSet, valuesToResult } from "./result.ts";
import type { Returning } from "./returning.ts";
import type { Target, Written } from "./target.ts";
import { ViewWriter } from "./view-writer.ts";

/** An INSERT, UPDATE or DELETE that has been checked. */
export interface Checked {
  readonly target: Target;
  readonly returning: Returning | null;
  write(outcome: Outcome): void;
}

/** What a statement that writes comes to. */
export class Outcome {
  /** The rows that it wrote itself. Those of its triggers and foreign key actions do not count. */
  changes = 0;
  /** The rows of RETURNING. */
  readonly rows: SqlValue[][] = [];
  /** To be told of each row that was written, before the triggers that fire after it. */
  readonly written: Written;

  constructor({ target, returning }: Checked, env: ExecutionEnv) {
    const counts = !(target instanceof ViewWriter);
    const read = returning?.into(this.rows, env);
    this.written = (row) => {
      if (counts) this.changes++;
      read?.(target.complete(row));
    };
  }
}

/** Runs an INSERT, UPDATE or DELETE, inside its WITH clause. When `check` throws, no counter changes. */
export function writeStatement(stmt: { with: WithClause | null }, env: ExecutionEnv, check: () => Checked): ResultSet {
  const { state } = env;
  const run = (): ResultSet => {
    const checked = check();
    const outcome = new Outcome(checked, env);
    let failure: { error: unknown } | null = null;
    // In a trigger, the statement that fired it takes back what this one writes too.
    if (env.journal) checked.write(outcome);
    else failure = atomically(env, () => checked.write(outcome));
    const { changes, rows } = outcome;
    state.recordChange(changes);
    if (failure) throw failure.error;
    return valuesToResult([...(checked.returning?.titles ?? [])], rows, changes, state.lastInsertRowid, {
      named: env.includeNamedRows,
      keepValues: true,
    });
  };
  return stmt.with ? withinCtes(env, declareCtes(stmt.with, env), run) : run();
}

/**
 * Runs `write` so that nothing of what it wrote is left when it fails. Only FAIL lets that stay, and
 * then this returns the error rather than throw it.
 */
export function atomically(env: ExecutionEnv, write: () => void): { error: unknown } | null {
  const journal = new Journal();
  env.journal = journal;
  const policyOf = (error: unknown): Policy =>
    error instanceof TriggerRaiseError ? (error.action.toLowerCase() as Policy) : journal.policy;
  try {
    let failure: { error: unknown } | null = null;
    try {
      write();
    } catch (error) {
      if (policyOf(error) !== "fail") throw error;
      failure = { error };
      journal.policy = "abort";
    }
    journal.finish();
    return failure;
  } catch (error) {
    journal.revert();
    if (policyOf(error) === "rollback" && env.transactions.inTransaction) env.transactions.rollback();
    env.state.recordChange(0);
    throw error;
  } finally {
    env.journal = null;
  }
}
