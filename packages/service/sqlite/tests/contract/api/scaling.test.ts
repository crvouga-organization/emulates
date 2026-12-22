import { afterAll, describe, expect, test } from "bun:test";
import { RowContext } from "../../../src/executor/env.ts";
import { Database } from "../../../src/index.ts";
import { RowStore } from "../../../src/storage/row-store.ts";
import { RowidList } from "../../../src/storage/rowid-list.ts";
import { Table } from "../../../src/storage/table.ts";

/**
 * How the work of a statement grows with its tables. What is counted is how often a value or a row is
 * read, which is the same on every machine and at any load. Four times the rows may take five times the
 * work, which leaves room for sorting; to compare every row with every other takes sixteen.
 */
let reads = 0;
const at = RowContext.prototype.at;
const get = Table.prototype.get;
const scan = Table.prototype.scan;
const stored = RowStore.prototype.get;
const read = RowidList.prototype.read;
RowContext.prototype.at = function (this: RowContext, position: number) {
  reads++;
  return at.call(this, position);
};
Table.prototype.get = function (this: Table, rowid) {
  reads++;
  return get.call(this, rowid);
};
Table.prototype.scan = function* (this: Table) {
  for (const row of scan.call(this)) {
    reads++;
    yield row;
  }
};
// Virtual tables keep their rows, and full-text indexes the rows of each word, in these.
RowStore.prototype.get = function (this: RowStore, rowid) {
  reads++;
  return stored.call(this, rowid);
};
RowidList.prototype.read = function (this: RowidList) {
  const rowids = read.call(this);
  reads += rowids.length;
  return rowids;
};
afterAll(() => {
  Object.assign(RowContext.prototype, { at });
  Object.assign(Table.prototype, { get, scan });
  Object.assign(RowStore.prototype, { get: stored });
  Object.assign(RowidList.prototype, { read });
});

const SMALL = 200;

function work(sql: string, rows: number): number {
  const db = new Database();
  db.exec(`CREATE TABLE t(id INTEGER PRIMARY KEY, k INTEGER, g INTEGER, v INTEGER);
    CREATE TABLE u(id INTEGER PRIMARY KEY, k INTEGER, v INTEGER);
    CREATE INDEX tk ON t(k);
    CREATE VIRTUAL TABLE f USING fts5(a);
    CREATE VIRTUAL TABLE f4 USING fts4(a);
    CREATE VIRTUAL TABLE r USING rtree(id, x0, x1);`);
  const n = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows})`;
  db.exec(`${n} INSERT INTO t SELECT i, i * 7 % ${rows}, i % 10, i * 13 % 101 FROM n;
    ${n} INSERT INTO u SELECT i, i * 3 % ${rows}, i FROM n;
    INSERT INTO f(rowid, a) SELECT id, 'common w' || id || ' g' || g FROM t;
    INSERT INTO f4(docid, a) SELECT rowid, a FROM f;
    INSERT INTO r SELECT id, id, id + 1 FROM t;`);
  reads = 0;
  db.prepare(sql).all();
  return reads;
}

describe("work in proportion to the rows", () => {
  test.each([
    "SELECT id, (SELECT u.v FROM u WHERE u.k = t.v) FROM t",
    "SELECT id FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.k = t.k AND u.v > 5)",
    "SELECT id FROM t WHERE NOT EXISTS (SELECT 1 FROM u WHERE u.k = t.k)",
    "SELECT id FROM t WHERE k IN (SELECT k FROM u WHERE v > 5)",
    "SELECT id FROM t WHERE k NOT IN (SELECT k FROM u)",
    "SELECT t.id, u.id FROM t JOIN u ON u.v = t.v AND u.k = t.k",
    "SELECT t.id, u.id FROM t LEFT JOIN u ON u.k = t.k",
    "SELECT t.id, u.id FROM t FULL JOIN u ON u.k = t.k",
    "SELECT t.id, u.id FROM t, u WHERE u.k = t.k",
    "SELECT t.id, s.n FROM t JOIN (SELECT k, count(*) AS n FROM u GROUP BY k) s ON s.k = t.k",
    "SELECT id, row_number() OVER (PARTITION BY g ORDER BY v, id) FROM t",
    "SELECT id, sum(v) OVER (PARTITION BY g ORDER BY id) FROM t",
    "SELECT id, lag(v) OVER (ORDER BY id) FROM t",
    "SELECT g, count(DISTINCT v) FROM t GROUP BY g",
    "SELECT DISTINCT v, g FROM t ORDER BY v, g",
    "SELECT k FROM t EXCEPT SELECT k FROM u",
    "UPDATE t SET v = (SELECT u.v FROM u WHERE u.k = t.k)",
    "UPDATE t SET v = u.v FROM u WHERE u.k = t.k",
    "DELETE FROM t WHERE k IN (SELECT k FROM u)",
    "INSERT INTO u(k, v) SELECT k, v FROM t",
    "SELECT rowid FROM f WHERE f MATCH 'common' ORDER BY rank LIMIT 10",
    "SELECT rowid, bm25(f), highlight(f, 0, '[', ']') FROM f WHERE f MATCH 'common g1'",
    "SELECT snippet(f, 0, '[', ']', '…', 4) FROM f WHERE f MATCH 'common NOT w7'",
    "SELECT offsets(f4), snippet(f4), matchinfo(f4) FROM f4 WHERE f4 MATCH 'common'",
    "SELECT t.id FROM t JOIN f ON f.rowid = t.id WHERE f MATCH 'common'",
    "SELECT id FROM t WHERE id IN (SELECT rowid FROM f WHERE f MATCH 'g3')",
    "SELECT id, (SELECT count(*) FROM f WHERE f MATCH 'w' || t.id) FROM t",
    "SELECT t.id, r.x1 FROM t JOIN r ON r.id = t.k",
    "UPDATE f SET a = a || ' more'",
  ])("%s", (sql) => {
    expect(work(sql, 4 * SMALL)).toBeLessThanOrEqual(5 * work(sql, SMALL));
  });
});

describe("work that does not depend on how many rows there are", () => {
  test.each([
    "SELECT * FROM t WHERE id = 7",
    "SELECT * FROM t WHERE k = 7",
    "SELECT * FROM t WHERE id BETWEEN 5 AND 9",
    "SELECT * FROM t WHERE k IN (1, 2, 3)",
    "SELECT * FROM t WHERE id = 3 OR k = 9",
    "SELECT * FROM t ORDER BY id DESC LIMIT 3",
    "SELECT * FROM t ORDER BY id LIMIT 3",
    "SELECT * FROM t ORDER BY rowid DESC LIMIT 3",
    "SELECT * FROM t WHERE id > 9 ORDER BY id LIMIT 3",
    "SELECT * FROM t WHERE id < 90 ORDER BY id DESC LIMIT 3",
    "SELECT * FROM (SELECT * FROM t ORDER BY id DESC) LIMIT 3",
    "SELECT t.id, u.v FROM t JOIN u ON u.id = t.id ORDER BY t.id DESC LIMIT 3",
    "SELECT * FROM t ORDER BY k LIMIT 3",
    "SELECT * FROM t WHERE k > 5 ORDER BY k LIMIT 3",
    "SELECT * FROM t LIMIT 3",
    "SELECT count(*) FROM t",
    "SELECT min(k) FROM t",
    "SELECT max(id) FROM t",
    "SELECT min(id) FROM t",
    "SELECT max(rowid) FROM t",
    "SELECT max(k) FROM t",
    "SELECT t.id, u.v FROM t JOIN u ON u.id = t.k WHERE t.id = 7",
    "SELECT * FROM (SELECT * FROM t UNION ALL SELECT id, k, 0, v FROM u) LIMIT 3",
    "UPDATE t SET v = 0 WHERE id = 7",
    "UPDATE t SET k = 0 WHERE k = 7",
    "DELETE FROM t WHERE id = 7",
    "INSERT INTO t VALUES (0, 1, 2, 3)",
    "INSERT INTO t VALUES (7, 1, 2, 3) ON CONFLICT DO UPDATE SET v = excluded.v",
    "INSERT OR REPLACE INTO t VALUES (7, 1, 2, 3)",
    "SELECT * FROM f WHERE f MATCH 'w7'",
    "SELECT * FROM f WHERE f MATCH 'w7 OR w8' ORDER BY rank",
    "SELECT * FROM f WHERE rowid = 7",
    "SELECT * FROM f WHERE rowid = 7 AND f MATCH 'w7'",
    "SELECT t.v, bm25(f) FROM f JOIN t ON t.id = f.rowid WHERE f MATCH 'w7'",
    "SELECT * FROM t WHERE id IN (SELECT rowid FROM f WHERE f MATCH 'w7')",
    "SELECT snippet(f4) FROM f4 WHERE f4 MATCH 'w7'",
    "SELECT count(*) FROM f",
    "INSERT INTO f(a) VALUES ('common new')",
    "UPDATE f SET a = 'common other' WHERE rowid = 7",
    "DELETE FROM f WHERE rowid = 7",
    "SELECT * FROM r WHERE id = 7",
    "INSERT INTO r VALUES (NULL, 1, 2)",
    "DELETE FROM r WHERE id = 7",
  ])("%s", (sql) => {
    expect(work(sql, 4 * SMALL)).toBeLessThanOrEqual(work(sql, SMALL) + 5);
  });
});
