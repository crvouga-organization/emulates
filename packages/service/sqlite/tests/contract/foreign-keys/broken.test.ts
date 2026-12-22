import { scriptParity } from "../helpers.ts";

/** A statement that has to look into a foreign key fails as a whole when the key makes no sense, whatever the rows. */
scriptParity(
  "a foreign key without its parent table",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE c(id INTEGER PRIMARY KEY, p INT REFERENCES gone(id), x)",
    "INSERT INTO c VALUES (1, 1, 1)",
    "INSERT INTO c VALUES (1, NULL, 1)",
    "INSERT INTO c(id) VALUES (3)",
    "PRAGMA foreign_keys=OFF",
    "INSERT INTO c VALUES (1, 1, 1), (2, NULL, 2)",
    "PRAGMA foreign_keys=ON",
    "UPDATE c SET x = 5",
    "UPDATE c SET p = NULL",
    "UPDATE c SET p = 2",
    "UPDATE c SET id = id + 5",
    "DELETE FROM c WHERE id = 1",
    "DELETE FROM c WHERE id = 99",
    "DELETE FROM c",
    "INSERT INTO c SELECT 1, 1, 1 WHERE 0",
    "UPDATE c SET p = 1 WHERE 0",
    "INSERT OR IGNORE INTO c VALUES (1, 1, 1)",
    "INSERT INTO c VALUES (1, 1, 1) ON CONFLICT DO UPDATE SET x = 1",
    "SELECT * FROM c",
    "CREATE TABLE gone(id INTEGER PRIMARY KEY)",
    "INSERT INTO gone VALUES (1)",
    "INSERT INTO c VALUES (7, 1, 1)",
    "DELETE FROM c WHERE id = 1",
    "DROP TABLE c",
  ],
  { counters: false },
);

scriptParity(
  "a foreign key on a column the parent does not have",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE p(id INTEGER PRIMARY KEY, u UNIQUE)",
    "CREATE TABLE c(a REFERENCES p(nope), b)",
    "INSERT INTO c VALUES (NULL, 1)",
    "UPDATE c SET b = 1",
    "UPDATE c SET a = 1",
    "DELETE FROM c",
    "INSERT INTO p VALUES (1, 1)",
    "DELETE FROM p",
    "SELECT * FROM p",
  ],
  { counters: false },
);

scriptParity(
  "a foreign key with fewer columns than the key of the parent",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE p(a, b, PRIMARY KEY (a, b))",
    "CREATE TABLE c(x REFERENCES p)",
    "INSERT INTO c VALUES (NULL)",
    "INSERT INTO c VALUES (1)",
    "DELETE FROM c",
    "INSERT INTO p VALUES (1, 2)",
    "DELETE FROM p",
  ],
  { counters: false },
);

scriptParity(
  "a foreign key on its own table",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE t(id INTEGER PRIMARY KEY, up INT REFERENCES t)",
    "INSERT INTO t VALUES (1, NULL), (2, 1), (3, 3)",
    "DELETE FROM t WHERE id = 1",
    "DELETE FROM t",
  ],
  { counters: false },
);

scriptParity(
  "a foreign key in an attached database",
  [
    "PRAGMA foreign_keys=ON",
    "ATTACH ':memory:' AS o",
    "CREATE TABLE o.c(p REFERENCES gone(id))",
    "INSERT INTO o.c VALUES (1)",
    "CREATE TABLE gone(id INTEGER PRIMARY KEY)",
    "INSERT INTO gone VALUES (1)",
    "INSERT INTO o.c VALUES (1)",
  ],
  { counters: false },
);

scriptParity(
  "a foreign key of a temporary table",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TEMP TABLE c(p REFERENCES gone(id))",
    "INSERT INTO c VALUES (1)",
    "INSERT INTO c VALUES (NULL)",
  ],
  { counters: false },
);

scriptParity(
  "a foreign key met by a trigger",
  [
    "PRAGMA foreign_keys=ON",
    "CREATE TABLE c(p REFERENCES gone(id))",
    "CREATE TABLE l(x)",
    "CREATE TRIGGER g AFTER INSERT ON l BEGIN INSERT INTO c VALUES (NULL); END",
    "INSERT INTO l VALUES (1)",
    "SELECT * FROM l",
  ],
  { counters: false },
);
