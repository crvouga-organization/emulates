import { scriptParity } from "../helpers.ts";

/**
 * An UPDATE or DELETE goes through its rows in the order of the table, whatever index it finds them with.
 * That decides whether a unique key is free for a row when several move along it. (Without RETURNING and
 * triggers, SQLite may also follow an index that the statement leaves alone; which one is up to its planner.)
 */
const SETUP = [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, a INT, b INT, c INT)",
  "INSERT INTO t VALUES (1,2,9,1),(2,1,8,2),(3,5,7,3),(4,4,6,4)",
  "CREATE UNIQUE INDEX ta ON t(a)",
  "CREATE UNIQUE INDEX tb ON t(b)",
  "CREATE TABLE w(k TEXT PRIMARY KEY, a INT) WITHOUT ROWID",
  "CREATE INDEX wa ON w(a)",
  "INSERT INTO w VALUES ('x', 3), ('y', 2), ('z', 1)",
  "CREATE TABLE log(id)",
  "CREATE TABLE p(id INTEGER PRIMARY KEY, a INT)",
  "CREATE INDEX pa ON p(a)",
  "INSERT INTO p VALUES (1, 3), (2, 2), (3, 1)",
  "CREATE TRIGGER g AFTER UPDATE ON p BEGIN INSERT INTO log VALUES (new.id); END",
  "CREATE TRIGGER g2 AFTER DELETE ON p BEGIN INSERT INTO log VALUES (-old.id); END",
];

for (const sql of [
  "UPDATE t SET a = a + 1 WHERE a > 0",
  "UPDATE t SET a = a + 1 WHERE a > 0 RETURNING id",
  "UPDATE t SET c = 5 WHERE a > 0 RETURNING id",
  "UPDATE t SET b = b + 1 WHERE a > 0 RETURNING id",
  "UPDATE t SET b = b - 1 WHERE a > 0 RETURNING id",
  "UPDATE OR REPLACE t SET c = 5 WHERE a > 0 RETURNING id",
  "UPDATE t SET c = 5 WHERE a > 0 AND a IN (SELECT a FROM t) RETURNING id",
  "UPDATE t SET id = id + 10 WHERE a > 0 RETURNING id",
  "DELETE FROM t WHERE a > 0 RETURNING id",
  "DELETE FROM t WHERE a > 0 AND EXISTS (SELECT 1) RETURNING id",
  "DELETE FROM t WHERE a = 5 OR b = 9 RETURNING id",
  "UPDATE t SET c = 5 WHERE a = 5 OR b = 9 RETURNING id",
  "UPDATE w SET a = a + 1 WHERE a > 0 RETURNING k",
  "DELETE FROM w WHERE a > 0 RETURNING k",
  "UPDATE w SET k = k || 'q' WHERE a > 0 RETURNING k",
  "UPDATE p SET id = id WHERE a > 0",
  "DELETE FROM p WHERE a > 0",
  "UPDATE t SET c = (SELECT max(c) + 1 FROM t) WHERE a > 0 RETURNING id, c",
  "UPDATE t SET a = p.a + 10 FROM p WHERE p.a > 0 AND p.id = t.id RETURNING t.id",
])
  scriptParity(sql, [...SETUP, sql, "SELECT * FROM t ORDER BY id", "SELECT * FROM w ORDER BY k", "SELECT id FROM log"]);
