import { Database } from "bun:sqlite";

/** Whether the SQLite that Bun brings is `major.minor` or newer. */
export function oracleIsAtLeast(major: number, minor: number): boolean {
  const oracle = new Database(":memory:");
  try {
    const { v } = oracle.query("SELECT sqlite_version() AS v").get() as { v: string };
    const [has = 0, hasMinor = 0] = v.split(".").map(Number);
    return has > major || (has === major && hasMinor >= minor);
  } finally {
    oracle.close();
  }
}
