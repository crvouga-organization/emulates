import { describe, expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { errorParity, sequenceParity } from "../helpers.ts";

// #1252: writes look up referencing foreign keys through an index, which DDL has to keep current.

const tables = [
  "CREATE TABLE parent (id int PRIMARY KEY)",
  "CREATE TABLE child (pid int REFERENCES parent ON UPDATE CASCADE ON DELETE CASCADE)",
  "INSERT INTO parent VALUES (1), (2)",
  "INSERT INTO child VALUES (1), (2)",
];
// an UPDATE that builds the index before the DDL under test
const warm = { sql: "UPDATE parent SET id = 3 WHERE id = 2" };
const rows = { sql: "SELECT pid FROM child ORDER BY pid", query: true };

sequenceParity(
  "cascades follow a foreign key added after the first write (#1252)",
  tables,
  [
    warm,
    { sql: "CREATE TABLE late (pid int)" },
    { sql: "INSERT INTO late VALUES (1)" },
    { sql: "ALTER TABLE late ADD FOREIGN KEY (pid) REFERENCES parent ON UPDATE CASCADE" },
    { sql: "ALTER TABLE late ADD COLUMN other int REFERENCES parent ON DELETE SET NULL" },
    { sql: "UPDATE late SET other = 3" },
    { sql: "UPDATE parent SET id = 10 WHERE id = 1" },
    { sql: "SELECT pid, other FROM late", query: true },
    { sql: "DELETE FROM parent WHERE id = 3" },
    { sql: "SELECT pid, other FROM late", query: true },
  ],
  { compareFinalState: true },
);

sequenceParity(
  "cascades follow renamed and moved tables (#1252)",
  tables,
  [
    warm,
    { sql: "ALTER TABLE parent RENAME TO renamed" },
    { sql: "UPDATE renamed SET id = 11 WHERE id = 1" },
    { sql: "ALTER TABLE child RENAME TO kid" },
    { sql: "CREATE SCHEMA s" },
    { sql: "ALTER TABLE renamed SET SCHEMA s" },
    { sql: "UPDATE s.renamed SET id = 12 WHERE id = 11" },
    { sql: "ALTER TABLE kid SET SCHEMA s" },
    { sql: "DELETE FROM s.renamed WHERE id = 3" },
    { sql: "SELECT pid FROM s.kid ORDER BY pid", query: true },
  ],
  { compareFinalState: true },
);

sequenceParity(
  "rolled back foreign key DDL leaves cascades as they were (#1252)",
  tables,
  [
    warm,
    { sql: "BEGIN" },
    { sql: "ALTER TABLE parent RENAME TO renamed" },
    { sql: "UPDATE renamed SET id = 11 WHERE id = 1" },
    { sql: "ROLLBACK" },
    { sql: "UPDATE parent SET id = 12 WHERE id = 1" },
    rows,
    { sql: "BEGIN" },
    { sql: "DROP TABLE parent CASCADE" },
    { sql: "ROLLBACK" },
    { sql: "UPDATE parent SET id = 13 WHERE id = 12" },
    rows,
    { sql: "BEGIN" },
    { sql: "DROP TABLE child" },
    { sql: "UPDATE parent SET id = 14 WHERE id = 13" },
    { sql: "ROLLBACK" },
    { sql: "UPDATE parent SET id = 15 WHERE id = 13" },
    rows,
  ],
  { compareFinalState: true },
);

errorParity(
  "a foreign key added after the first write restricts deletes (#1252)",
  [...tables, "DELETE FROM parent WHERE id = 0", "CREATE TABLE late (pid int REFERENCES parent)", "INSERT INTO late VALUES (1)"],
  "DELETE FROM parent WHERE id = 1",
);

describe("snapshot forks (#1252)", () => {
  const read = (db: Database, table = "child") => db.query(`SELECT pid FROM ${table} ORDER BY pid`).map((r) => r.pid);

  test("keep their own foreign keys through DDL", () => {
    const db = new Database();
    for (const sql of tables) db.exec(sql);
    db.exec("UPDATE parent SET id = 3 WHERE id = 2");
    const snapshot = db.snapshot();
    const renamed = snapshot.open();
    const added = snapshot.open();

    renamed.exec("ALTER TABLE parent RENAME TO renamed");
    renamed.exec("UPDATE renamed SET id = 11 WHERE id = 1");
    added.exec("CREATE TABLE late (pid int REFERENCES parent ON UPDATE CASCADE)");
    added.exec("INSERT INTO late VALUES (1)");
    added.exec("UPDATE parent SET id = 12 WHERE id = 1");

    expect(read(renamed)).toEqual([3, 11]);
    expect(read(added)).toEqual([3, 12]);
    expect(read(added, "late")).toEqual([12]);
    for (const untouched of [db, snapshot.open()]) {
      untouched.exec("UPDATE parent SET id = 13 WHERE id = 1");
      expect(read(untouched)).toEqual([3, 13]);
    }
  });
});

test("a referenced-table lookup lists no unrelated tables (#1252)", () => {
  const db = new Database();
  db.exec("CREATE TABLE target (id int PRIMARY KEY); CREATE TABLE other (id int PRIMARY KEY)");
  for (let i = 0; i < 5; i++) db.exec(`CREATE TABLE rel${i} (ref int REFERENCES other)`);
  db.exec("CREATE TABLE child (ref int REFERENCES target)");
  const schema = db.state.schemas.get("public")!;
  expect(schema.tablesReferencing("public", "target")).toEqual(["child"]);
  expect(schema.tablesReferencing("public", "child")).toEqual([]);
});
