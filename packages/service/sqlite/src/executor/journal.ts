import type { TriggerInfo } from "../storage/database-state.ts";

/** What to do about a row that breaks a constraint. */
export type Policy = "abort" | "fail" | "ignore" | "replace" | "rollback";

/** What a statement has written so far, together with the triggers it fired, so that all of it can be undone. */
export class Journal {
  /** What to do when the statement fails. Its last violated constraint decides that. */
  policy: Policy = "abort";
  /** The triggers whose programs are running. */
  readonly active = new Set<TriggerInfo>();
  private readonly undo: (() => void)[] = [];
  private readonly checks: (() => void)[] = [];

  /** Remember how to take back something that was just written. */
  wrote(undo: () => void): void {
    this.undo.push(undo);
  }

  /** Have `check` run once the statement has written everything, as SQLite does for foreign keys. */
  later(check: () => void): void {
    this.checks.push(check);
  }

  finish(): void {
    for (const check of this.checks) check();
  }

  revert(): void {
    for (let undo = this.undo.pop(); undo; undo = this.undo.pop()) undo();
  }
}
