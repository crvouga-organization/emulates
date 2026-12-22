import { scriptParity } from "../helpers.ts";

scriptParity("an UPDATE works its values out from the rows as they were before it (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "UPDATE t SET x = (SELECT sum(x) FROM t)",
  "SELECT * FROM t",
]);

scriptParity("an UPDATE works its values out from the rows as they were before it (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "UPDATE t SET x = (SELECT sum(x) FROM t AS o WHERE o.id <> t.id)",
  "SELECT * FROM t",
]);

scriptParity("an UPDATE works its values out from the rows as they were before it (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "UPDATE t SET x = x + 1 WHERE x < (SELECT max(x) FROM t) RETURNING *",
  "SELECT * FROM t",
]);

scriptParity("of several rows of FROM that go with a row, the last one counts", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE u(a, b)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "INSERT INTO u VALUES (1,'p'),(1,'q'),(3,'r')",
  "UPDATE t SET x = b FROM u WHERE a = id RETURNING *",
  "SELECT * FROM t",
]);

scriptParity("UPDATE … FROM the table itself, a join or a subquery (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "UPDATE t SET x = o.x + 10 FROM t AS o WHERE o.id = t.id + 1",
  "SELECT * FROM t",
]);

scriptParity("UPDATE … FROM the table itself, a join or a subquery (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "CREATE TABLE u(id INTEGER PRIMARY KEY, y)",
  "INSERT INTO u VALUES (1,10),(3,30)",
  "UPDATE t SET x = y FROM u WHERE u.id = t.id RETURNING *",
  "UPDATE t SET x = u.y + t.x FROM u LEFT JOIN t AS w ON w.id = u.id WHERE u.id = t.id",
  "SELECT * FROM t",
  "UPDATE t SET x = 0 FROM (SELECT id FROM u) AS s WHERE s.id = t.id",
  "SELECT * FROM t",
]);

scriptParity("row values in SET", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x, y)",
  "INSERT INTO t VALUES (1,1,1),(2,2,2)",
  "UPDATE t SET (x, y) = (SELECT x + 10, y + 20)",
  "UPDATE t SET (y, x) = (x, y) RETURNING *",
  "UPDATE t SET (x, y) = (SELECT 1, 2 WHERE 0) RETURNING *",
]);

scriptParity("the last of two assignments to a column counts", [
  "CREATE TABLE t(a)",
  "INSERT INTO t VALUES (3),(1),(2)",
  "UPDATE t SET a = 5, a = 6",
  "SELECT * FROM t",
]);

scriptParity("a DELETE finds its rows before it deletes one (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "DELETE FROM t WHERE x = (SELECT max(x) FROM t) OR x = (SELECT min(x) FROM t)",
  "SELECT * FROM t",
]);

scriptParity("a DELETE finds its rows before it deletes one (2)", [
  "CREATE TABLE t(x)",
  "INSERT INTO t VALUES (3),(1),(2)",
  "DELETE FROM t WHERE x IN (SELECT x FROM t ORDER BY x LIMIT 2)",
  "SELECT * FROM t",
]);

scriptParity("an INSERT reads all rows of its own table first (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "INSERT INTO t SELECT id + 10, x FROM t RETURNING *",
  "SELECT count(*) FROM t",
]);

scriptParity("an INSERT reads all rows of its own table first (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "INSERT INTO t SELECT max(id) + 1, sum(x) FROM t",
  "SELECT * FROM t",
]);

scriptParity("conditions apply the affinity of the columns", [
  "CREATE TABLE t(a INTEGER, b TEXT)",
  "INSERT INTO t VALUES ('5', 5)",
  "UPDATE t SET a = '7', b = 7 WHERE a = '5' AND b = 5",
  "SELECT typeof(a), typeof(b), a, b FROM t",
  "DELETE FROM t WHERE b = 7",
  "SELECT count(*) FROM t",
]);

scriptParity("CTEs of a statement that writes (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "WITH t AS (SELECT 7 AS v) UPDATE t SET x = (SELECT v FROM t) RETURNING *",
]);

scriptParity("CTEs of a statement that writes (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2)",
  "WITH c AS (SELECT max(x) AS v FROM t) UPDATE t SET x = v FROM c RETURNING *",
  "WITH c AS (SELECT 1 AS v) DELETE FROM t WHERE id IN (SELECT v FROM c) RETURNING *",
]);

scriptParity("CTEs of a statement that writes (3)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "WITH c(a, b) AS (VALUES (1, 2), (3, 4)) INSERT INTO t SELECT * FROM c RETURNING *",
  "SELECT * FROM t",
]);

scriptParity("CTEs of a statement that writes (4)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "WITH c(v) AS (SELECT 5) INSERT INTO t SELECT 1, v FROM c RETURNING (SELECT v FROM c)",
  "WITH c(v) AS (SELECT 5) INSERT INTO t VALUES (3, (SELECT v FROM c)) RETURNING *",
]);

scriptParity("rowids change by any of their names (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x)",
  "INSERT INTO t VALUES (1,1),(2,2),(3,3)",
  "UPDATE t SET rowid = 10 WHERE id = 1",
  "SELECT * FROM t",
]);

scriptParity("rowids change by any of their names (2)", [
  "CREATE TABLE t(a, b)",
  "INSERT INTO t VALUES (1, 2), (1, 3)",
  "CREATE UNIQUE INDEX i ON t(a)",
  "CREATE INDEX j ON t(nope + 1)",
  "CREATE INDEX j ON t(a) WHERE nope > 1",
  "UPDATE t SET a = (1, 2)",
  "UPDATE t SET (a, b) = 5",
  "UPDATE t SET (a, b) = (1, 2, 3)",
  "UPDATE t SET (a, b) = (SELECT 7, 8 WHERE 0)",
  "SELECT * FROM t",
  "UPDATE t SET rowid = rowid + 10",
  "SELECT rowid, * FROM t",
  "DELETE FROM t",
  "SELECT changes()",
]);

scriptParity("CREATE TABLE AS names and types its columns by the query (1)", [
  "CREATE TABLE a AS SELECT 1 AS x, 'b' AS X, 2",
  "SELECT * FROM a",
  "SELECT sql FROM sqlite_master",
]);

scriptParity("CREATE TABLE AS names and types its columns by the query (2)", [
  "CREATE TABLE s(p INTEGER, q TEXT COLLATE NOCASE)",
  "CREATE TABLE a AS SELECT p, q, p+1, q||'x' AS w FROM s",
  "SELECT sql FROM sqlite_master WHERE name = 'a'",
]);

scriptParity("rows of a table without rowids (1)", [
  "CREATE TABLE t(a PRIMARY KEY, b) WITHOUT ROWID",
  "INSERT INTO t VALUES (2,'x'),(1,'y') RETURNING *",
  "INSERT INTO t VALUES (2,'z') ON CONFLICT(a) DO UPDATE SET b = excluded.b || t.b RETURNING *",
  "UPDATE t SET a = a + 5 RETURNING *",
  "DELETE FROM t WHERE a > 6 RETURNING *",
  "SELECT * FROM t",
  "INSERT INTO t VALUES (9,9) RETURNING rowid",
]);

scriptParity("rows of a table without rowids (2)", [
  "CREATE TABLE t(a TEXT PRIMARY KEY, b) WITHOUT ROWID",
  "INSERT INTO t VALUES ('x', 1)",
  "INSERT INTO t VALUES ('x', 2)",
  "INSERT INTO t VALUES (NULL, 2)",
]);

scriptParity("defaults of columns that an INSERT does not name (1)", [
  "CREATE TABLE t(a, b DEFAULT (1+1), c DEFAULT 'x')",
  "INSERT INTO t(a) VALUES (1) RETURNING *",
  "INSERT INTO t SELECT 1, 2 WHERE 0",
  "INSERT INTO t(a) SELECT 1, 2 WHERE 0",
  "INSERT INTO t VALUES (1,2,3),(4,5)",
  "INSERT INTO t(a, a) VALUES (1, 2) RETURNING *",
  "INSERT INTO t(a, nope) VALUES (1, 2)",
  "INSERT INTO t(rowid, rowid) VALUES (1, 2)",
  "INSERT INTO t VALUES (1)",
  "INSERT INTO t(a, b) VALUES (1)",
]);

scriptParity("defaults of columns that an INSERT does not name (2)", [
  "CREATE TABLE t(a INTEGER PRIMARY KEY DEFAULT 5, b DEFAULT (1+1))",
  "INSERT INTO t(b) VALUES (1)",
  "INSERT INTO t DEFAULT VALUES",
  "SELECT * FROM t",
]);

scriptParity("generated columns follow the columns they are made of, and the rowid (1)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x, y AS (x * 2), z AS (y + 1) STORED)",
  "INSERT INTO t(id, x) VALUES (1,1),(2,5) RETURNING *",
  "UPDATE t SET x = y RETURNING *",
  "SELECT * FROM t WHERE y = 20",
  "DELETE FROM t WHERE y = 4 RETURNING *",
  "SELECT * FROM t",
]);

scriptParity("generated columns follow the columns they are made of, and the rowid (2)", [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, g AS (id * 2) STORED, v AS (id * 3))",
  "INSERT INTO t(id) VALUES (NULL) RETURNING *",
  "INSERT INTO t DEFAULT VALUES RETURNING *",
  "UPDATE t SET id = id + 10 RETURNING *",
  "SELECT * FROM t",
]);

scriptParity("generated columns follow the columns they are made of, and the rowid (3)", [
  "CREATE TABLE t(a, g AS (a * 2), b, s AS (a + b) STORED)",
  "INSERT INTO t VALUES (1, 2) RETURNING *",
  "INSERT INTO t VALUES (1, 2, 3)",
  "INSERT INTO t(a, g) VALUES (1, 2)",
  "INSERT INTO t SELECT 5, 6 RETURNING *",
  "UPDATE t SET g = 1",
  "UPDATE t SET (a, s) = (1, 2)",
]);
