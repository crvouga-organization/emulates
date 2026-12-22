/**
 * `Database.revision` names the exact content: whatever mix of writes, failures, transactions,
 * savepoints and checkouts led there, one number never stands for two different contents, and a
 * read never takes a new one. Callers keep copies of what they read for as long as it holds.
 */
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { Database } from "../../src/index.ts";
import { fuzzAssertConfig } from "./config.ts";

const SETUP = `
  CREATE TABLE t (id INTEGER PRIMARY KEY, a INT UNIQUE, b TEXT NOT NULL);
  CREATE TABLE log (n INT);
  CREATE TRIGGER t_log AFTER DELETE ON t WHEN old.id > 3 BEGIN INSERT INTO log VALUES (old.id); END;
`;

const small = fc.integer({ min: 0, max: 5 });

type Step =
  | { kind: "sql"; sql: string }
  | { kind: "transaction"; sql: string[]; fails: boolean }
  | { kind: "keep" }
  | { kind: "checkout"; pick: number };

const write = fc.oneof(
  fc.tuple(small, small).map(([id, a]) => `INSERT INTO t VALUES (${id}, ${a}, 'x${a}')`),
  // The second row can break the UNIQUE or NOT NULL rule after the first one went in.
  fc.tuple(small, small, small).map(([id, a, c]) => `INSERT INTO t VALUES (${id}, ${a}, 'y'), (${id + 6}, ${c}, NULL)`),
  fc.tuple(small, small).map(([id, a]) => `INSERT OR REPLACE INTO t VALUES (${id}, ${a}, 'z')`),
  fc.tuple(small, small).map(([id, a]) => `UPDATE t SET a = ${a} WHERE id = ${id}`),
  small.map((id) => `DELETE FROM t WHERE id = ${id}`),
  fc.constantFrom("DELETE FROM t", "CREATE TABLE IF NOT EXISTS extra (v)", "DROP TABLE IF EXISTS extra"),
);

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: write.map((sql) => ({ kind: "sql" as const, sql })) },
  {
    weight: 4,
    arbitrary: fc
      .constantFrom("BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT s", "ROLLBACK TO s", "RELEASE s", "SELECT * FROM t")
      .map((sql) => ({ kind: "sql" as const, sql })),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("transaction" as const),
      sql: fc.array(write, { maxLength: 4 }),
      fails: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "keep" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("checkout" as const), pick: fc.nat() }) },
);

const content = (db: Database): string =>
  JSON.stringify([
    db.query("SELECT type, name, sql FROM sqlite_master ORDER BY name"),
    db.query("SELECT * FROM t ORDER BY id"),
    db.query("SELECT * FROM log ORDER BY rowid"),
  ]);

const attempt = (run: () => unknown): void => {
  try {
    run();
  } catch {
    // A refused statement is a step like any other: what it left behind is what counts.
  }
};

describe("Database.revision", () => {
  test("one revision never names two contents", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const db = new Database();
        db.exec(SETUP);
        const seen = new Map([[db.revision, content(db)]]);
        const kept: string[] = [];
        for (const each of steps) {
          if (each.kind === "sql") attempt(() => db.exec(each.sql));
          else if (each.kind === "transaction")
            attempt(() =>
              db.transaction(() => {
                for (const sql of each.sql) attempt(() => db.exec(sql));
                if (each.fails) throw new Error("undo");
              }),
            );
          else if (each.kind === "keep") attempt(() => kept.push(db.record().id));
          else if (kept.length > 0) attempt(() => db.checkout(kept[each.pick % kept.length]!));
          const now = content(db);
          expect(seen.get(db.revision) ?? now).toBe(now);
          seen.set(db.revision, now);
        }
        db.close();
      }),
      fuzzAssertConfig,
    );
  });

  test("reads and transaction control keep it, and undoing a write brings the old one back", () => {
    const db = new Database();
    db.exec(SETUP);
    const start = db.revision;
    db.query("SELECT count(*) FROM t");
    db.transaction(() => db.query("SELECT * FROM t"));
    expect(db.revision).toBe(start);

    db.exec("BEGIN");
    expect(db.inTransaction).toBe(true);
    db.exec("INSERT INTO t VALUES (1, 1, 'a')");
    const inside = db.revision;
    expect(inside).not.toBe(start);
    db.exec("SAVEPOINT s; DELETE FROM t; ROLLBACK TO s");
    expect(db.revision).toBe(inside);
    db.exec("ROLLBACK");
    expect(db.inTransaction).toBe(false);
    expect(db.revision).toBe(start);
  });

  test("a transaction does not open a checkpoint or a fork to later writes", () => {
    for (const between of ["BEGIN; COMMIT", "BEGIN; ROLLBACK", "SAVEPOINT s; RELEASE s"]) {
      const db = new Database();
      db.exec(`${SETUP} INSERT INTO t VALUES (1, 1, 'kept')`);
      const before = content(db);
      const { id } = db.record();
      const fork = db.snapshot().open();
      db.exec(between);
      db.exec("DELETE FROM t; INSERT INTO t VALUES (2, 2, 'later')");
      expect(content(fork)).toBe(before);
      db.checkout(id);
      expect(content(db)).toBe(before);
    }
  });

  test("two databases never take the same revision for different writes", () => {
    const db = new Database();
    db.exec(SETUP);
    const fork = db.snapshot().open();
    expect(fork.revision).toBe(db.revision);
    db.exec("INSERT INTO t VALUES (1, 1, 'here')");
    fork.exec("INSERT INTO t VALUES (1, 1, 'there')");
    expect(fork.revision).not.toBe(db.revision);
  });
});
