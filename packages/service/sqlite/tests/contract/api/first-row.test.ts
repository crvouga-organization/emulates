import { Database as Native } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";

const SETUP = `CREATE TABLE t(x INTEGER, g TEXT); INSERT INTO t VALUES (1,'a'),(2,'a'),(3,'b'),(4,'b'),(5,'b');
  CREATE VIEW v AS SELECT x FROM t WHERE x > 1;`;

for (const sql of [
  "SELECT 1 AS ok WHERE 3 IN (SELECT x FROM t)",
  "SELECT x FROM t WHERE x IN (SELECT x FROM t WHERE x > 2) AND x > 3",
  "SELECT x FROM t WHERE EXISTS (SELECT 1 FROM t i WHERE i.x > t.x AND i.g <> t.g) AND x > 1",
  "SELECT count(*) AS n FROM (SELECT x FROM t)",
  "SELECT sum(x) AS s FROM v",
  "WITH c AS (SELECT x FROM t) SELECT count(*) AS n FROM c",
  "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 9) SELECT max(n) AS m FROM c",
  "SELECT count(*) AS n FROM t JOIN (SELECT x FROM t) s ON s.x = t.x",
  "SELECT (SELECT count(*) FROM (SELECT x FROM t WHERE x > 1)) AS n",
  "SELECT x FROM t UNION SELECT x + 10 FROM t ORDER BY x DESC",
  "SELECT x FROM t WHERE x < 0 UNION ALL SELECT x FROM t WHERE x > 3",
  "SELECT row_number() OVER (ORDER BY x DESC) AS r, x FROM t",
  "SELECT max(n) AS m FROM (SELECT count(*) AS n FROM t GROUP BY g)",
  "SELECT DISTINCT g FROM t ORDER BY g DESC",
  "SELECT g, count(*) AS n FROM t GROUP BY g HAVING n > 2",
  "SELECT x FROM t ORDER BY x DESC LIMIT 2 OFFSET 1",
  "SELECT x FROM t WHERE x > 9",
  "INSERT INTO t VALUES (6, 'c'), (7, 'c') RETURNING x",
])
  test(`get() is the first of all(): ${sql}`, () => {
    const native = new Native(":memory:");
    const memory = new Database();
    for (const db of [native, memory]) db.exec(SETUP);
    expect(memory.prepare(sql).get() ?? null).toEqual(native.prepare(sql).get());
    // Reading one row leaves the others where they are: a write is complete all the same.
    expect(memory.query("SELECT count(*) AS n FROM t")).toEqual(native.query("SELECT count(*) AS n FROM t").all());
    expect(memory.prepare(sql).all()[0] ?? null).toEqual(native.prepare(sql).all()[0] ?? null);
  });
