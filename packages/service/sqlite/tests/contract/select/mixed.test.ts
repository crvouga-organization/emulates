import { scriptParity } from "../helpers.ts";

/** Tables, a view, a full-text table and generated columns, read together. */
const SETUP = [
  "CREATE TABLE a(id INTEGER PRIMARY KEY, x INTEGER, n TEXT)",
  "INSERT INTO a VALUES (1,10,'one'),(2,20,'two'),(3,30,'three')",
  "CREATE TABLE b(id INTEGER PRIMARY KEY, x TEXT, m TEXT)",
  "INSERT INTO b VALUES (1,'10','B1'),(5,'20','B5'),(6,'60','B6')",
  "CREATE TABLE c(k TEXT COLLATE NOCASE, v)",
  "INSERT INTO c VALUES ('A',1),('b',2)",
  "CREATE TABLE d(k TEXT, w)",
  "INSERT INTO d VALUES ('a',1),('B',2.0)",
  "CREATE VIRTUAL TABLE docs USING fts5(title, body)",
  "INSERT INTO docs(rowid,title,body) VALUES (1,'hello','world peace'),(2,'bye','world war')",
  "CREATE VIEW none AS SELECT * FROM a WHERE x > 1000",
  "CREATE VIEW renamed AS SELECT id, x AS y FROM a",
  "CREATE TABLE g(a INTEGER, b AS (a*2), c AS (b+1))",
  "INSERT INTO g(a) VALUES (1),(2)",
];
const QUERIES: Record<string, string[]> = {
  "a full-text table in a join": [
    "SELECT docs.title, a.n FROM docs JOIN a ON a.id = docs.rowid WHERE docs MATCH 'world' ORDER BY a.id",
    "SELECT docs.title, a.n FROM a JOIN docs ON a.id = docs.rowid WHERE docs MATCH 'peace'",
    "SELECT docs.* FROM docs ORDER BY rowid",
  ],
  "row values and subqueries": [
    "SELECT id, (id, x) IN (SELECT id, x FROM a WHERE id < 3) AS ok FROM a ORDER BY id",
    "SELECT (1,'10') = (SELECT id, x FROM b WHERE id = 1) AS ok",
    "SELECT id FROM a WHERE (id, n) IN ((1,'one'),(2,'two'))",
    "SELECT x, n FROM a ORDER BY (SELECT count(*) FROM b WHERE b.id >= a.id) DESC, id LIMIT 2",
    "SELECT (SELECT typeof(a.x)) AS t FROM a",
    "UPDATE a SET n = (SELECT m FROM b WHERE b.id = a.id) WHERE id IN (SELECT id FROM b) RETURNING id, n",
  ],
  "columns joined by name": [
    "SELECT * FROM a JOIN b USING (nope)",
    "SELECT a.id AS aid, b.id AS bid, id FROM a FULL JOIN b USING (id) ORDER BY id",
    "SELECT a.id AS aid, b.id AS bid, id FROM a RIGHT JOIN b USING (id) ORDER BY id",
    "SELECT * FROM a FULL JOIN b USING (id) ORDER BY id",
    "SELECT b.* FROM a FULL JOIN b USING (id) ORDER BY b.id",
    "SELECT * FROM a NATURAL JOIN b",
    "SELECT c.v, d.w FROM c JOIN d USING (k) ORDER BY 1",
    "SELECT d.w, c.v FROM d JOIN c USING (k) ORDER BY 1",
    "SELECT a.rowid AS r, b.rowid AS s FROM a, b ORDER BY 1, 2",
    "SELECT a.id FROM a LEFT JOIN b ON b.id = a.id AND b.m = 'B1' WHERE a.x > 10 ORDER BY 1",
  ],
  "columns of different types and collations": [
    "SELECT a.id, b.id FROM a JOIN b ON a.x = b.x ORDER BY 1",
    "SELECT a.id, b.id FROM b JOIN a ON a.x = b.x ORDER BY 1",
    "SELECT c.v, d.w FROM c JOIN d ON c.k = d.k ORDER BY 1",
    "SELECT c.v, d.w FROM c JOIN d ON d.k = c.k ORDER BY 1",
    "SELECT c.v, d.w FROM c JOIN d ON c.v = d.w ORDER BY 1",
    "SELECT a.id FROM a WHERE x IN ('10', 20)",
    "SELECT a.id FROM a WHERE x IN (SELECT x FROM b)",
    "SELECT b.id FROM b WHERE x IN (SELECT x FROM a)",
    "SELECT id FROM a WHERE x BETWEEN '10' AND '20' ORDER BY id",
    "SELECT group_concat(DISTINCT k) AS g FROM (SELECT k FROM c UNION ALL SELECT k FROM d)",
  ],
  "views, subqueries and aliases keep a column's type": [
    "SELECT * FROM none",
    "SELECT count(*) AS n, max(y) AS m FROM renamed WHERE y = '20'",
    "SELECT s.x FROM (SELECT x FROM a) s WHERE s.x = '20'",
    "SELECT x AS y FROM a WHERE y = '20'",
    "SELECT * FROM g",
    "SELECT max(id), n FROM a",
    "SELECT count(*) FILTER (WHERE x > 10) AS n FROM a",
    "SELECT 1 FROM a WHERE nope = 1",
    "SELECT a.id FROM a, b WHERE id = 1",
  ],
};

for (const [name, queries] of Object.entries(QUERIES)) scriptParity(name, [...SETUP, ...queries], { counters: false });
