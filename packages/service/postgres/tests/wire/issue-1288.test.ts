import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import pg from "pg";
import { Database } from "../../src/index.ts";
import { type PostgresServer, serve } from "../../src/wire/index.ts";

// #1288: after ALTER TABLE ADD COLUMN or UPDATE, the wire server matched every removed row
// against every added row to decide NO KEY UPDATE vs UPDATE. Doubling a keyed table quadrupled
// the time. The match is a hash of the unique/PK values, so 4x rows stay well under 16x.

let server: PostgresServer;

beforeAll(async () => {
  server = await serve({ database: new Database() });
});

afterAll(async () => {
  await server.close();
});

const client = async (): Promise<pg.Client> => {
  const value = new pg.Client({ connectionString: server.connectionString });
  await value.connect();
  return value;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

async function load(sql: pg.Client, table: string, definition: string, rows: number): Promise<void> {
  await sql.query(`DROP TABLE IF EXISTS ${table}`);
  await sql.query(`CREATE TABLE ${table} (${definition})`);
  await sql.query(`INSERT INTO ${table} SELECT g, 'x' || g FROM generate_series(1, ${rows}) g`);
}

/** Best of several runs. Setup is not timed; only `statement` is. */
async function bestOf(
  sql: pg.Client,
  table: string,
  definition: string,
  rows: number,
  statement: string,
): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run++) {
    await load(sql, table, definition, rows);
    const start = performance.now();
    await sql.query(statement);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

describe("#1288 keyed ALTER TABLE and UPDATE stay linear over the wire", () => {
  test("a nullable ADD COLUMN keeps the rows and a duplicate key still fails", async () => {
    const sql = await client();
    try {
      await load(sql, "kept", "id int primary key, a text", 3);
      await sql.query("ALTER TABLE kept ADD COLUMN z int");
      expect((await sql.query("SELECT id, a, z FROM kept ORDER BY id")).rows).toEqual([
        { id: 1, a: "x1", z: null },
        { id: 2, a: "x2", z: null },
        { id: 3, a: "x3", z: null },
      ]);
      expect((await sql.query("UPDATE kept SET a = a")).rowCount).toBe(3);
      const duplicate = await sql.query("UPDATE kept SET id = 1 WHERE id = 2").then(
        () => null,
        (cause: { code?: string }) => cause,
      );
      expect(duplicate?.code).toBe("23505");
    } finally {
      await sql.end();
    }
  });

  test("an UPDATE that does not change keys does not block FOR KEY SHARE", async () => {
    const a = await client();
    const b = await client();
    try {
      await load(a, "locks", "id int primary key, a text", 3);
      await a.query("BEGIN");
      await a.query("UPDATE locks SET a = a");
      const share = b.query("SELECT id FROM locks WHERE id = 2 FOR KEY SHARE");
      expect(await Promise.race([share.then(() => "done"), settle().then(() => "blocked")])).toBe("done");
      expect((await share).rows).toEqual([{ id: 2 }]);
      await a.query("COMMIT");
    } finally {
      await a.end();
      await b.end();
    }
  });

  test(
    "4x rows costs well under 16x for ADD COLUMN and UPDATE",
    async () => {
      const sql = await client();
      try {
        const small = 200;
        const large = small * 4;
        for (const [table, definition] of [
          ["scale_pk", "id int primary key, a text"],
          ["scale_uniq", "id int, a text unique"],
        ] as const) {
          for (const statement of [`ALTER TABLE ${table} ADD COLUMN z int`, `UPDATE ${table} SET a = a`]) {
            const before = await bestOf(sql, table, definition, small, statement);
            const after = await bestOf(sql, table, definition, large, statement);
            // The quadratic path took well over a second at this size; the hashed path is milliseconds.
            expect(after).toBeLessThan(1500);
            if (after > 40) expect(after / Math.max(before, 2)).toBeLessThan(10);
          }
        }
      } finally {
        await sql.end();
      }
    },
    60_000,
  );
});
