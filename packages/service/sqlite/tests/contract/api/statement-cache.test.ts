import { Database as SQLite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Database, Snapshot, type Statement } from "../../../src/index.ts";

const setup = "CREATE TABLE t(id INTEGER PRIMARY KEY, n INTEGER); INSERT INTO t VALUES(1,3),(2,5)";
const lookup = "SELECT n FROM t WHERE id = ?";
const syntax = (stmt: Statement) => (stmt as unknown as { statements: unknown[] }).statements[0];

test("a bounded SELECT cache shares syntax across a snapshot family, never bound statements", () => {
  const db = new Database({ statementCacheSize: 2 });
  db.exec(setup);
  const first = db.prepare(lookup);
  const snap = db.snapshot();
  const a = snap.open();
  const b = snap.open();
  const second = a.prepare(lookup);
  expect(second).not.toBe(first);
  expect(syntax(second)).toBe(syntax(first));
  expect(syntax(b.prepare(lookup))).toBe(syntax(first));
  const oracle = new SQLite();
  oracle.exec(setup);
  const native = oracle.prepare(lookup);
  for (const id of [1, 2, 1, 2]) expect(a.prepare(lookup).all(id)).toEqual(native.all(id));
  oracle.close();
  a.exec("UPDATE t SET n=11 WHERE id=1");
  b.exec("BEGIN; UPDATE t SET n=22 WHERE id=1");
  expect(b.query(lookup, [1])).toEqual([{ n: 22 }]);
  b.exec("ROLLBACK");
  expect(a.query(lookup, [1])).toEqual([{ n: 11 }]);
  expect(b.prepare(lookup).all(1)).toEqual([{ n: 3 }]);
  expect(snap.open().query(lookup, [1])).toEqual([{ n: 3 }]);
  const other = b.prepare("SELECT 1");
  a.prepare(lookup);
  db.prepare("SELECT 2");
  expect(syntax(b.prepare(lookup))).toBe(syntax(first));
  expect(syntax(b.prepare("SELECT 1"))).not.toBe(syntax(other));
  for (let i = 0; i < 100; i++) a.prepare(`SELECT ${i}`);
  expect(syntax(a.prepare(lookup))).not.toBe(syntax(first));
  db.close();
  expect(second.all(2)).toEqual([{ n: 5 }]);
});

test("cached lookups resolve schema and errors independently, like fresh SQLite preparation", () => {
  const db = new Database({ statementCacheSize: 4 });
  const oracle = new SQLite();
  db.exec(setup);
  oracle.exec(setup);
  const sql = "SELECT * FROM t WHERE id = ?";
  const warm = db.prepare(sql);
  const fork = db.snapshot().open();
  const retained = fork.prepare(sql);
  const alter = "ALTER TABLE t ADD COLUMN note TEXT DEFAULT 'x'";
  fork.exec(alter);
  oracle.exec(alter);
  expect(fork.prepare(sql).all(1)).toEqual(oracle.prepare(sql).all(1));
  expect(retained.all(1)).toEqual(oracle.prepare(sql).all(1));
  fork.exec("DROP TABLE t");
  oracle.exec("DROP TABLE t");
  expect(() => oracle.prepare(sql)).toThrow("no such table: t");
  expect(() => fork.prepare(sql).all(1)).toThrow("no such table: t");
  expect(() => retained.all(1)).toThrow("no such table: t");
  expect(warm.all(1)).toEqual([{ id: 1, n: 3 }]);
  expect(db.prepare(sql).all(2)).toEqual([{ id: 2, n: 5 }]);
  oracle.close();
});

test("mixed parameter slots and mutable blob values stay local to each execution", () => {
  const db = new Database({ statementCacheSize: 4 });
  const sql = "SELECT ?1 AS a, :p AS b, :p AS c, ?3 AS d";
  const oracle = new SQLite();
  for (const values of [
    [1, 2, 3],
    [4, 5, 6],
  ]) {
    expect(db.prepare(sql).all(...values)).toEqual(oracle.prepare(sql).all(...values));
  }
  expect(() => db.prepare(sql).all(1)).toThrow("SQLite query expected 3 values, received 1");
  expect(db.prepare(sql).all()).toEqual([{ a: null, b: null, c: null, d: null }]);
  const blobSql = "SELECT x'01ff' AS b";
  const stmt = db.prepare(blobSql);
  const row = stmt.get<{ b: Uint8Array }>();
  row?.b.fill(0);
  expect(stmt.get()).toEqual(oracle.prepare(blobSql).get());
  expect(db.snapshot().open().prepare(blobSql).get()).toEqual(oracle.prepare(blobSql).get());
  oracle.close();
});

test("cache policy is opt-in, memory-only and overrideable on open", () => {
  const plain = new Database();
  const template = new Database({ statementCacheSize: 2 });
  const snap = template.snapshot();
  for (const db of [plain, snap.open({ statementCacheSize: 0 }), Snapshot.decode(snap.encode()).open()]) {
    expect(syntax(db.prepare(lookup))).not.toBe(syntax(db.prepare(lookup)));
  }
  const isolated = snap.open({ statementCacheSize: 1 });
  expect(syntax(isolated.prepare(lookup))).not.toBe(syntax(template.prepare(lookup)));
  expect(syntax(isolated.prepare(lookup))).toBe(syntax(isolated.prepare(lookup)));
  for (const size of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => new Database({ statementCacheSize: size })).toThrow("statementCacheSize");
    expect(() => snap.open({ statementCacheSize: size })).toThrow("statementCacheSize");
  }
});
