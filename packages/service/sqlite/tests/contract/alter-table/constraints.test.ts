import { scriptParity } from "../helpers.ts";

/** The constraints that a column comes with hold for it as if it had always been there, and go with it. */
scriptParity(
  "ADD COLUMN with a foreign key",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE p(id INTEGER PRIMARY KEY)",
    "INSERT INTO p VALUES (1), (2)",
    "CREATE TABLE t(a)",
    "ALTER TABLE t ADD COLUMN n INT REFERENCES p(id) ON DELETE CASCADE",
    "INSERT INTO t VALUES (1, 99)",
    "INSERT INTO t VALUES (1, 1), (2, 2)",
    "DELETE FROM p WHERE id = 1",
    "SELECT * FROM t",
    "PRAGMA foreign_key_list(t)",
    "SELECT sql FROM sqlite_master WHERE name = 't'",
  ],
  { counters: false },
);

scriptParity(
  "ADD COLUMN with a CHECK",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE t(a)",
    "INSERT INTO t VALUES (1)",
    "ALTER TABLE t ADD COLUMN b INT CHECK (b > 0)",
    "INSERT INTO t VALUES (1, -5)",
    "INSERT INTO t VALUES (1, 5)",
    "UPDATE t SET b = 0",
    "ALTER TABLE t ADD COLUMN c INT DEFAULT -1 CHECK (c > 0)",
    "ALTER TABLE t ADD COLUMN d INT CONSTRAINT named CHECK (d <> 7)",
    "INSERT INTO t(d) VALUES (7)",
    "SELECT * FROM t",
  ],
  { counters: false },
);

scriptParity(
  "ADD COLUMN with a collation",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE t(a)",
    "INSERT INTO t VALUES (1)",
    "ALTER TABLE t ADD COLUMN b TEXT COLLATE NOCASE DEFAULT 'x'",
    "SELECT * FROM t WHERE b = 'X'",
    "CREATE UNIQUE INDEX i ON t(b)",
    "INSERT INTO t VALUES (2, 'X')",
  ],
  { counters: false },
);

scriptParity(
  "ADD COLUMN with NOT NULL",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE t(a)",
    "INSERT INTO t VALUES (1)",
    "ALTER TABLE t ADD COLUMN b INT NOT NULL DEFAULT 3",
    "INSERT INTO t VALUES (2, NULL)",
    "INSERT INTO t(a) VALUES (2)",
    "SELECT * FROM t",
  ],
  { counters: false },
);

scriptParity(
  "ADD COLUMN with a generated column",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE t(a INT)",
    "INSERT INTO t VALUES (1)",
    "ALTER TABLE t ADD COLUMN b INT AS (a * 2)",
    "SELECT * FROM t",
    "INSERT INTO t VALUES (5)",
    "SELECT * FROM t WHERE b = 10",
    "ALTER TABLE t ADD COLUMN c INT NOT NULL AS (nullif(a, 1))",
    "ALTER TABLE t ADD COLUMN d INT NOT NULL AS (a)",
    "SELECT * FROM t",
  ],
  { counters: false },
);

scriptParity(
  "ADD COLUMN with a STRICT table",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE t(a INT) STRICT",
    "INSERT INTO t VALUES (1)",
    "ALTER TABLE t ADD COLUMN b INT DEFAULT 'x'",
    "ALTER TABLE t ADD COLUMN c WHAT",
    "ALTER TABLE t ADD COLUMN d",
    "ALTER TABLE t ADD COLUMN e TEXT DEFAULT 5",
    "SELECT * FROM t",
  ],
  { counters: false },
);

scriptParity(
  "ADD COLUMN with triggers that name the column",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE t(a)",
    "CREATE TABLE l(x, y)",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO l VALUES (new.a, new.b); END",
    "ALTER TABLE t ADD COLUMN b",
    "INSERT INTO t VALUES (1, 2)",
    "SELECT * FROM l",
  ],
  { counters: false },
);

scriptParity(
  "ADD COLUMN with a view of all columns",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE t(a)",
    "CREATE VIEW v AS SELECT * FROM t",
    "INSERT INTO t VALUES (1)",
    "ALTER TABLE t ADD COLUMN b DEFAULT 2",
    "SELECT * FROM v",
  ],
  { counters: false },
);

scriptParity(
  "DROP COLUMN takes the constraints of the column along",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE p(id INTEGER PRIMARY KEY)",
    "CREATE TABLE t(a, b CHECK (b > 0), c REFERENCES p, d, CHECK (d > 0))",
    "INSERT INTO p VALUES (1)",
    "INSERT INTO t VALUES (1, 1, 1, 1)",
    "ALTER TABLE t DROP COLUMN c",
    "ALTER TABLE t DROP COLUMN b",
    "ALTER TABLE t DROP COLUMN d",
    "INSERT INTO t(a, d) VALUES (5, 5)",
    "DELETE FROM p",
    "SELECT * FROM t",
  ],
  { counters: false },
);

scriptParity(
  "names in constraints follow a rename",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE p(id INTEGER PRIMARY KEY)",
    "CREATE TABLE t(a INT CHECK (a > 0), b REFERENCES p(id), UNIQUE (a))",
    "ALTER TABLE t RENAME COLUMN a TO z",
    "INSERT INTO t VALUES (-1, NULL)",
    "ALTER TABLE p RENAME TO q",
    "ALTER TABLE q RENAME COLUMN id TO key",
    "INSERT INTO t VALUES (1, 5)",
    "INSERT INTO q VALUES (5)",
    "INSERT INTO t VALUES (1, 5)",
    "INSERT INTO t VALUES (1, 5)",
    "SELECT sql FROM sqlite_master ORDER BY name",
  ],
  { counters: false },
);

scriptParity(
  "ADD COLUMN that is rolled back",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE p(id INTEGER PRIMARY KEY)",
    "BEGIN",
    "CREATE TABLE t(a)",
    "ALTER TABLE t ADD COLUMN n INT REFERENCES p(id)",
    "ROLLBACK",
    "CREATE TABLE t(a)",
    "INSERT INTO t VALUES (1)",
    "PRAGMA foreign_key_list(t)",
  ],
  { counters: false },
);

scriptParity(
  "ADD COLUMN and its default",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE p(id INTEGER PRIMARY KEY)",
    "CREATE TABLE t(a)",
    "ALTER TABLE t ADD COLUMN b DEFAULT CURRENT_TIMESTAMP",
    "INSERT INTO t(a) VALUES (1)",
    "ALTER TABLE t ADD COLUMN c DEFAULT CURRENT_TIMESTAMP",
    "ALTER TABLE t ADD COLUMN d DEFAULT (1 + 2)",
    "ALTER TABLE t ADD COLUMN e DEFAULT (abs(1))",
    "ALTER TABLE t ADD COLUMN f DEFAULT -5",
    "ALTER TABLE t ADD COLUMN g DEFAULT (-5.5)",
    "ALTER TABLE t ADD COLUMN h DEFAULT (CAST('7' AS INT))",
    "ALTER TABLE t ADD COLUMN i DEFAULT true",
    "ALTER TABLE t ADD COLUMN j DEFAULT (NULL)",
    "ALTER TABLE t ADD COLUMN k NOT NULL DEFAULT (NULL)",
    "ALTER TABLE t ADD COLUMN l INT NOT NULL",
    "ALTER TABLE t ADD COLUMN m INT NOT NULL DEFAULT 0",
    "ALTER TABLE t ADD COLUMN n INT REFERENCES p",
    "ALTER TABLE t ADD COLUMN o INT REFERENCES p DEFAULT 1",
    "ALTER TABLE t ADD COLUMN p INT REFERENCES p DEFAULT NULL",
    "ALTER TABLE t ADD COLUMN q AS (a + 1)",
    "ALTER TABLE t ADD COLUMN r AS (a + 1) STORED",
    "ALTER TABLE t ADD COLUMN s DEFAULT x'00'",
    "ALTER TABLE t ADD COLUMN u DEFAULT (~5)",
    "ALTER TABLE t ADD COLUMN v DEFAULT (- -5)",
    "ALTER TABLE t ADD COLUMN w UNIQUE",
    "ALTER TABLE t ADD COLUMN x CHECK (a > 5)",
    "ALTER TABLE t ADD COLUMN y CHECK (a > 0)",
    "ALTER TABLE t ADD COLUMN z TEXT DEFAULT hello",
    "SELECT a, f, g, h, i, j, m, n, p, q, v, y, z FROM t",
    "PRAGMA foreign_keys=OFF",
    "ALTER TABLE t ADD COLUMN aa INT REFERENCES p DEFAULT 1",
  ],
  { counters: false },
);
