import { scriptParity } from "../helpers.ts";

/**
 * `changes()` after a statement that fails. One that SQLite cannot compile leaves the count of the
 * statement before it; one that fails while it runs sets it to 0, or with FAIL to the rows it kept.
 */
const SETUP = [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, a UNIQUE NOT NULL, b CHECK (b > 0))",
  "CREATE VIEW v AS SELECT * FROM t",
  "CREATE TABLE r(x)",
  "CREATE TRIGGER g AFTER INSERT ON r WHEN new.x = 1 BEGIN SELECT RAISE(ABORT, 'no'); END",
  "CREATE TRIGGER g2 AFTER INSERT ON r WHEN new.x = 2 BEGIN SELECT RAISE(FAIL, 'constraint failed'); END",
  "INSERT INTO t VALUES (1, 1, 1), (2, 2, 2), (3, 5, 5)",
];
const STATEMENTS: Record<string, string[]> = {
  "a statement that cannot be compiled": [
    ...["INSERT INTO t(missing) VALUES (1)", "INSERT INTO nope VALUES (1)", "INSERT INTO t VALUES (1)"],
    ...["INSERT INTO t VALUES (nope, 1, 1)", "UPDATE t SET nope = 1", "UPDATE t SET a = nope"],
    ...["DELETE FROM t WHERE nope", "DELETE FROM nope", "UPDATE v SET a = 1", "INSERT INTO v VALUES (1, 1, 1)"],
    ...["DELETE FROM v", "INSERT INTO t VALUES (9, 9, 9) RETURNING nope", "SELECT nope", "syntax error"],
    ...["INSERT INTO t(id, a) VALUES (1, 1) ON CONFLICT(nope) DO NOTHING", "CREATE TABLE t(x)", "DROP TABLE nope"],
  ],
  "a statement that fails while it runs": [
    ...["INSERT INTO t VALUES (1, 7, 7)", "INSERT INTO t VALUES (9, 5, 5)", "INSERT INTO t VALUES (9, NULL, 5)"],
    ...["INSERT INTO t VALUES (9, 9, -5)", "INSERT INTO t VALUES ('q', 9, 5)", "UPDATE t SET a = 1"],
    ...["UPDATE t SET b = -1", "UPDATE t SET id = 'x'", "COMMIT", "ROLLBACK"],
    "INSERT INTO t VALUES (abs('x' || (SELECT -9223372036854775808)), 9, 5)",
    "INSERT INTO t VALUES (9, 9, 9) RETURNING abs(-9223372036854775808)",
  ],
  "a statement that fails after some rows": [
    ...["INSERT INTO r VALUES (1)", "INSERT INTO r VALUES (3), (2), (4)"],
    "INSERT OR FAIL INTO t VALUES (11, 11, 11), (12, 11, 11), (13, 13, 13)",
    "UPDATE OR FAIL t SET a = 20 WHERE id > 1",
  ],
  "a statement that changes nothing": [
    ...["SELECT 1", "INSERT OR IGNORE INTO t VALUES (1, 1, 1)", "UPDATE t SET a = a WHERE 0", "DELETE FROM t WHERE 0"],
    "INSERT INTO t SELECT 1, 1, 1 WHERE 0",
  ],
};

for (const [name, statements] of Object.entries(STATEMENTS))
  scriptParity(name, [
    ...SETUP,
    ...statements.flatMap((sql) => ["UPDATE t SET b = b + 0", sql, "SELECT count(*) FROM t"]),
  ]);
