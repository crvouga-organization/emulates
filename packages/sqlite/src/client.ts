/** Bind values accepted by emulates’ SQLite port (matches sqlite-mem / better-sqlite3). */
export type SqliteValue = null | number | bigint | string | Uint8Array | boolean

/** Mutation counters returned by {@link SqliteStatement.run}. */
export type SqliteRunResult = {
  changes: number
  lastInsertRowid: number | bigint
}

/**
 * Prepared statement bound to a {@link SqliteClient}.
 *
 * Pass bind values as rest arguments on each call (no sticky `bind()`).
 */
export interface SqliteStatement {
  run(...params: SqliteValue[]): SqliteRunResult
  all<T = Record<string, unknown>>(...params: SqliteValue[]): T[]
  get<T = Record<string, unknown>>(...params: SqliteValue[]): T | undefined
}

/**
 * Sync SQLite client port owned by emulates.
 *
 * Duck-typed so `@crvouga/emulates-service-sqlite` `Database`, better-sqlite3, and wrapped
 * `bun:sqlite` instances all work when they expose this surface.
 */
export interface SqliteClient {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  transaction<T>(fn: () => T): T
  /**
   * Optional: names the database's exact content. Every change gives it a number never used
   * before, and undoing one brings back the number that went with that content. With it, records
   * emulates has read or written stay in memory until something else changes the database.
   * An engine that cannot tell (better-sqlite3, `bun:sqlite`) leaves it out, and every read asks
   * the database.
   */
  readonly revision?: number
  /** Optional: whether a transaction is open. */
  readonly inTransaction?: boolean
}
