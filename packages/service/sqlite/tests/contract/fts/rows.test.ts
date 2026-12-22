import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { scriptParity } from "../helpers.ts";

const counters = false;

scriptParity(
  "rowids of FTS5",
  [
    "CREATE VIRTUAL TABLE f USING fts5(a)",
    "INSERT INTO f(rowid, a) VALUES (5, 'x five')",
    "INSERT INTO f(a) VALUES ('x next')",
    "INSERT INTO f(rowid, a) VALUES (-3, 'x before')",
    "INSERT INTO f(rowid, a) VALUES ('7', 'x text'), (8.0, 'x real')",
    "INSERT INTO f(rowid, a) VALUES ('no', 'x')",
    "INSERT INTO f(rowid, a) VALUES (1.5, 'x')",
    "INSERT INTO f(rowid, a) VALUES (NULL, 'x null')",
    "SELECT rowid, a FROM f",
    "SELECT rowid, a FROM f WHERE f MATCH 'x'",
    "SELECT rowid FROM f WHERE rowid BETWEEN 5 AND 7",
    "SELECT rowid FROM f WHERE rowid IN (9, 5, '6', NULL)",
    "SELECT rowid FROM f WHERE rowid = 'five'",
    "SELECT min(rowid), max(rowid), count(*) FROM f",
    "SELECT rowid FROM f ORDER BY rowid DESC LIMIT 2",
    "INSERT INTO f(rowid, a) VALUES (5, 'again')",
    "INSERT OR IGNORE INTO f(rowid, a) VALUES (5, 'again'), (10, 'x ten')",
    "INSERT OR REPLACE INTO f(rowid, a) VALUES (5, 'x other')",
    "UPDATE f SET rowid = 6 WHERE rowid = 5",
    "UPDATE OR REPLACE f SET rowid = 6 WHERE rowid = 5",
    "UPDATE f SET rowid = 50, a = a || ' moved' WHERE rowid = 6",
    "SELECT rowid, a FROM f WHERE f MATCH 'x'",
    "DELETE FROM f WHERE f MATCH 'other OR ten'",
    "SELECT rowid, a FROM f",
    "DELETE FROM f",
    "INSERT INTO f(a) VALUES ('first')",
    "SELECT rowid, a FROM f",
  ],
  { counters },
);

scriptParity(
  "docid is the rowid of FTS4",
  [
    "CREATE VIRTUAL TABLE f USING fts4(a)",
    "INSERT INTO f(docid, a) VALUES (5, 'x five')",
    "INSERT INTO f(rowid, a) VALUES (2, 'x two')",
    "INSERT INTO f(a) VALUES ('x next')",
    "INSERT INTO f(docid, a) VALUES (5, 'again')",
    "INSERT INTO f(docid, rowid, a) VALUES (1, 2, 'both')",
    "SELECT docid, rowid, * FROM f",
    "SELECT docid FROM f WHERE docid = 5",
    "SELECT docid FROM f WHERE f MATCH 'x' AND docid > 2 ORDER BY docid DESC",
    "UPDATE f SET docid = 9 WHERE docid = 5",
    "UPDATE f SET docid = 9 WHERE docid = 2",
    "SELECT docid, a FROM f WHERE f MATCH 'x'",
    "INSERT OR REPLACE INTO f(docid, a) VALUES (9, 'y nine')",
    "SELECT docid, a FROM f",
  ],
  { counters },
);

scriptParity(
  "values of a full-text table",
  [
    "CREATE VIRTUAL TABLE f USING fts5(a, b)",
    "INSERT INTO f VALUES (NULL, 5), (1.5, x'616263'), ('x', '')",
    "SELECT rowid, a, typeof(a), b, typeof(b) FROM f",
    "SELECT rowid FROM f WHERE f MATCH '5'",
    "SELECT rowid FROM f WHERE f MATCH 'abc'",
    "SELECT rowid FROM f WHERE a IS NULL",
    "SELECT rowid FROM f WHERE b = 5",
    "UPDATE f SET a = b, b = a",
    "SELECT * FROM f",
    "INSERT INTO f SELECT b, a FROM f",
    "SELECT rowid, * FROM f",
    "SELECT typeof(rank), rank IS NULL FROM f WHERE f MATCH 'x' LIMIT 1",
    "SELECT RANK FROM f WHERE f MATCH 'nothing'",
    "SELECT f.rank FROM f WHERE f MATCH 'nothing'",
    "INSERT INTO f(nope) VALUES (1)",
    "INSERT INTO f VALUES (1)",
    "SELECT nope FROM f",
  ],
  { counters },
);

scriptParity(
  "transactions of full-text tables",
  [
    "CREATE VIRTUAL TABLE f USING fts5(a)",
    "INSERT INTO f VALUES ('one'), ('two')",
    "BEGIN",
    "INSERT INTO f VALUES ('three')",
    "UPDATE f SET a = 'uno' WHERE rowid = 1",
    "SAVEPOINT s",
    "DELETE FROM f WHERE rowid = 2",
    "SELECT rowid, a FROM f WHERE f MATCH 'uno OR two OR three'",
    "ROLLBACK TO s",
    "SELECT rowid, a FROM f WHERE f MATCH 'uno OR two OR three'",
    "ROLLBACK",
    "SELECT rowid, a FROM f WHERE f MATCH 'one OR uno OR two OR three'",
    "SELECT rowid, bm25(f) FROM f WHERE f MATCH 'one'",
    "INSERT INTO f(rowid, a) VALUES (7, 'seven'), (1, 'one again')",
    "SELECT rowid, a FROM f",
  ],
  { counters },
);

test("a full-text table and what was opened from its snapshot change on their own", () => {
  const db = new Database();
  db.exec("CREATE VIRTUAL TABLE f USING fts5(a)");
  db.exec("INSERT INTO f VALUES ('one'), ('two')");
  const snapshot = db.snapshot();
  const copy = snapshot.open();
  copy.exec("INSERT INTO f VALUES ('two three')");
  db.exec("DELETE FROM f WHERE rowid = 2");
  const rows = (of: Database) =>
    of
      .prepare("SELECT rowid FROM f WHERE f MATCH 'one OR two'")
      .all()
      .map((row) => row.rowid);
  expect(rows(db)).toEqual([1]);
  expect(rows(copy)).toEqual([1, 2, 3]);
  expect(rows(snapshot.open())).toEqual([1, 2]);
});
