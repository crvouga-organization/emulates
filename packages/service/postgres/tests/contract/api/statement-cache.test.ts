import { expect, test } from "bun:test";
import { Database, Snapshot } from "../../../src/index.ts";
import { InMemoryAdapter } from "../../adapters/in-memory.ts";
import { expectParity } from "../../harness/assert.ts";
import { createOracleAdapter } from "../../harness/oracle.ts";

const lookup = "SELECT n FROM t WHERE id = $1";

function template() {
  const db = new Database({ statementCacheSize: 2 });
  db.exec("CREATE TABLE t (id integer PRIMARY KEY, n integer); INSERT INTO t VALUES (1, 3), (2, 5)");
  return db;
}

test("#1251 forks share frozen SELECT syntax, with fresh bindings and transactions", () => {
  const db = template();
  const seed = db.snapshot();
  const a = seed.open();
  const b = seed.open();
  expect(a.query(lookup, [1])).toEqual([{ n: 3 }]);
  const syntax = a.statementCache?.get(lookup);
  expect(syntax).toBeDefined();
  expect(Object.isFrozen(syntax?.[0])).toBe(true);
  expect(b.query(lookup, [2])).toEqual([{ n: 5 }]);
  expect(b.statementCache?.get(lookup)).toBe(syntax);
  expect(a.prepare(lookup)).not.toBe(b.prepare(lookup));
  a.exec("UPDATE t SET n = 7 WHERE id = 1");
  b.exec("BEGIN; UPDATE t SET n = 8 WHERE id = 1");
  expect(b.query(lookup, [1])).toEqual([{ n: 8 }]);
  b.exec("ROLLBACK");
  expect(a.query(lookup, [1])).toEqual([{ n: 7 }]);
  expect(b.query(lookup, [1])).toEqual([{ n: 3 }]);
  expect(seed.open().query(lookup, [1])).toEqual([{ n: 3 }]);
  const star = "SELECT * FROM t WHERE id = $1";
  expect(a.query(star, [1])).toEqual([{ id: 1, n: 7 }]);
  a.exec("ALTER TABLE t ADD COLUMN extra int DEFAULT 4");
  expect(a.query(star, [1])).toEqual([{ id: 1, n: 7, extra: 4 }]);
  a.exec("DROP TABLE t");
  expect(() => a.query(lookup, [1])).toThrow(expect.objectContaining({ code: "42P01" }));
  expect(b.query(star, [1])).toEqual([{ id: 1, n: 3 }]);
});

test("#1251 size limits, opt-out, cache isolation and eviction", () => {
  expect(new Database().statementCache).toBeUndefined();
  for (const size of [-1, 1.5, Number.NaN, Infinity]) {
    expect(() => new Database({ statementCacheSize: size })).toThrow(RangeError);
  }
  const db = template();
  const seed = db.snapshot();
  const held = db.prepare(lookup);
  expect(db.statementCache?.get(lookup)).toBeDefined();
  expect(template().statementCache?.get(lookup)).toBeUndefined();
  expect(seed.open({ statementCacheSize: 0 }).statementCache).toBeUndefined();
  expect(seed.open({ statementCacheSize: 1 }).statementCache).not.toBe(db.statementCache);
  expect(Snapshot.decode(seed.encode()).open().statementCache).toBeUndefined();
  for (let i = 0; i < 100; i++) db.query("SELECT " + i);
  expect(db.statementCache?.get(lookup)).toBeUndefined();
  expect(db.statementCache?.get("SELECT 97")).toBeUndefined();
  expect(db.statementCache?.get("SELECT 98")).toBeDefined();
  expect(db.statementCache?.get("SELECT 99")).toBeDefined();
  expect(held.all(1)).toEqual([{ n: 3 }]);
  expect(db.query(lookup, [2])).toEqual([{ n: 5 }]);
  const big = "SELECT 1 /*" + "x".repeat(16384) + "*/";
  db.query(big);
  expect(db.statementCache?.get(big)).toBeUndefined();
  db.exec("BEGIN");
  expect(() => db.query("SELECT (")).toThrow();
  expect(() => db.query(lookup, [1])).toThrow(expect.objectContaining({ code: "25P02" }));
  db.exec("ROLLBACK");
  expect(db.query(lookup, [1])).toEqual([{ n: 3 }]);
});

test("#1251 search_path, changing bind types and SQLSTATEs agree with PostgreSQL", async () => {
  const mem = new InMemoryAdapter({ statementCacheSize: 4 });
  const pg = createOracleAdapter();
  try {
    for (const name of ["first_schema", "second_schema"]) {
      for (const sql of [
        "CREATE SCHEMA " + name,
        "SET search_path TO " + name,
        "CREATE TABLE t (id int PRIMARY KEY, n int)",
        "INSERT INTO t VALUES (1," + (name === "first_schema" ? 3 : 5) + ")",
      ]) {
        expect((await mem.exec(sql)).ok).toBe(true);
        expect((await pg.exec(sql)).ok).toBe(true);
      }
      for (const id of [1, "1", "bad", 1]) {
        const actual = await mem.query(lookup, [id]);
        const expected = await pg.query(lookup, [id]);
        expectParity(actual, expected);
        expect(actual.error?.sqlstate).toBe(expected.error?.sqlstate);
      }
    }
  } finally {
    await mem.close();
    await pg.close();
  }
});
