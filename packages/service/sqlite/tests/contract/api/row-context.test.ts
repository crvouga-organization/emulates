import { Database as SQLite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";

test("retained scans keep bindings and correlated rows local after trigger errors", () => {
  const setup = `
    CREATE TABLE t(id INTEGER PRIMARY KEY, n INTEGER);
    CREATE TRIGGER guard BEFORE INSERT ON t WHEN NEW.n < 0 BEGIN
      SELECT RAISE(ABORT, 'negative');
    END;
    INSERT INTO t VALUES (1, 3), (2, 5), (3, 7);
  `;
  const sql = `
    SELECT a.n + ? AS adjusted,
           (SELECT sum(b.n) FROM t b WHERE b.id <= a.id) AS running,
           changes() AS changed, total_changes() AS total, last_insert_rowid() AS last_id
    FROM t a WHERE adjusted >= ? ORDER BY adjusted DESC
  `;
  const pairs = [3, 10].map((n) => {
    const db = new Database();
    const oracle = new SQLite();
    db.exec(setup);
    oracle.exec(setup);
    const scan = db.prepare(sql);
    const native = oracle.prepare(sql);
    const insert = db.prepare("INSERT INTO t(n) VALUES (?)");
    const reference = oracle.prepare("INSERT INTO t(n) VALUES (?)");
    expect(scan.all(1, 4)).toEqual(native.all(1, 4));
    expect(() => insert.run(-1)).toThrow("negative");
    expect(() => reference.run(-1)).toThrow("negative");
    insert.run(n);
    reference.run(n);
    return { db, oracle, scan, native };
  });
  for (const minimum of [4, 8, 20, 3]) {
    for (const { scan, native } of pairs) {
      expect(scan.all(0, minimum)).toEqual(native.all(0, minimum));
    }
  }
  for (const { db, oracle } of pairs) {
    db.close();
    oracle.close();
  }
});
