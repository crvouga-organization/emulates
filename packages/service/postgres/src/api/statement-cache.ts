import type { Statement } from "../ast/nodes.ts";

// Limit retained input as well as entry count. Longer SQL still parses and executes normally.
const MAX_SQL_LENGTH = 16_384;

/** Exact-text FIFO shared only by a live snapshot family. No database, bindings or resolved names. */
export class StatementCache {
  private readonly entries = new Map<string, Statement[]>();

  private constructor(private readonly capacity: number) {}

  static create(size = 0): StatementCache | undefined {
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new RangeError("statementCacheSize must be a nonnegative safe integer");
    }
    return size === 0 ? undefined : new StatementCache(size);
  }

  get(sql: string): Statement[] | undefined {
    return sql.length <= MAX_SQL_LENGTH ? this.entries.get(sql) : undefined;
  }

  add(sql: string, statements: Statement[]): void {
    if (sql.length > MAX_SQL_LENGTH || statements[0]?.type !== "select") return;
    // ASTs are plain objects and arrays. Freeze iteratively even for deep chains of expressions.
    const pending: object[] = [statements];
    while (pending.length) {
      const node = pending.pop()!;
      if (Object.isFrozen(node)) continue;
      Object.freeze(node);
      for (const child of Object.values(node)) {
        if (child !== null && typeof child === "object") pending.push(child);
      }
    }
    if (this.entries.size === this.capacity) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(sql, statements);
  }
}
