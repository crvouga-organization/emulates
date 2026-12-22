import { scriptParity } from "../helpers.ts";

scriptParity("a failed UPDATE changes nothing, not even the rowid", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x CHECK(x > 0))",
  "INSERT INTO t VALUES (1,1)",
  "UPDATE t SET id = 2, x = -1",
  "SELECT * FROM t",
]);

scriptParity("every row has to be unique by itself, not only once all are written (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x UNIQUE)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "UPDATE t SET x = x + 1",
  "SELECT * FROM t",
  "UPDATE OR REPLACE t SET x = x + 1",
  "SELECT * FROM t",
]);

scriptParity("every row has to be unique by itself, not only once all are written (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "UPDATE t SET id = id + 1",
  "SELECT * FROM t",
  "UPDATE t SET id = id - 1",
  "SELECT * FROM t",
  "UPDATE OR REPLACE t SET id = id + 1",
  "SELECT * FROM t",
]);

scriptParity("OR IGNORE and OR FAIL keep what was written before", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x UNIQUE)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "UPDATE OR IGNORE t SET x = x + 1",
  "SELECT * FROM t",
  "UPDATE OR FAIL t SET x = x + 1",
  "SELECT * FROM t",
]);

scriptParity("an upsert on a partial index, and one on a collation (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x, y)",
  "CREATE UNIQUE INDEX i ON t(x) WHERE y",
  "INSERT INTO t VALUES (1,1,1),(2,1,0)",
  "INSERT INTO t VALUES (3,1,1) ON CONFLICT(x) WHERE y DO UPDATE SET y = 0",
  "SELECT * FROM t",
  "INSERT INTO t VALUES (3,1,1) ON CONFLICT DO NOTHING",
  "SELECT * FROM t",
]);

scriptParity("an upsert on a partial index, and one on a collation (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x TEXT COLLATE NOCASE UNIQUE)",
  "INSERT INTO t VALUES (1,'a')",
  "INSERT INTO t VALUES (2,'A') ON CONFLICT(x) DO UPDATE SET x = excluded.x",
  "SELECT * FROM t",
  "UPDATE t SET x = 'b' WHERE x = 'a'",
  "SELECT * FROM t",
]);

scriptParity("the constraint that is reported first", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, a UNIQUE, b UNIQUE)",
  "CREATE UNIQUE INDEX i1 ON t(a, b)",
  "CREATE UNIQUE INDEX i2 ON t(b, a)",
  "INSERT INTO t VALUES (1,1,1)",
  "INSERT INTO t VALUES (1,1,1)",
  "INSERT INTO t VALUES (2,1,1)",
  "INSERT INTO t VALUES (2,2,1)",
  "UPDATE t SET a = 1",
  "INSERT INTO t VALUES (2,2,2)",
  "UPDATE t SET a = 1, b = 1 WHERE id = 2",
  "UPDATE t SET id = 1, a = 1, b = 1 WHERE id = 2",
]);

scriptParity("NOT NULL and CHECK come before ON CONFLICT", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x NOT NULL, y CHECK(y > 0))",
  "INSERT INTO t VALUES (1,1,1)",
  "INSERT INTO t(id) VALUES (1) ON CONFLICT(id) DO UPDATE SET x = 5",
  "INSERT INTO t VALUES (1,1,-1) ON CONFLICT(id) DO UPDATE SET x = 5",
  "INSERT INTO t(id, y) VALUES (1, 1)",
  "INSERT INTO t VALUES (1, 1, -1)",
  "INSERT OR REPLACE INTO t VALUES (1, NULL, 1)",
  "SELECT * FROM t",
]);

scriptParity("REPLACE gives NULL the default of its column", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x NOT NULL DEFAULT 7)",
  "INSERT OR REPLACE INTO t VALUES (1, NULL)",
  "INSERT INTO t VALUES (2, NULL)",
  "UPDATE OR REPLACE t SET x = NULL",
  "SELECT * FROM t",
  "INSERT OR IGNORE INTO t VALUES (3, NULL)",
  "SELECT count(*) FROM t",
]);

scriptParity("AUTOINCREMENT counts rows that are ignored, but not those of a failed statement", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, x UNIQUE)",
  "INSERT INTO t(x) VALUES (1)",
  "INSERT OR IGNORE INTO t(x) VALUES (1)",
  "INSERT OR IGNORE INTO t(x) VALUES (1)",
  "SELECT * FROM sqlite_sequence",
  "INSERT INTO t(x) VALUES (2)",
  "SELECT * FROM t",
  "INSERT INTO t(x) VALUES (1) ON CONFLICT DO NOTHING",
  "INSERT INTO t(x) VALUES (3)",
  "SELECT * FROM t",
  "DELETE FROM t WHERE x = 3",
  "INSERT INTO t(x) VALUES (4)",
  "SELECT * FROM t",
  "INSERT INTO t(x) VALUES (9),(4)",
  "INSERT INTO t(x) VALUES (9)",
  "SELECT * FROM t",
]);

scriptParity("rows with a given rowid, without a primary key", [
  "CREATE TABLE t(x)",
  "INSERT INTO t(rowid, x) VALUES (1, 'a')",
  "INSERT OR REPLACE INTO t(rowid, x) VALUES (1, 'b')",
  "INSERT OR IGNORE INTO t(rowid, x) VALUES (1, 'c')",
  "SELECT rowid, x FROM t",
  "INSERT INTO t(rowid, x) VALUES (1, 'b')",
  "INSERT INTO t(rowid, x) VALUES ('q', 'b')",
  "INSERT INTO t(rowid, x) VALUES ('7', 'b') RETURNING rowid",
  "INSERT INTO t(rowid, x) VALUES (8.0, 'b') RETURNING rowid",
]);

scriptParity("OR ROLLBACK ends the transaction", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x UNIQUE)",
  "INSERT INTO t VALUES (1, 1), (2, 2), (3, 3)",
  "BEGIN",
  "INSERT INTO t VALUES (4, 4)",
  "UPDATE OR ROLLBACK t SET x = 9 WHERE id < 3",
  "SELECT * FROM t",
  "COMMIT",
  "SELECT changes(), total_changes(), last_insert_rowid()",
]);

scriptParity("the codes and counters of failed statements (1)", [
  "CREATE TABLE t(a TEXT PRIMARY KEY, b UNIQUE)",
  "INSERT INTO t VALUES ('x', 1)",
  "INSERT INTO t VALUES ('x', 2)",
  "SELECT changes(), total_changes()",
  "INSERT INTO t VALUES ('y', 1)",
  "INSERT INTO t(rowid, a, b) VALUES (1, 'z', 9)",
]);

scriptParity("the codes and counters of failed statements (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, a NOT NULL, b CHECK (b > 0))",
  "INSERT INTO t VALUES (1, 1, 1),(2, 2, 2)",
  "INSERT INTO t VALUES (1, 1, 1)",
  "UPDATE t SET id = 2 WHERE id = 1",
  "UPDATE t SET id = NULL WHERE id = 1",
  "UPDATE t SET id = 'q' WHERE id = 1",
  "UPDATE t SET a = NULL",
  "UPDATE t SET b = 0",
  "SELECT changes()",
  "INSERT OR FAIL INTO t VALUES (3, 3, 3), (4, NULL, 4), (5, 5, 5)",
  "SELECT changes(), total_changes()",
  "SELECT * FROM t",
]);
