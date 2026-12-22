import { scriptParity } from "../helpers.ts";

scriptParity("the newest trigger fires first", [
  "CREATE TABLE t(x)",
  "CREATE TABLE log(a)",
  "CREATE TRIGGER g1 AFTER INSERT ON t BEGIN INSERT INTO log VALUES ('g1'); END",
  "CREATE TRIGGER g2 AFTER INSERT ON t BEGIN INSERT INTO log VALUES ('g2'); END",
  "CREATE TRIGGER a3 AFTER INSERT ON t BEGIN INSERT INTO log VALUES ('a3'); END",
  "INSERT INTO t VALUES (1)",
  "SELECT * FROM log",
]);

scriptParity("OLD and NEW, with their rowids (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a, b, c, d)",
  "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.rowid, new.id, new.x, (SELECT count(*) FROM t)); END",
  "CREATE TRIGGER g0 BEFORE INSERT ON t BEGIN INSERT INTO log VALUES (new.rowid, new.id, new.x, (SELECT count(*) FROM t)); END",
  "INSERT INTO t(x) VALUES (5),(6)",
  "INSERT INTO t VALUES (10, 5)",
  "SELECT * FROM log",
]);

scriptParity("OLD and NEW, with their rowids (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a, b, c, d)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "CREATE TRIGGER g AFTER UPDATE ON t WHEN new.x > old.x BEGIN INSERT INTO log SELECT old.rowid, new.rowid, x, (SELECT max(x) FROM t) FROM t WHERE id = old.id; END",
  "UPDATE t SET x = x + 1, id = id + 10",
  "SELECT * FROM log",
]);

scriptParity("OLD and NEW, with their rowids (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a, b, c, d)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "CREATE TRIGGER g AFTER DELETE ON t BEGIN INSERT INTO log(a, b) VALUES (old.rowid, old.x); DELETE FROM log WHERE a = old.id - 1; UPDATE log SET c = old.x WHERE a = old.rowid; END",
  "DELETE FROM t",
  "SELECT * FROM log",
]);

scriptParity("BEFORE triggers change what an UPDATE goes on with (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "CREATE TRIGGER g BEFORE UPDATE ON t WHEN new.id = 1 BEGIN UPDATE t SET x = 100 WHERE id = 2; DELETE FROM t WHERE id = 3; UPDATE t SET x = 50 WHERE id = 1; END",
  "UPDATE t SET x = x + 1 RETURNING *",
  "SELECT * FROM t",
]);

scriptParity("BEFORE triggers change what an UPDATE goes on with (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x, y)",
  "INSERT INTO t VALUES (1,1,1),(2,2,2)",
  "CREATE TRIGGER g BEFORE UPDATE OF x ON t BEGIN UPDATE t SET y = 77 WHERE id = old.id; END",
  "UPDATE t SET x = x + 1",
  "SELECT * FROM t",
]);

scriptParity("an upsert fires the triggers of both INSERT and UPDATE", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a, b, c)",
  "CREATE TRIGGER bi BEFORE INSERT ON t BEGIN INSERT INTO log VALUES ('bi', new.id, new.x); END",
  "CREATE TRIGGER ai AFTER INSERT ON t BEGIN INSERT INTO log VALUES ('ai', new.id, new.x); END",
  "CREATE TRIGGER bu BEFORE UPDATE ON t BEGIN INSERT INTO log VALUES ('bu', old.x, new.x); END",
  "CREATE TRIGGER au AFTER UPDATE OF x ON t BEGIN INSERT INTO log VALUES ('au', old.x, new.x); END",
  "INSERT INTO t VALUES (1, 1)",
  "INSERT INTO t VALUES (1, 9) ON CONFLICT DO UPDATE SET x = excluded.x + 1",
  "SELECT * FROM log",
  "SELECT changes(), total_changes()",
]);

scriptParity("a statement that fails in a trigger takes back all that both wrote (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TRIGGER g AFTER INSERT ON t WHEN new.id = 2 BEGIN SELECT RAISE(ABORT, 'no'); END",
  "INSERT INTO t VALUES (1,1),(2,2) RETURNING *",
  "SELECT * FROM t",
  "INSERT INTO t VALUES (2,2)",
  "SELECT * FROM t",
]);

scriptParity("a statement that fails in a trigger takes back all that both wrote (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a)",
  "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); SELECT RAISE(ABORT, 'no'); END",
  "INSERT INTO t VALUES (2,2)",
  "SELECT * FROM t",
  "SELECT * FROM log",
]);

scriptParity("a statement that fails in a trigger takes back all that both wrote (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a UNIQUE)",
  "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.x); INSERT INTO log VALUES (new.x + 1); END",
  "INSERT INTO t VALUES (1, 1)",
  "INSERT INTO t VALUES (2, 0)",
  "SELECT * FROM t",
  "SELECT * FROM log",
  "INSERT OR IGNORE INTO t VALUES (2, 0)",
  "SELECT * FROM t",
  "SELECT * FROM log",
  "INSERT OR REPLACE INTO t VALUES (3, 2)",
  "SELECT * FROM log",
]);

scriptParity("RAISE(FAIL) keeps the rows before it, and its own", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a)",
  "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); SELECT RAISE(FAIL, 'constraint failed') WHERE new.id = 2; END",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "SELECT * FROM t",
  "SELECT * FROM log",
]);

scriptParity("RAISE(ROLLBACK) ends the transaction", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TRIGGER g AFTER UPDATE ON t WHEN new.x = 3 BEGIN SELECT RAISE(ROLLBACK, 'rb'); END",
  "INSERT INTO t VALUES (1, 1), (2, 2), (3, 3)",
  "BEGIN",
  "INSERT INTO t VALUES (4, 4)",
  "UPDATE t SET x = x + 1",
  "SELECT * FROM t",
  "COMMIT",
]);

scriptParity(
  "names in the program of a trigger (1)",
  [
    "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
    "CREATE TABLE u(y)",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO u SELECT new.x LIMIT new.id; SELECT new.nope; END",
    "INSERT INTO t VALUES (3, 5)",
    "SELECT * FROM u",
  ],
  { counters: false },
);

scriptParity(
  "names in the program of a trigger (2)",
  [
    "CREATE TABLE t(a, b)",
    "CREATE TABLE log(x)",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES (a); END",
    "INSERT INTO t VALUES (1, 2)",
    "DROP TRIGGER g",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log SELECT old.a; END",
    "INSERT INTO t VALUES (1, 2)",
    "DROP TRIGGER g",
    "CREATE TRIGGER g AFTER INSERT ON t WHEN new.nope BEGIN SELECT 1; END",
    "INSERT INTO t VALUES (1, 2)",
  ],
  { counters: false },
);
