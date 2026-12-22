import { scriptParity } from "../helpers.ts";

scriptParity("excluded and the table itself in an upsert (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1)",
  "INSERT INTO t VALUES (1, 9) ON CONFLICT(id) DO UPDATE SET x = excluded.x + t.x RETURNING *",
  "INSERT INTO t VALUES (1, 9) ON CONFLICT(id) DO UPDATE SET x = x + 1 WHERE excluded.x < 5 RETURNING *",
  "SELECT * FROM t",
]);

scriptParity("excluded and the table itself in an upsert (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1)",
  "INSERT INTO t VALUES (1, 9) ON CONFLICT(id) DO UPDATE SET x = (SELECT excluded.x * 2) ",
  "SELECT * FROM t",
]);

scriptParity("excluded and the table itself in an upsert (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1)",
  "INSERT INTO t VALUES (1, 9) ON CONFLICT(id) DO UPDATE SET x = excluded.rowid + 100",
  "SELECT * FROM t",
]);

scriptParity("an alias of the table (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1)",
  "INSERT INTO t AS q VALUES (1, 9) ON CONFLICT(id) DO UPDATE SET x = excluded.x + q.x",
  "SELECT * FROM t",
]);

scriptParity("an alias of the table (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "UPDATE t AS q SET x = q.x + 1 WHERE q.id = 2 RETURNING *",
  "UPDATE t AS q SET x = t.x + 1",
]);

scriptParity("the schema of the table", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "UPDATE main.t SET x = 5 WHERE main.t.id = 1 RETURNING *",
  "DELETE FROM main.t WHERE t.id = 1 RETURNING *",
  "SELECT * FROM t",
]);

scriptParity("unknown columns are noticed even when no row is read (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1)",
  "INSERT INTO t VALUES (1, 9) ON CONFLICT(id) DO UPDATE SET nope = 1",
]);

scriptParity("unknown columns are noticed even when no row is read (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1, 9) ON CONFLICT(id) DO UPDATE SET x = nope",
]);

scriptParity("unknown columns are noticed even when no row is read (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "UPDATE t SET x = nope",
]);

scriptParity("unknown columns are noticed even when no row is read (4)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "UPDATE t SET nope = 1",
]);

scriptParity("unknown columns are noticed even when no row is read (5)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "DELETE FROM t WHERE nope",
]);

scriptParity("unknown columns are noticed even when no row is read (6)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1) ON CONFLICT(id) DO UPDATE SET x = excluded.nope",
  "INSERT INTO t VALUES (1,1) ON CONFLICT(id) DO UPDATE SET x = t.nope",
  "INSERT INTO t VALUES (1,1) ON CONFLICT(id) DO UPDATE SET x = 1 WHERE nope",
]);

scriptParity("as many values as columns (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "UPDATE t SET (id, x) = (1, 2, 3)",
]);

scriptParity("as many values as columns (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "UPDATE t SET (id, x) = 5",
]);

scriptParity("as many values as columns (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "UPDATE t SET (id, x) = (SELECT 5)",
]);

scriptParity("as many values as columns (4)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "UPDATE t SET x = (SELECT 5, 6)",
]);

scriptParity("as many values as columns (5)", ["CREATE TABLE t(id INTEGER PRIMARY KEY, x)", "UPDATE t SET x = (1, 2)"]);

scriptParity("what VALUES may not contain", [
  "CREATE TABLE t(a, b)",
  "INSERT INTO t VALUES (1, sum(2))",
  "INSERT INTO t VALUES (a, 1)",
  "INSERT INTO t VALUES ((1,2), 1)",
  "INSERT INTO t VALUES ((SELECT 1, 2), 1)",
  "INSERT INTO t VALUES (nofn(1), 1)",
  "INSERT INTO t VALUES (1, row_number() OVER ())",
]);
