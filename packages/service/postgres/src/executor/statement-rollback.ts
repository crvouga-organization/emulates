import type { DatabaseState } from "../storage/database-state.ts";
import type { ExecEnv } from "./relation.ts";
import { restoreSnapshot } from "./sequence-rollback.ts";

/** An implicit savepoint: what is written after it can be taken back as a whole. */
export interface Subtransaction {
  /** the database as it was when the subtransaction began */
  readonly before: DatabaseState;
  /** Keep what was written. */
  release(): void;
  /** Take back what was written. */
  rollback(): void;
}

/** O(1) in the catalog's size: the snapshot forks the catalog maps instead of copying them (#710). */
export function beginSubtransaction(env: ExecEnv): Subtransaction {
  const { state } = env.ctx;
  const prng = state.prng.getState();
  const hold = state.holdForRollback();
  return {
    before: hold.state,
    release: () => state.releaseHold(hold.epoch),
    rollback: () => {
      restoreSnapshot(state, hold.state);
      state.prng.setState(prng);
      state.releaseHold(hold.epoch);
    },
  };
}

/** A failing statement restores its writes, including inside an explicit transaction. */
export function withStatementRollback<T>(env: ExecEnv, fn: (before: DatabaseState) => T): T {
  const subtransaction = beginSubtransaction(env);
  try {
    const result = fn(subtransaction.before);
    subtransaction.release();
    return result;
  } catch (error) {
    subtransaction.rollback();
    throw error;
  }
}
