import { scriptParity } from "../helpers.ts";

const LETTERS = [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, x INT, y TEXT)",
  "INSERT INTO t VALUES (1,5,'a'),(2,3,'b'),(3,5,'c')",
  "CREATE TABLE a(id INTEGER PRIMARY KEY, k INT)",
  "CREATE TABLE b(id INTEGER PRIMARY KEY, k INT, v TEXT)",
  "INSERT INTO a VALUES (1,1),(2,2)",
  "INSERT INTO b VALUES (1,2,'q'),(2,3,'r')",
  "CREATE VIEW v2(p,q) AS SELECT 1",
  "CREATE TABLE g(a INT, b INT AS (c*2) VIRTUAL, c INT AS (a+1) VIRTUAL)",
  "INSERT INTO g(a) VALUES (1),(2)",
];

scriptParity(
  "common table expressions (letters)",
  [
    ...LETTERS,
    "WITH c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n<4) SELECT * FROM c",
    "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT 10 UNION ALL SELECT n+1 FROM c WHERE n<3) SELECT * FROM c",
    "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n<3 UNION ALL SELECT n+10 FROM c WHERE n<3) SELECT * FROM c",
    "WITH RECURSIVE c(n) AS (SELECT 1 UNION SELECT n+1 FROM c WHERE n<3 UNION ALL SELECT n FROM c WHERE n<3) SELECT * FROM c LIMIT 12",
    "WITH c(n,m) AS (SELECT 1) SELECT * FROM c",
    "WITH c AS (SELECT * FROM d), d AS (SELECT * FROM c) SELECT * FROM c",
    "WITH c AS (SELECT * FROM d), d AS (SELECT 7 AS z) SELECT * FROM c",
    "WITH c AS (SELECT nope) SELECT 1",
  ],
  { counters: false },
);

scriptParity(
  "windows (letters)",
  [
    ...LETTERS,
    "SELECT x, row_number() OVER () FROM t WHERE row_number() OVER () = 1",
    "SELECT row_number() OVER w FROM t",
    "SELECT sum(row_number() OVER ()) FROM t",
    "SELECT x FROM t ORDER BY row_number() OVER (ORDER BY y DESC)",
    "SELECT rank() OVER (ORDER BY count(*)) , x FROM t GROUP BY x",
  ],
  { counters: false },
);

scriptParity("compounds (letters)", [...LETTERS, "SELECT x FROM t UNION SELECT k FROM a ORDER BY nope"], {
  counters: false,
});

scriptParity(
  "joins (letters)",
  [
    ...LETTERS,
    "SELECT a.rowid, b.rowid FROM a JOIN b ON a.k=b.k",
    "SELECT * FROM (a JOIN b ON a.k=b.k)",
    "SELECT b.v FROM a LEFT JOIN (b JOIN t ON t.id=b.id) ON a.k=b.k",
    "SELECT * FROM a NATURAL JOIN b",
    "SELECT id FROM a JOIN b USING (k)",
  ],
  { counters: false },
);

scriptParity(
  "grouping and aggregates (letters)",
  [
    ...LETTERS,
    "SELECT x FROM t HAVING x > 3",
    "SELECT count(*) FROM t HAVING count(*) > 1",
    "SELECT x FROM t WHERE count(*) > 1",
    "SELECT sum(count(*)) FROM t",
    "SELECT x FROM t GROUP BY count(*)",
    "SELECT max(x) FROM t GROUP BY 9",
    "SELECT count(*) AS n FROM t GROUP BY x HAVING n > 1",
    "SELECT x, y FROM t GROUP BY x",
    "SELECT x, y, max(id) FROM t GROUP BY x",
    "SELECT x, y, min(id) FROM t GROUP BY x",
    "SELECT count(*), y FROM t WHERE 0",
    "SELECT max(x), y FROM t",
    "SELECT min(x), max(x), y FROM t",
    "SELECT group_concat(y, '-' ORDER BY y DESC) FROM t",
    "SELECT count(*) FROM t WHERE x = 5 AND y > 'a'",
    "SELECT sum(x) FILTER (WHERE id>1) FROM t",
  ],
  { counters: false },
);

scriptParity("DISTINCT (letters)", [...LETTERS, "SELECT DISTINCT x FROM t ORDER BY y"], { counters: false });

scriptParity(
  "subqueries (letters)",
  [
    ...LETTERS,
    "SELECT x FROM t LIMIT (SELECT 1)",
    "SELECT x FROM t WHERE EXISTS (SELECT nope)",
    "SELECT x FROM t WHERE x IN (SELECT 1,2)",
    "SELECT CASE WHEN 0 THEN (SELECT nope) END",
    "SELECT x FROM t WHERE (SELECT x FROM t t2 WHERE t2.id = t.id) = 5",
  ],
  { counters: false },
);

scriptParity(
  "LIMIT and OFFSET (letters)",
  [
    ...LETTERS,
    "SELECT x FROM t LIMIT '2'",
    "SELECT x FROM t LIMIT 2.0",
    "SELECT x FROM t LIMIT '2.0'",
    "SELECT x FROM t LIMIT 1.5",
    "SELECT x FROM t LIMIT 'z'",
    "SELECT x FROM t LIMIT NULL",
    "SELECT x FROM t LIMIT 2 OFFSET NULL",
    "SELECT x FROM t LIMIT -1 OFFSET -3",
    "SELECT x FROM t LIMIT x",
  ],
  { counters: false },
);

scriptParity("ORDER BY (letters)", [...LETTERS, "SELECT x FROM t ORDER BY 3", "SELECT x FROM t ORDER BY nope"], {
  counters: false,
});

scriptParity(
  "names of columns (letters)",
  [
    ...LETTERS,
    "SELECT * FROM v2",
    "SELECT g.*, rowid FROM g",
    "SELECT id, rowid, oid FROM t LIMIT 1",
    "SELECT x AS y, y FROM t WHERE y = 'a'",
    "SELECT x AS q FROM t WHERE q = 5",
    "SELECT x+1 AS q, q FROM t",
    "SELECT a.* FROM t",
    "SELECT * ",
    "SELECT main.t.x FROM t LIMIT 1",
    "SELECT true, false FROM t LIMIT 1",
    "VALUES (1,2),(3,4)",
    "SELECT * FROM (VALUES (1,2),(3,4)) WHERE column1 = 3",
    "SELECT abs(x) FILTER (WHERE id>1) FROM t",
    "SELECT x FROM t WHERE x MATCH 'q'",
    "SELECT nosuch(x) FROM t",
    "SELECT nosuch(x) FROM t WHERE 0",
  ],
  { counters: false },
);

const NAMES = [
  "CREATE TABLE t(Id INTEGER PRIMARY KEY, Name TEXT COLLATE NOCASE, x)",
  "INSERT INTO t VALUES (1,'a',10),(2,'B',20),(3,'b',20),(4,NULL,NULL)",
  "CREATE TABLE u(id INTEGER PRIMARY KEY, x, name TEXT)",
  "INSERT INTO u VALUES (1,20,'B'),(2,30,'c')",
  "CREATE VIEW v AS SELECT id AS k, name FROM t",
  "CREATE VIEW bad AS SELECT x FROM t WHERE y = zz",
];

scriptParity(
  "windows (names)",
  [
    ...NAMES,
    "SELECT row_number() OVER () AS n FROM t WHERE n > 1",
    "SELECT x AS y, row_number() OVER (ORDER BY y) FROM t",
    "SELECT row_number() OVER (ORDER BY count(*)) FROM t GROUP BY x",
  ],
  { counters: false },
);

scriptParity(
  "joins (names)",
  [
    ...NAMES,
    "SELECT * FROM foo(1)",
    "SELECT * FROM (SELECT t.x, u.x FROM t, u) LIMIT 1",
    'SELECT "x:1" FROM (SELECT t.x, u.x FROM t, u) LIMIT 1',
    "SELECT * FROM bad",
    "SELECT 1 FROM t, bad",
    "SELECT foo(1) WHERE 0",
    "SELECT count(foo(1)) FROM t WHERE 0",
    "SELECT t.id FROM t JOIN u ON t.id = k AND 1",
    "SELECT t.id AS k FROM t JOIN u ON k = u.id",
    "SELECT id FROM t JOIN u USING(id)",
    "SELECT id FROM t, u",
    "SELECT rowid FROM t JOIN u USING(id)",
    "SELECT rowid FROM t, u",
    "SELECT * FROM t JOIN u USING(nope)",
    "SELECT u.* FROM t FULL JOIN u USING(id) ORDER BY 1",
    "SELECT * FROM t FULL JOIN u USING(id) ORDER BY 1",
    "SELECT id, t.id, u.id FROM t RIGHT JOIN u USING(id)",
    "SELECT * FROM (t JOIN u ON t.id = u.id)",
    "SELECT t.id FROM (t JOIN u ON t.id = u.id)",
  ],
  { counters: false },
);

scriptParity(
  "grouping and aggregates (names)",
  [
    ...NAMES,
    "SELECT count(*) AS n FROM t WHERE n > 1",
    "SELECT x, count(*) FROM t GROUP BY 1.0",
    "SELECT x, count(*) FROM t GROUP BY 'x'",
    "SELECT (SELECT max(t.x, u.x) FROM u LIMIT 1) FROM t",
    "SELECT Name, count(*) FROM t GROUP BY name",
    "SELECT max(x), id FROM t",
    "SELECT min(x), id FROM t",
    "SELECT id FROM t GROUP BY x HAVING x > 5",
    "SELECT id FROM t HAVING id > 5",
    "SELECT count(*) FROM t HAVING count(*) > 100",
    "SELECT * FROM t WHERE count(*) > 1",
    "SELECT sum(count(*)) FROM t",
    "SELECT sum(row_number() over ()) FROM t",
    "SELECT id FROM t LIMIT (SELECT count(*) FROM u)",
  ],
  { counters: false },
);

scriptParity("DISTINCT (names)", [...NAMES, "SELECT DISTINCT name FROM t"], { counters: false });

scriptParity(
  "subqueries (names)",
  [
    ...NAMES,
    "SELECT a FROM (SELECT 1 AS a, 2 AS a)",
    "SELECT * FROM (SELECT 1 AS a, 2 AS a, 3 AS a)",
    "SELECT * FROM (SELECT 1, 1+1, 1)",
    "SELECT (SELECT 1, 2)",
    "SELECT (SELECT 1,2) = 5",
    "SELECT (1,2) = (SELECT 1,2)",
    "SELECT (1,2) = (SELECT 1,2,3)",
    "SELECT 1 IN (SELECT 1,2)",
    "SELECT (1,2) IN (SELECT 1)",
    "SELECT rowid FROM (SELECT * FROM t)",
    "SELECT 1 LIMIT (SELECT 5)",
  ],
  { counters: false },
);

scriptParity("LIMIT and OFFSET (names)", [...NAMES, "SELECT 1 LIMIT id"], { counters: false });

scriptParity(
  "ORDER BY (names)",
  [
    ...NAMES,
    "SELECT -id AS x FROM t ORDER BY x",
    "SELECT -id AS x FROM t ORDER BY x+0",
    "SELECT -id AS x FROM t ORDER BY x COLLATE NOCASE",
    "SELECT -id AS q FROM t ORDER BY q+0",
  ],
  { counters: false },
);

scriptParity(
  "names of columns (names)",
  [
    ...NAMES,
    "SELECT ID, NAME, t.ROWID, _rowid_ FROM t LIMIT 1",
    "SELECT (1,2)",
    "SELECT rowid FROM v",
    "SELECT 1 AS a WHERE a",
    "SELECT 1 AS a, a",
    "SELECT id AS x FROM t WHERE x = 20",
    "SELECT sqlite_version() > '3.4'",
  ],
  { counters: false },
);

const KINDS = [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE, x)",
  "INSERT INTO t VALUES (1,'a',10),(2,'B',20),(3,'b',20),(4,NULL,NULL),(5,'A',5)",
  "CREATE TABLE u(id INTEGER PRIMARY KEY, x, name TEXT)",
  "INSERT INTO u VALUES (1,20,'B'),(2,30,'c')",
  "CREATE TABLE j(d)",
  "INSERT INTO j VALUES ('[1,2]'),('[3]')",
  "CREATE TABLE g(a INTEGER, b AS (a*2), c AS (b+1), d AS (a+1) STORED)",
  "INSERT INTO g(a) VALUES (1),(2)",
  "CREATE TABLE w(k TEXT PRIMARY KEY, v) WITHOUT ROWID",
  "INSERT INTO w VALUES ('b',1),('a',2)",
];

scriptParity(
  "common table expressions (kinds)",
  [
    ...KINDS,
    "WITH a AS (SELECT 1 AS x), a AS (SELECT 2) SELECT * FROM a",
    "WITH a(p,q) AS (SELECT 1) SELECT * FROM a",
    "WITH a AS (SELECT nope) SELECT 1",
    "WITH a AS (SELECT * FROM a) SELECT * FROM a",
    "WITH t AS (SELECT 1 AS z) SELECT * FROM t, main.t LIMIT 1",
    "WITH a AS (SELECT * FROM b), b AS (SELECT * FROM a) SELECT * FROM a",
  ],
  { counters: false },
);

scriptParity(
  "windows (kinds)",
  [
    ...KINDS,
    "SELECT row_number() OVER (ORDER BY x) , id FROM t",
    "SELECT row_number() OVER (PARTITION BY x ORDER BY id DESC), id FROM t",
    "SELECT sum(x) OVER (), id FROM t",
  ],
  { counters: false },
);

scriptParity(
  "compounds (kinds)",
  [
    ...KINDS,
    "SELECT 2 UNION SELECT 1 UNION SELECT 3",
    "SELECT 2 AS a UNION ALL SELECT 1",
    "SELECT x FROM t UNION SELECT x FROM u",
    "SELECT x FROM t INTERSECT SELECT x FROM t WHERE id > 1",
    "SELECT x FROM t EXCEPT SELECT 20",
    "SELECT name FROM t UNION SELECT name FROM u",
    "SELECT name FROM u UNION SELECT name FROM t",
    "SELECT 'x' UNION SELECT name FROM t",
    "SELECT x, id FROM t UNION SELECT x, id FROM u",
    "SELECT 3 UNION SELECT 1 UNION ALL SELECT 2",
    "SELECT 3 UNION ALL SELECT 1 UNION SELECT 2",
    "SELECT name FROM t UNION SELECT name FROM u ORDER BY name",
    "SELECT name FROM u UNION SELECT name FROM t ORDER BY name",
    "SELECT 1 AS a UNION SELECT 2 ORDER BY b",
    "SELECT id, x FROM t UNION SELECT 1, 2 ORDER BY 3",
  ],
  { counters: false },
);

scriptParity(
  "joins (kinds)",
  [
    ...KINDS,
    "SELECT * FROM json_each(j.d), j",
    "SELECT j.d, value FROM j, json_each(j.d)",
    "SELECT j.d, value FROM j LEFT JOIN json_each(j.d) ON value > 1",
    "SELECT j.d, e.value FROM json_each(j.d) AS e JOIN j",
    "SELECT count(*) FROM t, u",
    "SELECT t.id FROM t, t LIMIT 1",
    "SELECT * FROM u NATURAL JOIN t",
    "SELECT * FROM u NATURAL LEFT JOIN t",
  ],
  { counters: false },
);

scriptParity(
  "grouping and aggregates (kinds)",
  [
    ...KINDS,
    "SELECT x FROM t ORDER BY count(*)",
    "SELECT 1 FROM t HAVING count(*) > 1",
    "SELECT x FROM t GROUP BY x ORDER BY count(*) DESC, x",
    "SELECT count(*), max(x) FROM t WHERE x > 100",
    "SELECT id, max(x) FROM t WHERE x > 100",
    "SELECT id, max(x) FROM t WHERE x IS NULL",
    "SELECT group_concat(name) FROM t",
    "SELECT group_concat(name, '-' ORDER BY id DESC) FROM t",
    "SELECT group_concat(DISTINCT name) FROM t",
    "SELECT count(DISTINCT name) FROM t",
    "SELECT x, max(id), min(id) FROM t GROUP BY x",
    "SELECT name, max(id), min(id) FROM t",
    "SELECT max(1,2,3), min('b','a')",
    "SELECT count(*) FROM t WHERE x = 20 AND id > 2",
    "SELECT count(1,2) FROM t",
  ],
  { counters: false },
);

scriptParity(
  "DISTINCT (kinds)",
  [...KINDS, "SELECT DISTINCT x FROM t ORDER BY id DESC", "SELECT DISTINCT x FROM t LIMIT 2"],
  { counters: false },
);

scriptParity(
  "subqueries (kinds)",
  [
    ...KINDS,
    "SELECT (SELECT x FROM t WHERE id = u.id) FROM u",
    "SELECT EXISTS (SELECT nope)",
    "SELECT 1 WHERE (SELECT nope FROM t)",
    "SELECT (SELECT 1,2) = (SELECT 1,2)",
    "SELECT * FROM t WHERE id IN (SELECT id FROM u ORDER BY id LIMIT 1)",
  ],
  { counters: false },
);

scriptParity("LIMIT and OFFSET (kinds)", [...KINDS, "SELECT id FROM t ORDER BY x LIMIT 1 OFFSET 1"], {
  counters: false,
});

scriptParity(
  "ORDER BY (kinds)",
  [
    ...KINDS,
    "SELECT id FROM t ORDER BY x",
    "SELECT id FROM t ORDER BY x DESC",
    "SELECT x FROM t WHERE x BETWEEN 5 AND 10 ORDER BY 1",
    "SELECT id FROM t WHERE x = 20 ORDER BY id DESC",
    "SELECT 1 ORDER BY 1",
  ],
  { counters: false },
);

scriptParity(
  "names of columns (kinds)",
  [
    ...KINDS,
    "SELECT * FROM g",
    "SELECT rowid, * FROM g WHERE b = 4",
    "SELECT rowid FROM w",
    "SELECT * FROM w",
    "SELECT CASE WHEN 1 THEN 1 ELSE nope END",
    "SELECT abs(1,2)",
    "SELECT lower()",
    "SELECT (1,2) BETWEEN (1,1) AND (2,2)",
  ],
  { counters: false },
);

const GROUPS = [
  "CREATE TABLE t(id INTEGER PRIMARY KEY, g TEXT, x, n TEXT COLLATE NOCASE)",
  "INSERT INTO t VALUES (1,'b',3,'a'),(2,'a',1,'B'),(3,'b',1,'A'),(4,'a',2,'b'),(5,NULL,2,NULL),(6,'a',1,'c')",
  "CREATE TABLE u(a, b)",
  "INSERT INTO u VALUES (1,'one'),(2,'two'),(3,'three')",
];

scriptParity(
  "windows (groups)",
  [
    ...GROUPS,
    "SELECT id, group_concat(g ORDER BY id DESC) OVER () FROM t",
    "SELECT id AS k, row_number() OVER () AS r FROM t GROUP BY r",
    "SELECT x, max(x) OVER () FROM t LIMIT 2",
  ],
  { counters: false },
);

scriptParity(
  "compounds (groups)",
  [
    ...GROUPS,
    "SELECT 'a' COLLATE NOCASE AS v UNION SELECT 'A'",
    "SELECT 'A' COLLATE NOCASE AS v UNION SELECT 'a'",
    "SELECT n FROM t UNION SELECT 'zz'",
    "SELECT 'zz' UNION SELECT n FROM t",
    "SELECT n FROM t UNION SELECT 'zz' ORDER BY 1",
    "SELECT n FROM t INTERSECT SELECT 'b'",
    "SELECT n FROM t EXCEPT SELECT 'b'",
    "SELECT n FROM t EXCEPT SELECT 'b' ORDER BY 1 DESC",
    "SELECT n FROM t INTERSECT SELECT 'b' ORDER BY 1",
    "SELECT x FROM t UNION SELECT 1.0",
    "SELECT 1.0 UNION SELECT x FROM t",
    "SELECT x FROM t UNION SELECT 1.0 ORDER BY 1",
    "SELECT x FROM t INTERSECT SELECT 1.0",
    "SELECT 1.0 INTERSECT SELECT x FROM t",
    "SELECT g FROM t UNION ALL SELECT 'q' UNION SELECT 'a'",
    "SELECT g FROM t UNION SELECT 'q' UNION ALL SELECT 'a'",
    "SELECT 1,2 UNION SELECT 3",
    "SELECT 1 AS a UNION SELECT 2 ORDER BY b",
    "SELECT x AS a FROM t UNION SELECT a FROM u ORDER BY x",
    "SELECT x FROM t UNION SELECT a FROM u ORDER BY a",
    "SELECT x FROM t UNION SELECT a FROM u ORDER BY a+1",
    "SELECT 1 ORDER BY 1 UNION SELECT 2",
    "SELECT 1 LIMIT 1 UNION SELECT 2",
  ],
  { counters: false },
);

scriptParity(
  "grouping and aggregates (groups)",
  [
    ...GROUPS,
    "SELECT id, (SELECT count(*) FROM u GROUP BY u.a = t.x LIMIT 1) FROM t",
    "SELECT group_concat(g, id) FROM t",
    "SELECT group_concat(g, NULL) FROM t",
    "SELECT group_concat(g, '') FROM t",
    "SELECT string_agg(g, id) FROM t",
    "SELECT group_concat(DISTINCT g) FROM t",
    "SELECT group_concat(g ORDER BY id DESC) FROM t",
    "SELECT group_concat(DISTINCT g ORDER BY id DESC) FROM t",
    "SELECT group_concat(DISTINCT g, '-') FROM t",
    "SELECT count(*) FROM t ORDER BY x",
    "SELECT x FROM t ORDER BY count(*)",
    "SELECT g, count(*) FROM t GROUP BY g ORDER BY max(x) DESC, g",
    "SELECT id, count(*) FROM t",
    "SELECT id, min(x) FROM t",
    "SELECT id, max(x) FROM t",
    "SELECT id, max(x), min(x) FROM t",
    "SELECT id, min(x), max(x) FROM t",
    "SELECT id, min(x) FROM t ORDER BY max(x)",
    "SELECT n, count(*) FROM t GROUP BY n",
    "SELECT g AS x, count(*) FROM t GROUP BY x",
    "SELECT g AS k, count(*) AS c FROM t GROUP BY k HAVING c > 1",
    "SELECT count(*) AS k FROM t GROUP BY k",
    "SELECT count(*) FROM t HAVING count(*) > 100",
    "SELECT 1 FROM t HAVING 1",
    "SELECT sum(x) FROM t WHERE 0",
    "SELECT id, sum(x) FROM t WHERE 0",
    "SELECT id, sum(x) FROM t WHERE 0 GROUP BY id",
    "SELECT 5, count(*) FROM t WHERE 0",
    "SELECT count(*) FILTER (WHERE x > 1), sum(x) FILTER (WHERE 0) FROM t",
    "SELECT count(DISTINCT x), count(DISTINCT n), sum(DISTINCT x) FROM t",
    "SELECT count(x, g) FROM t",
    "SELECT max(x) FROM t WHERE x < 3",
    "SELECT max(n), min(n) FROM t",
    "SELECT max(n COLLATE BINARY) FROM t",
    "SELECT min(x, 2) FROM t",
    "SELECT total(x), avg(x) FROM t WHERE 0",
    "SELECT (SELECT count(*) FROM t AS i WHERE i.x = t.x) AS c, x FROM t GROUP BY x",
    "SELECT (SELECT sum(t.x + u.a) FROM u) FROM t",
    "SELECT x, (SELECT count(*) FROM u WHERE a <= x) c FROM t WHERE c > 1",
    "SELECT * FROM t WHERE sum(x) > 1",
    "SELECT x FROM t GROUP BY 1.0",
    "SELECT x FROM t GROUP BY 'x'",
    "SELECT x FROM t GROUP BY 5",
    "SELECT x FROM t GROUP BY -1",
  ],
  { counters: false },
);

scriptParity(
  "DISTINCT (groups)",
  [
    ...GROUPS,
    "SELECT DISTINCT n FROM t",
    "SELECT DISTINCT x FROM t",
    "SELECT DISTINCT g FROM t ORDER BY x, id",
    "SELECT DISTINCT g, x FROM t ORDER BY g LIMIT 2",
  ],
  { counters: false },
);

scriptParity(
  "subqueries (groups)",
  [
    ...GROUPS,
    "SELECT id, (SELECT b FROM u ORDER BY u.a = t.x DESC, u.a LIMIT 1) FROM t",
    "SELECT id, (SELECT b FROM u LIMIT 1 OFFSET t.x) FROM t",
    "SELECT * FROM (SELECT x COLLATE NOCASE FROM t LIMIT 1)",
    "SELECT x FROM (SELECT x COLLATE NOCASE FROM t LIMIT 1)",
    "SELECT * FROM (SELECT 1 AS a, 2 AS a, 3 AS a)",
    "SELECT * FROM (SELECT +x, x+1, true FROM t LIMIT 1)",
  ],
  { counters: false },
);

scriptParity(
  "LIMIT and OFFSET (groups)",
  [
    ...GROUPS,
    "SELECT 1 LIMIT 0",
    "SELECT 1 LIMIT '1'",
    "SELECT 1 LIMIT 1.0",
    "SELECT 1 LIMIT 1.5",
    "SELECT 1 LIMIT NULL",
    "SELECT id FROM t LIMIT -1 OFFSET 4",
    "SELECT id FROM t LIMIT 2 OFFSET -3",
    "SELECT id FROM t LIMIT 2, 1",
  ],
  { counters: false },
);

scriptParity(
  "ORDER BY (groups)",
  [
    ...GROUPS,
    "SELECT x+1 AS y FROM t ORDER BY y",
    "SELECT x+1 AS y FROM t ORDER BY y+0",
    "SELECT x AS id FROM t ORDER BY id",
    "SELECT -x AS id, id AS q FROM t ORDER BY id+0",
    "SELECT x FROM t ORDER BY x COLLATE NOCASE, id",
    "SELECT n FROM t ORDER BY 1",
    "SELECT n FROM t ORDER BY n COLLATE BINARY",
    "SELECT n||'' AS n FROM t ORDER BY n",
    "SELECT x FROM t ORDER BY 0",
    "SELECT x FROM t ORDER BY -1",
    "VALUES (1,2),(3,4) ORDER BY 1 DESC",
  ],
  { counters: false },
);

scriptParity(
  "names of columns (groups)",
  [
    ...GROUPS,
    "SELECT x COLLATE NOCASE FROM t LIMIT 1",
    'SELECT t.x, ID, "id", rowid, _rowid_, t.rowid, OID FROM t LIMIT 1',
    "SELECT rowid, a FROM u LIMIT 1",
    "SELECT _rowid_ FROM u LIMIT 1",
    "SELECT main.t.x FROM t LIMIT 1",
    "SELECT abs(1) FILTER (WHERE 1)",
    "VALUES (1,2),(3)",
  ],
  { counters: false },
);
