import { scriptParity } from "../helpers.ts";

/** SQLite makes one index for each key, in its own order. They show in the schema, and decide which broken key an error names. */
for (const table of [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, a UNIQUE)",
  "CREATE TABLE t(id INTEGER PRIMARY KEY, a UNIQUE) WITHOUT ROWID",
  "CREATE TABLE t(id INT PRIMARY KEY, a UNIQUE) WITHOUT ROWID",
  "CREATE TABLE t(a UNIQUE, id INTEGER, b UNIQUE, PRIMARY KEY (id), UNIQUE (a, b)) WITHOUT ROWID",
  "CREATE TABLE t(a UNIQUE, id INT, b UNIQUE, PRIMARY KEY (id), UNIQUE (a, b)) WITHOUT ROWID",
  "CREATE TABLE t(a UNIQUE, id TEXT PRIMARY KEY, b UNIQUE)",
  "CREATE TABLE t(id INTEGER, b, UNIQUE (b), PRIMARY KEY (id, b), UNIQUE (id))",
  "CREATE TABLE t(id INTEGER, b UNIQUE, PRIMARY KEY (id DESC))",
  "CREATE TABLE t(a UNIQUE UNIQUE, b UNIQUE, UNIQUE (a), UNIQUE (b, a), UNIQUE (b, a))",
  "CREATE TABLE t(a PRIMARY KEY UNIQUE)",
  "CREATE TABLE t(id INTEGER PRIMARY KEY UNIQUE, b UNIQUE)",
  "CREATE TABLE t(id INTEGER PRIMARY KEY, b UNIQUE, UNIQUE (id))",
  "CREATE TABLE t(id INTEGER UNIQUE PRIMARY KEY, b UNIQUE) WITHOUT ROWID",
  "CREATE TABLE t(a TEXT COLLATE NOCASE UNIQUE, UNIQUE (a COLLATE BINARY), UNIQUE (a COLLATE NOCASE))",
  "CREATE TABLE t(a UNIQUE, b, UNIQUE (a DESC))",
  "CREATE TABLE t(a UNIQUE PRIMARY KEY)",
  "CREATE TABLE t(a UNIQUE, PRIMARY KEY (a))",
  "CREATE TABLE t(a, b, PRIMARY KEY (a, b), UNIQUE (b, a), UNIQUE (a, b))",
])
  scriptParity(table, [
    table,
    "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' ORDER BY name",
    'SELECT l.seq, l.name, l."unique", l.origin, i.name AS "column" FROM pragma_index_list(\'t\') l, pragma_index_info(l.name) i ORDER BY 1, i.seqno',
  ]);

scriptParity("the index of a key goes with its table only", [
  "CREATE TABLE t(a UNIQUE, b)",
  "DROP INDEX sqlite_autoindex_t_1",
  "DROP INDEX IF EXISTS sqlite_autoindex_t_1",
  "INSERT INTO t VALUES (1, 1)",
  "INSERT INTO t VALUES (1, 1)",
  "CREATE UNIQUE INDEX tb ON t(b)",
  "DROP INDEX tb",
  "INSERT INTO t VALUES (2, 1)",
  "DROP TABLE t",
  "SELECT name FROM sqlite_master",
]);

scriptParity("a row that breaks several keys at once", [
  "CREATE TABLE a(id INTEGER PRIMARY KEY, x UNIQUE, y UNIQUE)",
  "CREATE TABLE b(id INTEGER PRIMARY KEY, x UNIQUE, y UNIQUE) WITHOUT ROWID",
  "CREATE TABLE c(id TEXT PRIMARY KEY, x UNIQUE, y UNIQUE) WITHOUT ROWID",
  ...["a", "b", "c"].flatMap((table) => [
    `INSERT INTO ${table} VALUES (1, 1, 1), (2, 2, 2)`,
    `INSERT INTO ${table} VALUES (1, 1, 1)`,
    `INSERT INTO ${table} VALUES (3, 1, 1)`,
    `UPDATE ${table} SET id = 1, x = 1 WHERE id = 2`,
    `UPDATE ${table} SET x = 1, y = 1 WHERE id = 2`,
    `CREATE UNIQUE INDEX ${table}_later ON ${table}(y, x)`,
    `INSERT INTO ${table} VALUES (2, 1, 1)`,
  ]),
]);
