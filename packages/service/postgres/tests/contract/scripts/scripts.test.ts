import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expectParity } from "../../harness/assert.ts";
import { matrixBoth } from "../../harness/matrix.ts";

/**
 * Longer stories than one statement: each file in `sql/` runs statement by statement (separated by lines that
 * hold only `;;`) here and on PostgreSQL, which have to answer every one of them alike, errors included.
 */
const folder = join(import.meta.dir, "sql");

for (const file of readdirSync(folder).sort()) {
  const statements = readFileSync(join(folder, file), "utf8")
    .split(/^;;\s*$/m)
    .map((statement) => statement.trim())
    .filter(Boolean);
  matrixBoth(`${file} (${statements.length} statements)`, async (memory, postgres) => {
    for (const sql of statements) {
      const [ours, theirs] = [await memory.query(sql), await postgres.query(sql)];
      try {
        expectParity(ours, theirs, { ignoreWriteCounters: true, ignoreErrorPhase: true, ignoreSession: true });
      } catch (error) {
        throw new Error(`${file}: ${sql}\n${(error as Error).message}`, { cause: error });
      }
    }
  });
}
