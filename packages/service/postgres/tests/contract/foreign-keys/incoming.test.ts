import { expect, spyOn, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { sequenceParity } from "../helpers.ts";

const parent = "CREATE TABLE parent (id int PRIMARY KEY, val int); INSERT INTO parent VALUES (1,0)";
const child =
  "CREATE TABLE child (pid int REFERENCES parent ON UPDATE CASCADE ON DELETE CASCADE); INSERT INTO child VALUES (1)";

test("warm prepared UPDATE does not enumerate unrelated tables (#1252)", () => {
  const db = new Database();
  db.exec(parent);
  db.exec(
    "CREATE SCHEMA unrelated; CREATE TABLE unrelated.p(id int PRIMARY KEY); CREATE TABLE unrelated.c(pid int REFERENCES unrelated.p)",
  );
  const update = db.prepare("UPDATE parent SET val=$1 WHERE id=1 RETURNING val");
  update.all(0);
  const scan = spyOn(db.engineState.getSchema("unrelated").tables, "values");
  try {
    for (let i = 1; i <= 5; i++) expect(update.all(i)).toEqual([{ val: i }]);
    expect(scan).not.toHaveBeenCalled();
  } finally {
    scan.mockRestore();
  }
});

sequenceParity(
  "warm incoming keys follow schema-qualified names, child writes and table renames (#1252)",
  [
    "CREATE SCHEMA s",
    "CREATE TABLE s.parent (id int PRIMARY KEY)",
    "CREATE TABLE parent (id int PRIMARY KEY)",
    "INSERT INTO s.parent VALUES (1), (2)",
    "INSERT INTO parent VALUES (1)",
    "CREATE TABLE child(pid int REFERENCES s.parent ON UPDATE CASCADE ON DELETE CASCADE)",
    "INSERT INTO child VALUES (1)",
  ],
  [
    { sql: "UPDATE s.parent SET id=3 WHERE id=1" },
    { sql: "INSERT INTO child VALUES (2)" },
    { sql: "UPDATE s.parent SET id=4 WHERE id=2" },
    { sql: "ALTER TABLE s.parent RENAME TO renamed" },
    { sql: "ALTER TABLE child RENAME TO moved" },
    { sql: "DELETE FROM parent" },
    { sql: "UPDATE s.renamed SET id=5 WHERE id=3" },
    { sql: "DELETE FROM s.renamed WHERE id=4" },
    { sql: "SELECT pid FROM moved ORDER BY pid", query: true },
  ],
);

test("DDL rollback, snapshot forks and checkout isolate incoming constraints (#1252)", () => {
  const db = new Database();
  db.exec(parent);
  db.exec("UPDATE parent SET val=1");
  db.exec(child);
  db.exec("UPDATE parent SET val=2");
  const snap = db.snapshot();
  const id = db.history.head("main")!.id;
  const fork = snap.open();
  fork.exec("ALTER TABLE parent RENAME TO renamed; UPDATE renamed SET id=2");
  expect(fork.query("SELECT pid FROM child")).toEqual([{ pid: 2 }]);
  db.exec("BEGIN; ALTER TABLE parent RENAME TO temp_parent; UPDATE temp_parent SET id=3; ROLLBACK");
  db.exec("UPDATE parent SET id=4");
  expect(db.query("SELECT pid FROM child")).toEqual([{ pid: 4 }]);
  const dropped = snap.open();
  dropped.exec("DROP TABLE parent CASCADE; INSERT INTO child VALUES (99)");
  db.exec("ALTER TABLE child DROP CONSTRAINT child_pid_fkey; UPDATE parent SET id=9");
  db.checkout(id);
  db.exec("UPDATE parent SET id=5");
  expect(db.query("SELECT pid FROM child")).toEqual([{ pid: 5 }]);
  expect(snap.open().query("SELECT pid FROM child")).toEqual([{ pid: 1 }]);
});

test("adding a deferred constraint invalidates an empty incoming lookup (#1252)", () => {
  const db = new Database();
  db.exec(parent);
  db.exec("CREATE TABLE child(pid int); INSERT INTO child VALUES(1); UPDATE parent SET val=1");
  db.exec("ALTER TABLE child ADD CONSTRAINT fk FOREIGN KEY(pid) REFERENCES parent DEFERRABLE INITIALLY DEFERRED");
  db.exec("BEGIN; UPDATE parent SET id=2");
  expect(() => db.exec("COMMIT")).toThrow(/foreign key constraint/);
});
