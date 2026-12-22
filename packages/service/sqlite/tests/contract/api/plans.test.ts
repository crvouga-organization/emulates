import { Database as Native } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Database, type Statement } from "../../../src/index.ts";

/** Statements prepared once, and what happens to the schema while they are kept. */
const SETUP = `
  CREATE TABLE t(id INTEGER PRIMARY KEY, a INTEGER, b TEXT);
  INSERT INTO t VALUES (1, 3, 'x'), (2, 1, 'y'), (3, 2, 'x'), (4, 3, 'z');
  CREATE TABLE u(a INTEGER, c TEXT);
  INSERT INTO u VALUES (3, 'three'), (1, 'one'), (3, 'drei');
  CREATE VIEW v AS SELECT id, a FROM t WHERE a > 1;
  ATTACH ':memory:' AS other;
  CREATE TABLE other.x(a INTEGER, id INTEGER, b TEXT);
  INSERT INTO other.x VALUES (3, 5, 'x');`;
const STATEMENTS = [
  "SELECT id FROM t WHERE a = 3 ORDER BY id",
  "SELECT id FROM t WHERE a > 1 ORDER BY a, id",
  "SELECT * FROM t WHERE id = 2",
  "SELECT * FROM v ORDER BY id",
  "SELECT t.id, u.c FROM t JOIN u ON u.a = t.a ORDER BY 1, 2",
  "SELECT b, count(*), max(a) FROM t GROUP BY b ORDER BY b",
  "SELECT id, (SELECT count(*) FROM u WHERE u.a = t.a) FROM t ORDER BY id",
  "WITH c AS (SELECT a FROM t WHERE b = 'x') SELECT count(*) FROM c, u WHERE c.a = u.a",
  "SELECT id FROM t WHERE a IN (SELECT a FROM u) ORDER BY id",
  "UPDATE t SET a = a WHERE b = 'x' RETURNING id",
  "INSERT INTO u SELECT a, b FROM t WHERE id = 1 RETURNING a, c",
  "DELETE FROM u WHERE c = 'x' RETURNING a",
  "SELECT x.id, u.c FROM other.x JOIN u ON u.a = x.a ORDER BY 1, 2",
];
const CHANGES = [
  "CREATE INDEX ta ON t(a)",
  "CREATE UNIQUE INDEX tba ON t(b, a)",
  "DROP INDEX ta",
  "BEGIN",
  "CREATE INDEX ua ON u(a)",
  "ALTER TABLE t ADD COLUMN d INTEGER DEFAULT 7",
  "ROLLBACK",
  "ALTER TABLE t ADD COLUMN e INTEGER DEFAULT 8",
  "SAVEPOINT s",
  "DROP VIEW v",
  "CREATE VIEW v AS SELECT a, id FROM t WHERE a < 3",
  "ROLLBACK TO s",
  "RELEASE s",
  "DROP VIEW v",
  "CREATE VIEW v AS SELECT b, id FROM t",
  "ALTER TABLE t RENAME COLUMN a TO z",
  "ALTER TABLE t RENAME COLUMN z TO a",
  "ALTER TABLE u RENAME TO w",
  "CREATE TABLE u(c TEXT, a INTEGER)",
  "INSERT INTO u VALUES ('uno', 1), ('tres', 3)",
  "CREATE TRIGGER g AFTER UPDATE ON t BEGIN INSERT INTO u VALUES ('g', new.id); END",
  "DROP TRIGGER g",
  "DROP TABLE t",
  "CREATE INDEX xa ON u(a)",
  "DROP TABLE other.x",
  "CREATE TABLE other.x(id INTEGER, a INTEGER)",
  "INSERT INTO other.x VALUES (6, 1)",
  "CREATE TABLE t(b TEXT, id INTEGER PRIMARY KEY, a INTEGER)",
  "INSERT INTO t VALUES ('q', 1, 1)",
  "DROP TABLE t",
  "DETACH other",
];

/** Inside a view, SQLite also says the schema of a table that is missing. */
const messageOf = (error: unknown): string => (error as Error).message.replace("main.", "");

for (const statementCacheSize of [0, 32])
  test(`statements kept while the schema changes, statementCacheSize ${statementCacheSize}`, () => {
    const native = new Native(":memory:");
    const memory = new Database({ statementCacheSize });
    for (const db of [native, memory]) db.exec(SETUP);
    const run = (stmt: { all(): unknown[] } | Statement): string => {
      try {
        return JSON.stringify((stmt.all() as Record<string, unknown>[]).map(Object.values));
      } catch (error) {
        return messageOf(error);
      }
    };
    const kept = STATEMENTS.map((sql) => [native.prepare(sql), memory.prepare(sql)] as const);
    const compare = (when: string): void => {
      kept.forEach(([theirs, mine], i) => {
        const sql = STATEMENTS[i]!;
        // The driver keeps the number of columns it saw first, so the fresh statement is the measure.
        const fresh = (): string => {
          try {
            return run(native.prepare(sql));
          } catch (error) {
            return messageOf(error);
          }
        };
        const write = !/^(SELECT|WITH)/.test(sql);
        const expected = write ? run(theirs) : fresh();
        expect(run(mine), `${sql} ${when}`).toBe(expected);
        if (!write) expect(run(memory.prepare(sql)), `${sql} prepared ${when}`).toBe(expected);
      });
    };
    compare("at first");
    for (const change of CHANGES) {
      for (const db of [native, memory]) db.exec(change);
      compare(`after ${change}`);
    }
  });

test("snapshots, forks and restored states each see their own schema through a shared statement", () => {
  const sql = "SELECT * FROM t WHERE a = 1";
  const db = new Database({ statementCacheSize: 8 });
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, a INTEGER); INSERT INTO t VALUES (1, 1), (2, 2)");
  expect(db.query(sql)).toEqual([{ id: 1, a: 1 }]);
  const before = db.snapshot();
  const fork = before.open();
  fork.exec("DROP TABLE t; CREATE TABLE t(a INTEGER, other TEXT); INSERT INTO t VALUES (1, 'fork')");
  db.exec("CREATE INDEX ta ON t(a); ALTER TABLE t ADD COLUMN c DEFAULT 5");
  for (let round = 0; round < 3; round++) {
    expect(fork.query(sql)).toEqual([{ a: 1, other: "fork" }]);
    expect(db.query(sql)).toEqual([{ id: 1, a: 1, c: 5 }]);
    expect(db.query(sql, [], { at: before })).toEqual([{ id: 1, a: 1 }]);
    expect(before.open().query(sql)).toEqual([{ id: 1, a: 1 }]);
  }
});
