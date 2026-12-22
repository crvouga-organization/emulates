import { scriptParity } from "../helpers.ts";

/** SQLite takes a name in single quotes wherever only a name can stand. */
const counters = false;

scriptParity(
  "names of tables and columns in single quotes",
  [
    "CREATE TABLE 'my t' ('id' INTEGER PRIMARY KEY, 'a b' TEXT)",
    "INSERT INTO 'my t' ('id', 'a b') VALUES (1, 'x')",
    "SELECT * FROM 'my t'",
    "SELECT \"a b\" FROM 'my t'",
    "SELECT 'a b' FROM 'my t'",
    "SELECT 'my t'.id FROM 'my t'",
    "UPDATE 'my t' SET 'a b' = 'y'",
    "SELECT * FROM 'my t'",
    "DELETE FROM 'my t' WHERE id = 1",
    "SELECT count(*) FROM 'my t'",
    "DROP TABLE 'my t'",
    "SELECT name FROM sqlite_master",
  ],
  { counters },
);

scriptParity(
  "names of indexes, views and triggers in single quotes",
  [
    "CREATE TABLE t(a, b, PRIMARY KEY('a'))",
    "CREATE INDEX 'i x' ON 't'(b)",
    "SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name",
    "DROP INDEX 'i x'",
    "CREATE VIEW 'v v' AS SELECT 1 AS 'one two'",
    "SELECT * FROM 'v v'",
    "SELECT \"one two\" FROM 'v v'",
    "DROP VIEW 'v v'",
    "CREATE TRIGGER 'tr' AFTER INSERT ON 't' BEGIN SELECT 1; END",
    "INSERT INTO t VALUES (1, 2)",
    "DROP TRIGGER 'tr'",
    "SELECT a 'x y' FROM t",
    "SELECT 't'.* FROM t",
    "SELECT x.a FROM t AS 'x'",
    "SELECT x.a FROM t 'x'",
    "ALTER TABLE 't' RENAME TO 'u'",
    "ALTER TABLE u RENAME COLUMN 'a' TO 'z'",
    "ALTER TABLE u ADD COLUMN 'n n' INTEGER",
    "SELECT * FROM u",
    "SELECT 'main'.u.z FROM u",
  ],
  { counters },
);

scriptParity(
  "names in constraints, savepoints and WITH in single quotes",
  [
    "CREATE TABLE p('id' INTEGER PRIMARY KEY)",
    "CREATE TABLE c(x, FOREIGN KEY ('x') REFERENCES 'p'('id'))",
    "CREATE TABLE d(x REFERENCES 'p' ('id'))",
    "CREATE TABLE e(x, CONSTRAINT 'uq' UNIQUE ('x'))",
    "INSERT INTO e('x') VALUES (1)",
    "INSERT INTO e VALUES (1) ON CONFLICT('x') DO UPDATE SET 'x' = 5",
    "SELECT * FROM e",
    "SELECT * FROM pragma_foreign_key_list('c')",
    "SAVEPOINT 's 1'",
    "INSERT INTO e VALUES (6)",
    "ROLLBACK TO 's 1'",
    "RELEASE 's 1'",
    "SELECT * FROM e",
    "WITH 'c c' AS (SELECT 1 AS q) SELECT * FROM 'c c'",
    "WITH w('a b') AS (SELECT 1) SELECT \"a b\" FROM w",
    "CREATE VIRTUAL TABLE 'v t' USING fts5(a)",
    "SELECT count(*) FROM 'v t'",
    "ATTACH ':memory:' AS 'o o'",
    "CREATE TABLE 'o o'.t(a)",
    "SELECT * FROM 'o o'.t",
  ],
  { counters },
);
