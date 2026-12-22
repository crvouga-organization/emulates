import { scriptParity } from "../helpers.ts";

scriptParity("names in RETURNING (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2) RETURNING t.*",
]);

scriptParity("names in RETURNING (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2) RETURNING rowid, _rowid_, ID, X, x+1, x AS y, t.x",
]);

scriptParity("names in RETURNING (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "UPDATE t AS q SET x = 3 WHERE q.id = 2 RETURNING q.x",
  "UPDATE t AS q SET x = 3 WHERE q.id = 2 RETURNING t.x",
  "DELETE FROM t AS q WHERE q.id = 2 RETURNING q.x",
  "DELETE FROM t AS q WHERE q.id = 2 RETURNING t.x",
]);

scriptParity("RETURNING knows only the table that is written (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "UPDATE t SET x = o.x + 10 FROM t AS o WHERE o.id = t.id + 1 RETURNING o.x",
]);

scriptParity("RETURNING knows only the table that is written (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1) RETURNING nope",
]);

scriptParity("RETURNING takes neither aggregates nor windows (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1) RETURNING count(*)",
]);

scriptParity("RETURNING takes neither aggregates nor windows (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1) RETURNING row_number() OVER ()",
]);

scriptParity("subqueries in RETURNING see each row right after it was written (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2) RETURNING (SELECT count(*) FROM t), (SELECT max(x) FROM t WHERE t.id <= id)",
]);

scriptParity("subqueries in RETURNING see each row right after it was written (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "DELETE FROM t WHERE id = 1 RETURNING id, (SELECT count(*) FROM t)",
  "SELECT * FROM t",
]);

scriptParity("subqueries in RETURNING see each row right after it was written (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(5,5),(7,7)",
  "INSERT INTO t VALUES (8,8),(9,9) RETURNING (SELECT count(*) FROM t), x",
  "UPDATE t SET x = x + 1 RETURNING (SELECT sum(x) FROM t), x",
  "DELETE FROM t RETURNING (SELECT count(*) FROM t), x",
]);

scriptParity("subqueries in RETURNING do not see what AFTER triggers write (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a)",
  "INSERT INTO t VALUES (1,1),(5,5),(7,7)",
  "CREATE TRIGGER g2 AFTER DELETE ON t BEGIN INSERT INTO log VALUES (-old.id); END",
  "DELETE FROM t WHERE id < 7 RETURNING (SELECT count(*) FROM log), (SELECT count(*) FROM t), (SELECT count(*) FROM log WHERE a < x)",
  "SELECT * FROM log",
]);

scriptParity("subqueries in RETURNING do not see what AFTER triggers write (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a)",
  "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); END",
  "INSERT INTO t VALUES (1,1),(5,5),(7,7) RETURNING (SELECT count(*) FROM log), (SELECT count(*) FROM t), (SELECT count(*) FROM log WHERE a < x)",
  "SELECT * FROM log",
]);

scriptParity("subqueries in RETURNING do not see what AFTER triggers write (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a)",
  "INSERT INTO t VALUES (1,1),(5,5),(7,7)",
  "CREATE TRIGGER g AFTER UPDATE ON t BEGIN INSERT INTO log VALUES (new.id); END",
  "UPDATE t SET x = x + 1 RETURNING (SELECT count(*) FROM log), (SELECT sum(x) FROM t), (SELECT sum(x) FROM t WHERE t.id > 0 OR t.id = x)",
  "SELECT * FROM log",
]);

scriptParity("subqueries in RETURNING do not see what AFTER triggers write (4)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE log(a)",
  "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); END",
  "INSERT INTO t VALUES (1,1)",
  "INSERT INTO t VALUES (2,2),(3,3),(1,9)",
  "SELECT * FROM log",
  "INSERT INTO t VALUES (5,5) RETURNING (SELECT count(*) FROM log)",
  "CREATE TRIGGER g2 AFTER DELETE ON t BEGIN INSERT INTO log VALUES (-old.id); END",
  "DELETE FROM t RETURNING (SELECT count(*) FROM log), (SELECT count(*) FROM t)",
]);

scriptParity("RETURNING gives the row before its AFTER triggers change it (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(5,5),(7,7)",
  "CREATE TRIGGER g AFTER UPDATE ON t BEGIN UPDATE t SET x = 100 WHERE id = new.id; END",
  "UPDATE t SET x = x + 1 RETURNING *",
  "SELECT * FROM t",
]);

scriptParity("RETURNING gives the row before its AFTER triggers change it (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TRIGGER g AFTER INSERT ON t BEGIN UPDATE t SET x = 100 WHERE id = new.id; END",
  "INSERT INTO t VALUES (1,1) RETURNING *",
  "SELECT * FROM t",
]);

scriptParity("RETURNING gives the row before its AFTER triggers change it (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT RAISE(IGNORE); END",
  "INSERT INTO t VALUES (1,1),(2,2) RETURNING *",
  "SELECT * FROM t",
]);
